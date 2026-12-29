//! plan-ctx23-1 主会话历史回放，对齐老版 `context_replay.append_replay` 口径。
//!
//! 为什么不复用旧 SQL：旧实现只回放 `text`，模型每轮新请求都看不到上一轮的工具调用与结果，
//! 上下文跨轮真实骤降（实测同一会话：上轮末 prompt 280394 → 新轮首笔 21809 tokens），
//! 前端占用环于是退回个位数百分比。老版 v6.5 早已按 text + tool_call + tool_result + thinking
//! 回放（见 `server/app/orchestration/context_replay.py`），新版属于漏接。
use crate::store::*;

/// 单次物化上限；真正的裁剪按 token 预算从新到旧进行，这里只防极端会话一次性读满内存。
const ROW_LIMIT: i64 = 100_000;

struct Row {
    id: i64,
    turn: i64,
    sender: String,
    kind: String,
    content: V,
    summary: bool,
}

/// 把暂存的 agent 文本（含其思考）落成一条 assistant 消息。
/// 与老版 `_flush_agent_text` 一致：只有正文才成消息，思考只是它的 reasoning_content。
fn flush_agent(out: &mut Vec<(V, Vec<i64>)>, text: &mut String, thinking: &mut String, ids: &mut Vec<i64>) {
    let body = text.trim();
    if !body.is_empty() {
        let mut msg = json!({"role": "assistant", "content": body});
        let reason = thinking.trim();
        if !reason.is_empty() {
            msg["reasoning_content"] = json!(reason);
        }
        out.push((msg, std::mem::take(ids)));
    } else {
        ids.clear();
    }
    text.clear();
    thinking.clear();
}

fn append(part: &mut String, text: &str) {
    if !part.is_empty() {
        part.push_str("\n\n");
    }
    part.push_str(text);
}

fn call_key(content: &V, id: i64) -> String {
    content["call_key"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("call_{id}"))
}

fn arguments(content: &V) -> String {
    match content.get("args") {
        Some(V::String(raw)) => raw.clone(),
        Some(value) if !value.is_null() => value.to_string(),
        _ => "{}".to_owned(),
    }
}

/// 按消息 id 升序重组成 OpenAI 协议形态：agent 文本与紧随的工具调用合成同一条 assistant 消息，
/// 工具结果落成 tool 消息，思考作为 assistant 的 reasoning_content 回传（老版 v1.2 网关要求）。
fn assemble(rows: impl IntoIterator<Item = Row>) -> Vec<(V, Vec<i64>)> {
    let mut out: Vec<(V, Vec<i64>)> = Vec::new();
    let mut text = String::new();
    let mut thinking = String::new();
    let mut pending_ids: Vec<i64> = Vec::new();
    let mut turn: Option<i64> = None;
    for row in rows {
        // 思考与正文只在所属轮次内合并（等同老版按 turn_id 切分）。
        if turn != Some(row.turn) {
            flush_agent(&mut out, &mut text, &mut thinking, &mut pending_ids);
            turn = Some(row.turn);
        }
        match row.kind.as_str() {
            "thinking" => {
                if let Some(body) = row.content["text"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                {
                    append(&mut thinking, body);
                    pending_ids.push(row.id);
                }
            }
            "text" if row.sender == "user" => {
                flush_agent(&mut out, &mut text, &mut thinking, &mut pending_ids);
                if let Some(body) = row.content["text"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                {
                    out.push((json!({"role": "user", "content": body}), vec![row.id]));
                }
            }
            "text" | "summary" => {
                let body = row.content["text"].as_str().unwrap_or_default();
                if row.summary || row.sender == "system" {
                    // 压缩检查点摘要：系统注入的既有结论，按 assistant 侧上下文回放。
                    flush_agent(&mut out, &mut text, &mut thinking, &mut pending_ids);
                    if !body.trim().is_empty() {
                        out.push((json!({"role": "assistant", "content": body}), vec![row.id]));
                    }
                } else if !body.trim().is_empty() {
                    append(&mut text, body);
                    pending_ids.push(row.id);
                }
            }
            "tool_call" => {
                let call = json!({
                    "id": call_key(&row.content, row.id),
                    "type": "function",
                    "function": {
                        "name": row.content["tool"].as_str().unwrap_or_default(),
                        "arguments": arguments(&row.content),
                    },
                });
                // 连续落库的并行调用合并进同一条 assistant（老版 v8 的协议约束：
                // assistant(tool_calls) 之后必须紧跟它的 tool 结果，中间不能夹正文）。
                let merge = out
                    .last()
                    .is_some_and(|(m, _)| m["role"] == "assistant" && m["tool_calls"].is_array());
                if merge {
                    let (last, last_ids) = out.last_mut().expect("just checked");
                    last["tool_calls"]
                        .as_array_mut()
                        .expect("checked")
                        .push(call);
                    let body = text.trim();
                    if !body.is_empty() {
                        let merged = match last["content"].as_str() {
                            Some(prev) if !prev.is_empty() => format!("{prev}\n\n{body}"),
                            _ => body.to_owned(),
                        };
                        last["content"] = json!(merged);
                    }
                    let reason = thinking.trim();
                    if !reason.is_empty() {
                        let merged = match last["reasoning_content"].as_str() {
                            Some(prev) if !prev.is_empty() => format!("{prev}\n\n{reason}"),
                            _ => reason.to_owned(),
                        };
                        last["reasoning_content"] = json!(merged);
                    }
                    last_ids.append(&mut pending_ids);
                    last_ids.push(row.id);
                    text.clear();
                    thinking.clear();
                } else {
                    let mut msg = json!({
                        "role": "assistant",
                        "content": text.trim(),
                        "tool_calls": [call],
                    });
                    let reason = thinking.trim();
                    if !reason.is_empty() {
                        msg["reasoning_content"] = json!(reason);
                    }
                    let mut ids = std::mem::take(&mut pending_ids);
                    ids.push(row.id);
                    out.push((msg, ids));
                    text.clear();
                    thinking.clear();
                }
            }
            "tool_result" => {
                flush_agent(&mut out, &mut text, &mut thinking, &mut pending_ids);
                let body = row.content["output"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        row.content["error"]
                            .as_str()
                            .filter(|s| !s.trim().is_empty())
                    })
                    .unwrap_or("(无输出)");
                out.push((json!({
                    "role": "tool",
                    "tool_call_id": call_key(&row.content, row.id),
                    "name": row.content["tool"].as_str().unwrap_or_default(),
                    "content": body,
                }), vec![row.id]));
            }
            _ => {}
        }
    }
    flush_agent(&mut out, &mut text, &mut thinking, &mut pending_ids);
    out
}

/// 只保留能成对的工具消息：无结果的调用不发（否则网关 400），无所属调用的结果丢弃。
/// 预算裁剪边界切开的批次靠这一步收口，被丢弃的原文仍在消息表里。
fn pair(messages: Vec<(V, Vec<i64>)>) -> Vec<(V, Vec<i64>)> {
    let mut out: Vec<(V, Vec<i64>)> = Vec::with_capacity(messages.len());
    let mut allowed: Vec<String> = Vec::new();
    let mut index = 0;
    while index < messages.len() {
        let (mut msg, ids) = messages[index].clone();
        let role = msg["role"].as_str().unwrap_or_default().to_owned();
        if role == "assistant" && msg["tool_calls"].is_array() {
            let mut following: Vec<String> = Vec::new();
            let mut scan = index + 1;
            while scan < messages.len() && messages[scan].0["role"] == "tool" {
                if let Some(id) = messages[scan].0["tool_call_id"].as_str() {
                    following.push(id.to_owned());
                }
                scan += 1;
            }
            let offered = msg["tool_calls"].as_array().expect("checked");
            let calls: Vec<V> = msg["tool_calls"]
                .as_array()
                .expect("checked")
                .iter()
                .filter(|call| {
                    call["id"].as_str().is_some_and(|id| {
                        !id.is_empty()
                            && following.iter().filter(|f| f.as_str() == id).count() == 1
                            && offered.iter().filter(|c| c["id"] == id).count() == 1
                            && messages[index + 1..scan].iter().any(|(r, _)| {
                                r["tool_call_id"] == id
                                    && r["name"] == call["function"]["name"]
                                    && r["name"].as_str().is_some_and(|n| !n.is_empty())
                            })
                    })
                })
                .cloned()
                .collect();
            // plan-align23-1 被截断、键重复或缺结果的并行批次不能作为完整调用重放。
            if calls.len() != offered.len() || calls.is_empty() {
                msg.as_object_mut().expect("object").remove("tool_calls");
                allowed.clear();
                if !msg["content"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .is_empty()
                {
                    out.push((msg, ids));
                }
                index += 1;
                continue;
            }
            allowed = calls
                .iter()
                .filter_map(|call| call["id"].as_str().map(str::to_owned))
                .collect();
            msg["tool_calls"] = V::Array(calls);
            out.push((msg, ids));
            index += 1;
            continue;
        }
        if role == "tool" {
            if msg["tool_call_id"]
                .as_str()
                .is_some_and(|id| allowed.iter().any(|a| a == id))
            {
                out.push((msg, ids));
            }
            index += 1;
            continue;
        }
        allowed.clear();
        out.push((msg, ids));
        index += 1;
    }
    out
}

/// 回放主线程未压缩历史，同时返回每条组装后消息对应的精确 SQLite 消息 ID 列表（供 AI 压缩精确遮蔽）。
pub(crate) fn load_with_ids(c: &Connection, sid: i64, limit: usize, before: Option<i64>) -> Result<Vec<(V, Vec<i64>)>> {
    let mut statement = c.prepare_cached(
        r#"
    WITH active AS (
      SELECT CASE WHEN json_valid(shared_context) THEN shared_context ELSE '{}' END AS ctx
      FROM sessions WHERE id=?1
    ), checkpoints AS (
      SELECT json_extract(j.value,'$.summary_message_id') AS mid,
             coalesce(j.value->>'$.replay_anchor',j.value->>'$.shadowed_ids[0]') AS anchor
      FROM active,json_each(active.ctx,'$.compactions') j WHERE j.type='object'
        AND coalesce(json_extract(j.value,'$.restored'),0)=0
        AND coalesce(json_extract(j.value,'$.merged'),0)=0
    )
    , excerpts AS (
       SELECT e.value AS mid, min(coalesce(b.value->>'$.excerpt_cap',12000)) AS cap
       FROM active,json_each(active.ctx,'$.compactions') b,json_each(b.value,'$.excerpt_ids') e
       WHERE b.type='object' AND e.type='integer' AND coalesce(b.value->>'$.restored',0)=0
       GROUP BY e.value
    )
    SELECT m.id,m.turn_id,m.sender_type,m.msg_type,m.content,h.mid IS NOT NULL,x.cap
    FROM messages m
    LEFT JOIN checkpoints h ON h.mid=m.id AND m.msg_type='summary'
    LEFT JOIN excerpts x ON x.mid=m.id AND m.msg_type='tool_result'
    WHERE m.session_id=?1 AND (?2 IS NULL OR m.id<?2) AND m.deleted IS 0 AND m.thread_id IS NULL
    AND CASE WHEN json_valid(m.content) THEN CASE m.msg_type
      WHEN 'text' THEN json_type(m.content,'$.text')='text' AND m.sender_type IN ('user','agent')
      WHEN 'thinking' THEN json_type(m.content,'$.text')='text' AND m.sender_type='agent'
      WHEN 'tool_call' THEN json_type(m.content)='object'
      WHEN 'tool_result' THEN json_type(m.content)='object'
      WHEN 'summary' THEN h.mid IS NOT NULL AND coalesce(json_extract(m.content,'$.checkpoint'),0)=1
        AND coalesce(json_extract(m.content,'$.restored'),0)=0 AND json_type(m.content,'$.text')='text'
      ELSE 0 END ELSE 0 END
    AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.id=m.turn_id AND t.status='rolled_back')
    AND m.id NOT IN(SELECT j.value FROM active,json_each(active.ctx,'$.compacted_ids') j WHERE j.type='integer')
    ORDER BY coalesce(h.anchor,m.id) DESC,h.mid IS NULL DESC,m.id DESC LIMIT ?3"#,
    )?;
    let mut stream = statement.query(params![sid, before, ROW_LIMIT+1])?;
    let mut picked: Vec<Row> = Vec::new();
    let mut used = 0usize;
    while let Some(row) = stream.next()? {
        // plan-core4-1228：调用方要求完整历史时，超出单次物化保护值明确退出，禁止悄悄遗漏最早的用户约束。
        if picked.len()>=ROW_LIMIT as usize || (limit==usize::MAX && used>8_000_000){
            return Err(fail(413,"未归档历史过大，无法一次完整整理，已保留所有原文"));
        }
        let kind: String = row.get(3)?;
        let raw: String = row.get(4)?;
        let mut content: V = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
        // plan-core4-1228：保留尾部工具配对时仅重放带原文编号的摘录，恢复检查点后用原始结果。
        if let Some(cap)=row.get::<_,Option<i64>>(6)?{
            let key=if content["output"].as_str().is_some_and(|s|!s.is_empty()){"output"}else{"error"};
            if let Some(body)=content[key].as_str(){
                content[key]=json!(crate::agent_compact::allocation::tool_excerpt(body,row.get(0)?,cap.clamp(512,12000) as usize));
            }
        }
        let cost = crate::messages::estimate(&kind, &content);
        // 至少保留最新一条：最新的工具结果即便超预算也要让模型看到，不能整段历史变空。
        if !picked.is_empty() && used.saturating_add(cost) > limit {
            break;
        }
        used = used.saturating_add(cost);
        picked.push(Row {
            id: row.get(0)?,
            turn: row.get::<_, Option<i64>>(1)?.unwrap_or(0),
            sender: row.get(2)?,
            kind,
            content,
            summary: row.get(5)?,
        });
    }
    drop(stream);
    picked.reverse();
    // plan-align23-1 同一套调用键可能在不同轮次出现，校验不能跨轮合并。
    let mut out = Vec::new();
    let mut remaining = picked.into_iter().peekable();
    while let Some(first) = remaining.next() {
        let turn = first.turn;
        let mut group = vec![first];
        while remaining.peek().is_some_and(|row| row.turn == turn) {
            group.push(remaining.next().unwrap());
        }
        out.extend(pair(assemble(group)));
    }
    Ok(out)
}

/// 回放主线程未压缩历史。`limit` 是历史部分的 token 预算，超预算时按老版口径丢弃更早的消息。
#[allow(dead_code)]
pub(crate) fn load(c: &Connection, sid: i64, limit: usize, before: Option<i64>) -> Result<Vec<V>> {
    Ok(load_with_ids(c, sid, limit, before)?.into_iter().map(|(m, _)| m).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn schema(c: &Connection) {
        c.execute_batch(
            "CREATE TABLE sessions(id INTEGER PRIMARY KEY, shared_context TEXT);
             CREATE TABLE turns(id INTEGER PRIMARY KEY, status TEXT);
             CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id INTEGER, turn_id INTEGER,
               thread_id INTEGER, sender_type TEXT, msg_type TEXT, content TEXT, deleted INTEGER DEFAULT 0);
             INSERT INTO sessions(id,shared_context) VALUES (1,'{}');
             INSERT INTO turns(id,status) VALUES (1,'completed'),(2,'completed');
             INSERT INTO messages VALUES
               (1,1,1,NULL,'user','text','{\"text\":\"列出目录\"}',0),
               (2,1,1,NULL,'agent','thinking','{\"text\":\"先看目录\"}',0),
               (3,1,1,NULL,'agent','text','{\"text\":\"我来读一下\"}',0),
               (4,1,1,NULL,'agent','tool_call','{\"tool\":\"fs_list\",\"call_key\":\"k1\",\"args\":{\"path\":\".\"}}',0),
               (5,1,1,NULL,'agent','tool_result','{\"tool\":\"fs_list\",\"call_key\":\"k1\",\"ok\":true,\"output\":\"a.txt\"}',0),
               (6,1,1,NULL,'agent','text','{\"text\":\"目录里只有 a.txt\"}',0);",
        )
        .unwrap();
    }

    #[test]
    fn replays_calls_results_and_thinking_across_turns() {
        let c = Connection::open_in_memory().unwrap();
        schema(&c);
        let out = load(&c, 1, 100_000, None).unwrap();
        assert_eq!(out.len(), 4, "{out:?}");
        assert_eq!(out[0]["role"], "user");
        assert_eq!(out[1]["role"], "assistant");
        assert_eq!(out[1]["content"], "我来读一下");
        assert_eq!(out[1]["reasoning_content"], "先看目录");
        assert_eq!(out[1]["tool_calls"][0]["id"], "k1");
        assert_eq!(out[1]["tool_calls"][0]["function"]["name"], "fs_list");
        assert_eq!(out[2]["role"], "tool");
        assert_eq!(out[2]["tool_call_id"], "k1");
        assert_eq!(out[2]["content"], "a.txt");
        assert_eq!(out[3]["role"], "assistant");
        assert_eq!(out[3]["content"], "目录里只有 a.txt");
    }

    #[test]
    fn preserves_long_history_excludes_hidden_and_rolled_back_rows() {
        let c = Connection::open_in_memory().unwrap();
        schema(&c);
        c.execute_batch(r#"WITH RECURSIVE n(id) AS (VALUES(10) UNION ALL SELECT id+1 FROM n WHERE id<209)
            INSERT INTO messages SELECT id,1,2,NULL,'user','text',json_object('text',printf('row-%d',id)),0 FROM n;
            UPDATE messages SET thread_id=8 WHERE id=120;
            UPDATE messages SET deleted=1 WHERE id=121;
            UPDATE turns SET status='rolled_back' WHERE id=1;"#).unwrap();
        let history = load(&c, 1, 200_000, None).unwrap();
        assert_eq!(history.len(), 198);
        assert_eq!(history[0]["content"], "row-10");
        assert_eq!(history.last().unwrap()["content"], "row-209");
        assert_eq!(load(&c, 1, 200_000, Some(20)).unwrap().len(), 10);
    }

    #[test]
    fn restores_checkpoint_and_prohibits_pairing_across_turns() {
        let c = Connection::open_in_memory().unwrap();
        schema(&c);
        c.execute_batch(r#"UPDATE messages SET turn_id=2 WHERE id>=5;
            INSERT INTO messages VALUES(7,1,1,NULL,'system','summary','{"text":"旧摘要","checkpoint":true}',0);
            UPDATE sessions SET shared_context='{"compactions":[{"summary_message_id":7,"shadowed_ids":[1]}],"compacted_ids":[1]}';"#).unwrap();
        let history = load(&c, 1, 100_000, None).unwrap();
        assert_eq!(history[0]["content"], "旧摘要");
        assert!(
            history
                .iter()
                .all(|m| m["role"] != "tool" && m.get("tool_calls").is_none())
        );
        c.execute("UPDATE sessions SET shared_context='{}'", [])
            .unwrap();
        let restored = load(&c, 1, 100_000, None).unwrap();
        assert_eq!(restored[0]["content"], "列出目录");
        assert!(restored.iter().all(|m| m["content"] != "旧摘要"));
    }

    #[test]
    fn drops_unpaired_calls_and_results_after_budget_cut() {
        let c = Connection::open_in_memory().unwrap();
        schema(&c);
        // 预算只够最后两条：工具调用被切掉，孤立的结果也不得发出。
        let out = load(&c, 1, 24, None).unwrap();
        for msg in &out {
            assert_ne!(msg["role"], "tool", "{out:?}");
            assert!(msg.get("tool_calls").is_none(), "{out:?}");
        }
        // 预算只够工具结果及其后正文时，孤立的 tool 结果同样被丢弃。
        let out = load(&c, 1, 12, None).unwrap();
        assert!(out.iter().all(|m| m["role"] != "tool"), "{out:?}");
    }
}
