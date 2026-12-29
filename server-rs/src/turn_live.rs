//! 会话级「运行中回合」实时快照：把主线程回合的正文、思考与工具事件在服务端内存累积，
//! 供切换回会话或重连时补发 `session.live`；每条展示事件附带单调 `live_rev` 水位，
//! 客户端据此丢弃快照之前的重复增量（订阅到读快照之间的竞态窗口）。
use crate::questions::Note;
use serde_json::{Map, Value as V, json};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

const MAX_TOOL_OUTPUT_TAIL: usize = 8192;

#[derive(Default)]
struct Live {
    turn: i64,
    agent: i64,
    live: String,
    thinking: String,
    tools: Map<String, V>,
    user_marks: Vec<V>,
    tool_output: Map<String, V>,
    pending_notes: Vec<Note>,
    notes_sealed: bool,
    notice_seq: u64,
    rev: u64,
}

pub(crate) struct LiveNotice {
    pub call_key: String,
    pub text_end: usize,
    pub thinking_end: usize,
    pub rev: u64,
}

fn registry() -> &'static Mutex<HashMap<i64, Live>> {
    static REGISTRY: OnceLock<Mutex<HashMap<i64, Live>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 一轮开始：以主线程 agent id 建空快照。
pub(crate) fn start(sid: i64, turn: i64, agent: i64) {
    if let Ok(mut all) = registry().lock() {
        all.insert(
            sid,
            Live {
                turn,
                agent,
                ..Default::default()
            },
        );
    }
}

/// 轮次结束后清理；传 turn 时只有匹配当前快照才清理。
pub(crate) fn clear(sid: i64, turn: Option<i64>) {
    if let Ok(mut all) = registry().lock() {
        if all
            .get(&sid)
            .is_some_and(|entry| turn.is_none_or(|t| entry.turn == t))
        {
            all.remove(&sid);
        }
    }
}

// plan-flow-1229 重连时无法从历史消息推断发送位置，保留与前端字符串一致的 UTF-16 偏移。
pub(crate) fn mark_input(sid: i64, tid: i64, id: i64) {
    let Ok(mut all) = registry().lock() else { return };
    let Some(entry) = all.get_mut(&sid).filter(|e| e.turn == tid) else { return };
    entry.user_marks.push(json!({
        "id": id,
        "text_end": entry.live.encode_utf16().count(),
        "thinking_end": entry.thinking.encode_utf16().count(),
        "tool_count": entry.tools.len(),
    }));
    entry.rev += 1;
}

/// 读取当前会话的运行中快照（无运行中回合返回 None）。
pub(crate) fn snapshot(sid: i64) -> Option<V> {
    let all = registry().lock().ok()?;
    let entry = all.get(&sid)?;
    Some(json!({
        "session_id": sid,
        "turn_id": entry.turn,
        "live": entry.live,
        "thinking": entry.thinking,
        "tool_events": V::Object(entry.tools.clone()),
        "tool_order": entry.tools.keys().collect::<Vec<_>>(),
        "user_marks": entry.user_marks,
        "tool_output": V::Object(entry.tool_output.clone()),
        "rev": entry.rev,
    }))
}

/// plan-1223-parity-fixes-1：运行中的主轮次直接接收子代理中间/完成汇报并按实时水位插入工具序列，
/// 同时暂存持久化 Note，由 agent_loop / generation 落库时按真实因果时序写入，避免汇报跑到轮次最上方。
#[allow(clippy::too_many_arguments)]
pub(crate) fn push_notice(
    sid: i64,
    tid: i64,
    kind: &'static str,
    agent_id: i64,
    title: &str,
    status: &str,
    body: &str,
    persisted_content: V,
) -> Option<LiveNotice> {
    let mut all = registry().lock().ok()?;
    let entry = all.get_mut(&sid)?;
    if entry.turn != tid || entry.notes_sealed {
        return None;
    }
    let text_end = entry.live.encode_utf16().count();
    let thinking_end = entry.thinking.encode_utf16().count();
    entry.notice_seq += 1;
    entry.rev += 1;
    let call_key = format!("subag:{kind}:{agent_id}:{}", entry.notice_seq);
    let args = json!({
        "agent_id": (agent_id > 0).then_some(agent_id),
        "title": title,
        "status": status,
    });
    entry.tools.insert(
        call_key.clone(),
        json!({
            "call_key": call_key,
            "tool": kind,
            "args": args,
            "args_preview": args.to_string(),
            "ok": status != "失败",
            "output_preview": body,
            "text_end": text_end,
            "thinking_end": thinking_end,
        }),
    );
    entry.pending_notes.push(Note {
        kind: "subagent_notice",
        body: persisted_content,
    });
    Some(LiveNotice {
        call_key,
        text_end,
        thinking_end,
        rev: entry.rev,
    })
}

/// 取出当前已累积的子代理通知，供主循环在步骤边界按时序写入 dialogue.notes。
pub(crate) fn drain_notes(sid: i64, tid: i64) -> Vec<Note> {
    let Ok(mut all) = registry().lock() else {
        return Vec::new();
    };
    match all.get_mut(&sid) {
        Some(entry) if entry.turn == tid => std::mem::take(&mut entry.pending_notes),
        _ => Vec::new(),
    }
}

/// 轮次落库前封口并取出剩余通知；此后到达的子代理汇报将直接走 SQLite 落库排在终态之后。
pub(crate) fn seal_notes(sid: i64, tid: i64) -> Vec<Note> {
    let Ok(mut all) = registry().lock() else {
        return Vec::new();
    };
    match all.get_mut(&sid) {
        Some(entry) if entry.turn == tid => {
            entry.notes_sealed = true;
            std::mem::take(&mut entry.pending_notes)
        }
        _ => Vec::new(),
    }
}

fn ensure_tool_entry<'a>(tools: &'a mut Map<String, V>, key: &str) -> Option<&'a mut Map<String, V>> {
    // plan-1223-parity-fixes-1：启用 serde_json/preserve_order 后，remove+insert 会触发 IndexMap::swap_remove
    // 打乱先前的工具时序；原地 get_mut 才能严格保持插入顺序。
    if !tools.contains_key(key) {
        tools.insert(key.to_owned(), json!({"call_key": key}));
    }
    tools.get_mut(key).and_then(V::as_object_mut)
}

/// 把展示事件并入快照；返回该事件的水位 `live_rev`。非展示事件或不匹配主回合返回 None。
pub(crate) fn apply(sid: i64, agent: i64, event: &str, data: &V) -> Option<u64> {
    let mut all = registry().lock().ok()?;
    let entry = all.get_mut(&sid)?;
    // 只记录主线程回合：子代理 Feed 的 agent id 与主回合不同，直接忽略。
    if entry.agent != agent {
        return None;
    }
    match event {
        "token.delta" => {
            if let Some(delta) = data["delta"].as_str() {
                entry.live.push_str(delta);
            }
        }
        "thinking.delta" => {
            if let Some(delta) = data["delta"].as_str() {
                entry.thinking.push_str(delta);
            }
        }
        "token.done" => {
            if let Some(full) = data["full_text"].as_str().filter(|s| !s.is_empty()) {
                entry.live = full.to_owned();
            }
        }
        "thinking.done" => {
            if let Some(full) = data["full_text"].as_str().filter(|s| !s.is_empty()) {
                entry.thinking = full.to_owned();
            }
        }
        "tool.call" => {
            let key = data["call_key"].as_str()?;
            if let Some(obj) = ensure_tool_entry(&mut entry.tools, key) {
                for field in ["tool", "args", "args_preview", "text_end", "thinking_end"] {
                    if !data[field].is_null() {
                        obj.insert(field.to_owned(), data[field].clone());
                    }
                }
            }
        }
        "tool.output" => {
            let key = data["call_key"].as_str()?;
            let chunk = data["chunk"]
                .as_str()
                .or_else(|| data["delta"].as_str())
                .unwrap_or("");
            if !chunk.is_empty() {
                let mut cur = entry
                    .tool_output
                    .get(key)
                    .and_then(V::as_str)
                    .unwrap_or("")
                    .to_owned();
                cur.push_str(chunk);
                if cur.len() > MAX_TOOL_OUTPUT_TAIL {
                    let mut cut = cur.len() - MAX_TOOL_OUTPUT_TAIL;
                    while !cur.is_char_boundary(cut) {
                        cut += 1;
                    }
                    cur.drain(..cut);
                }
                entry.tool_output.insert(key.to_owned(), json!(cur));
            }
        }
        "tool.result" => {
            let key = data["call_key"].as_str()?;
            if let Some(obj) = ensure_tool_entry(&mut entry.tools, key) {
                for field in [
                    "tool",
                    "ok",
                    "duration_ms",
                    "output_preview",
                    "change_stat",
                    "returncode",
                    "exit_note",
                    "change_recorded",
                    "record_status",
                ] {
                    if !data[field].is_null() {
                        obj.insert(field.to_owned(), data[field].clone());
                    }
                }
            }
        }
        _ => return None,
    }
    entry.rev += 1;
    Some(entry.rev)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_snapshot_keeps_original_boundaries() {
        let sid = 9_122_901;
        start(sid, 7, 11);
        apply(sid, 11, "token.delta", &json!({"delta":"甲😊"}));
        apply(sid, 11, "thinking.delta", &json!({"delta":"想"}));
        apply(sid, 11, "tool.call", &json!({"call_key":"9"}));
        mark_input(sid, 6, 20);
        mark_input(sid, 7, 21);
        apply(sid, 11, "tool.call", &json!({"call_key":"2"}));
        apply(sid, 11, "token.delta", &json!({"delta":"乙"}));
        let snap = snapshot(sid).unwrap();
        assert_eq!(snap["user_marks"], json!([{"id":21,"text_end":3,"thinking_end":1,"tool_count":1}]));
        assert_eq!(snap["tool_order"], json!(["9","2"]));
        clear(sid, Some(7));
    }

    #[test]
    fn snapshot_accumulates_text_and_tool_events_with_watermark() {
        start(9_000_001, 7, 11);
        assert!(apply(9_000_001, 12, "token.delta", &json!({"delta":"子"})).is_none());
        let r1 = apply(9_000_001, 11, "token.delta", &json!({"delta":"你好"})).unwrap();
        let r2 = apply(9_000_001, 11, "thinking.delta", &json!({"delta":"想"})).unwrap();
        assert!(r2 > r1);
        let r3 = apply(
            9_000_001,
            11,
            "tool.call",
            &json!({"call_key":"k1","tool":"bash","args":{"command":"echo hi"},"args_preview":"{}","text_end":2,"thinking_end":1}),
        )
        .unwrap();
        let r4 = apply(
            9_000_001,
            11,
            "tool.call",
            &json!({"call_key":"k2","tool":"fs_read","args_preview":"{}","text_end":2,"thinking_end":1}),
        )
        .unwrap();
        let r5 = apply(
            9_000_001,
            11,
            "tool.result",
            &json!({"call_key":"k1","tool":"bash","ok":true,"duration_ms":5,"output_preview":"ok"}),
        )
        .unwrap();
        assert!(r5 > r4 && r4 > r3);
        let snap = snapshot(9_000_001).unwrap();
        assert_eq!(snap["live"], "你好");
        assert_eq!(snap["thinking"], "想");
        assert_eq!(snap["tool_events"]["k1"]["tool"], "bash");
        assert_eq!(snap["tool_events"]["k1"]["args"]["command"], "echo hi");
        assert_eq!(snap["tool_events"]["k1"]["ok"], true);
        let keys: Vec<&String> = snap["tool_events"].as_object().unwrap().keys().collect();
        assert_eq!(keys, vec!["k1", "k2"]);
        assert_eq!(snap["rev"], r5);
        clear(9_000_001, Some(7));
        assert!(snapshot(9_000_001).is_none());
    }

    #[test]
    fn subagent_notices_stay_in_live_order_and_seal_cleanly() {
        start(9_000_002, 9, 13);
        let _ = apply(
            9_000_002,
            13,
            "tool.call",
            &json!({"call_key":"k1","tool":"spawn_subagent","args_preview":"{}","text_end":0,"thinking_end":0}),
        );
        let n = push_notice(
            9_000_002,
            9,
            "subagent_report",
            5,
            "探索",
            "",
            "找到入口",
            json!({"text":"【子代理进度上报 subagent#5「探索」】找到入口","mailbox":{"kind":"subagent_report","source_session_id":9_000_002,"agent_id":5}}),
        )
        .unwrap();
        let snap = snapshot(9_000_002).unwrap();
        let keys: Vec<&String> = snap["tool_events"].as_object().unwrap().keys().collect();
        assert_eq!(keys, vec!["k1", &n.call_key]);
        let drained = seal_notes(9_000_002, 9);
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].kind, "subagent_notice");
        assert!(push_notice(9_000_002, 9, "subagent_completion", 5, "探索", "已完成", "done", json!({})).is_none());
        clear(9_000_002, Some(9));
    }
}
