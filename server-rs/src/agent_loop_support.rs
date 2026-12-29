//! plan-r0108-13：agent_loop 辅助类型（ToolBatch）、参数容错修复、历史视觉/工具折叠与单元测试。
use crate::{
    questions::{Dialogue, Note},
    store::*,
};

// plan-fix24-11：移除过低的单步 16 次批量上限，按实际调用条目数做防失控护栏并支持稀疏 index（如 Responses output_index）。
const MAX_CALLS_PER_STEP: usize = 1024;

#[derive(Debug, Clone, Default)]
pub struct ToolCallItem {
    pub index: usize,
    pub id: String,
    pub name: String,
    pub args: String,
    pub thought_signature: Option<String>,
}

#[derive(Debug, Default)]
pub struct ToolBatch {
    pub enabled: bool,
    pub ready: bool,
    pub items: Vec<ToolCallItem>,
}

impl ToolBatch {
    pub fn reset(&mut self) {
        self.ready = false;
        self.items.clear();
    }
    pub fn pending(&self) -> bool {
        !self.items.is_empty()
    }
    pub fn append(&mut self, changes: &V) -> Result<()> {
        let Some(entries) = changes.as_array() else {
            return Err(fail(502, "模型工具调用格式无效"));
        };
        for (position, entry) in entries.iter().enumerate() {
            // plan-mid1-1 完整返回的并行调用可省略 index，流式片段有 id 时优先关联同一调用。
            let idx = entry["index"]
                .as_u64()
                .map(|i| i as usize)
                .or_else(|| {
                    let id = entry["id"].as_str().filter(|s| !s.is_empty())?;
                    self.items.iter().find(|it| it.id == id).map(|it| it.index)
                })
                .unwrap_or(position);
            let pos = if let Some(p) = self.items.iter().position(|it| it.index == idx) {
                p
            } else {
                if self.items.len() >= MAX_CALLS_PER_STEP {
                    return Err(fail(409, "单步工具调用数量超过上限"));
                }
                self.items.push(ToolCallItem {
                    index: idx,
                    ..ToolCallItem::default()
                });
                self.items.len() - 1
            };
            let item = &mut self.items[pos];
            if let Some(id) = entry["id"].as_str().filter(|s| !s.is_empty()) {
                if !item.id.is_empty() && item.id != id {
                    return Err(fail(502, "模型返回了冲突的工具编号"));
                }
                item.id = id.to_owned();
            }
            if let Some(n) = entry["function"]["name"].as_str()
                && item.name != n
            {
                item.name.push_str(n);
            }
            if let Some(a) = entry["function"]["arguments"].as_str() {
                item.args.push_str(a);
            }
            if let Some(sig) = entry["thought_signature"].as_str().filter(|s| !s.is_empty()) {
                item.thought_signature = Some(sig.to_owned());
            }
            if item.args.len() > 256 * 1024 {
                return Err(fail(502, "工具参数超出长度上限"));
            }
        }
        Ok(())
    }
}

pub(super) fn preview(text: &str, max: usize) -> String {
    let mut out: String = text.chars().take(max).collect();
    if text.chars().count() > max {
        out.push('…');
    }
    out
}

pub(super) fn args_preview(tool: &str, args: &V) -> String {
    let raw = args.to_string();
    // plan-flow22-1 长题目和工作流需要可解析的预览。其余工具仍只发短摘要。
    if matches!(tool, "ask_user_question" | "plan_workflow") && raw.len() <= 16 * 1024 {
        return raw;
    }
    preview(&raw, 600)
}

pub(super) fn add_note(dialogue: &mut Dialogue, kind: &'static str, body: V) {
    dialogue.notes.push(Note { kind, body });
}

/// plan-r0108-3：记录轮中注入用户消息在对话时间线中的真实发生位置，并剥离内部标记后再发给模型。
pub(super) fn drain_injected(entries: Vec<V>, dialogue: &mut Dialogue, ids:&mut Vec<Vec<i64>>) -> Vec<V> {
    entries
        .into_iter()
        .map(|mut item| {
            if let Some(id) = item
                .as_object_mut()
                .and_then(|o| o.remove("_saved_user_msg_id"))
                .and_then(|v| v.as_i64())
                .filter(|&id| id > 0)
            {
                ids.push(vec![crate::agent_compact::live::marker(dialogue.notes.len())]);
                add_note(dialogue, "injected_user", json!({"id": id}));
            } else { ids.push(vec![]); }
            item
        })
        .collect()
}

pub(crate) fn merge_usage(a: &V, b: &V) -> V {
    let num = |src: &V, key: &str| {
        src.pointer(key)
            .and_then(V::as_i64)
            .unwrap_or_default()
            .clamp(0, i32::MAX as i64)
    };
    let sum = |key: &str| num(a, key) + num(b, key);
    let cache = |v: &V| {
        num(v, "/prompt_tokens_details/cached_tokens").max(num(v, "/prompt_cache_hit_tokens"))
    };
    if !a.is_object() && !b.is_object() {
        return V::Null;
    }
    json!({
        "prompt_tokens": sum("/prompt_tokens"),
        // plan-fix21-1 计费用整轮累计，上下文只看最近一次有效请求。
        "last_prompt_tokens": match num(b, "/prompt_tokens") {
            0 => num(a, "/last_prompt_tokens"),
            n => n,
        },
        "completion_tokens": sum("/completion_tokens"),
        "prompt_tokens_details": {"cached_tokens": cache(a) + cache(b)},
        "completion_tokens_details": {"reasoning_tokens": sum("/completion_tokens_details/reasoning_tokens")},
    })
}

/// 对偶发包裹 Markdown 围栏或尾逗号的模型工具 JSON 参数进行容错修复。
pub(crate) fn repair_tool_args(raw: &str) -> V {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return json!({});
    }
    if let Ok(v) = serde_json::from_str::<V>(trimmed) {
        return v;
    }
    let unfenced = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .and_then(|s| s.strip_suffix("```"))
        .map(str::trim)
        .unwrap_or(trimmed);
    if let Ok(v) = serde_json::from_str::<V>(unfenced) {
        return v;
    }
    let cleaned = unfenced.replace(",}", "}").replace(",]", "]");
    serde_json::from_str::<V>(&cleaned).unwrap_or_else(|_| json!({"_raw": raw}))
}

// plan-r0108-6 / plan-r0108-13：高水位分段折叠电脑操控/浏览器历史截图消息（不触碰用户上传附件/提问图），保护 KV 前缀缓存。
pub(super) fn is_stream_visual_msg(m: &V) -> bool {
    if m["role"] != "user" {
        return false;
    }
    let Some(parts) = m["content"].as_array() else {
        return false;
    };
    let has_img = parts.iter().any(|p| p["type"] == "image_url");
    if !has_img {
        return false;
    }
    parts.iter().any(|p| {
        p["type"] == "text"
            && p["text"].as_str().is_some_and(|t| {
                t.starts_with("[电脑操控实时屏幕画面]")
                    || t.starts_with("[内置浏览器实时截图]")
                    || t.starts_with("[画面变化过程拼图")
                    || t.starts_with("[局部变化高清图]")
                    || t.starts_with("[点击已拦截，十字仅指示拟点击位置]")
            })
    })
}

pub(super) fn compact_visual_history(messages: &mut [V], trigger: usize, keep: usize) -> usize {
    let idxs: Vec<usize> = messages
        .iter()
        .enumerate()
        .filter_map(|(i, m)| if is_stream_visual_msg(m) { Some(i) } else { None })
        .collect();
    if idxs.len() < trigger || idxs.len() <= keep {
        return 0;
    }
    let fold_count = idxs.len() - keep;
    for &idx in &idxs[..fold_count] {
        // plan-core4-1228：保留可信动作标记，不复述屏幕内容或附件。仅折叠一次，后续完全复用。
        let action=messages[idx]["content"][0]["text"].as_str()
            .and_then(|s|s.split_once(" 时间 ")).map(|(_,s)|s.chars().take(100).collect::<String>()).unwrap_or_default();
        let note=if action.is_empty(){"[历史屏幕画面已折叠，请以最新画面为准]".to_owned()}
            else{format!("[历史屏幕画面已折叠，时间 {action}，请以最新画面为准]")};
        messages[idx] = json!({"role": "user", "content": note});
    }
    fold_count
}

pub(super) struct OverlayGuard {
    pub hub: crate::ws::Hub,
    pub sid: i64,
    pub tid: i64,
    pub active: bool,
    pub has_reply: bool,
}
impl Drop for OverlayGuard {
    fn drop(&mut self) {
        if self.active {
            self.hub.publish(self.sid, "desktop.overlay", json!({"session_id":self.sid,"turn_id":self.tid,"phase":"end","hasReply":self.has_reply}));
        }
    }
}

pub(super) struct ActorCfg {
    pub id: i64,
    pub name: String,
    pub provider: String,
    pub format: crate::protocol::Format,
    pub binding: Option<crate::provider_transport::Binding>,
    pub local_url: Option<reqwest::Url>,
    pub window: u64,
    pub effort: Option<&'static str>,
}

pub(super) const DESKTOP_RULE: &str = "[电脑操控交互规范] 电脑操控期间用户可能不在 ChatCoder 窗口内，严禁调用 ask_user_question 等阻断工具挂起流程。需要询问、确认或响应用户说「等一下/暂停」时，直接用简短自然的简体中文回复（会自动在屏幕顶部悬浮窗显示并语音播报），然后结束本步等待用户实时语音或消息回复；用户说「继续/继续吧」时立即按当前画面继续执行。\n[极速精准操控规范] 操控桌面与内置浏览器时启用 Action-Only 极速模式：正文 content 尽量留空直接发射工具调用（严禁冗余解说，仅在完成、报错或需询问时输出简短一句）。1) 桌面点击务必优先传 element=\"eN\"（编号单调递增、用旧编号或歧义同名会被拦截）；无编号时明确区分坐标空间：\"image\"=当前整屏截图像素、\"norm1000\"=0-1000归一化坐标、\"zoom\"=局部放大图像素、\"physical\"=屏幕物理像素（仅 \"auto\" 对 Qwen-VL/UI-TARS 等自动识别 0-1000；越界坐标会被直接拒绝）；2) 用户明确要求同一控件限次重复且操作可逆时可用 desktop_watch_click，禁止用于删除、支付、授权或重复提交。连续确定步骤必合并：异步搜索下拉用 desktop_batch 串联 click(text=..., clear_first=true) + wait_click(text=..., timeout_ms=2000, fallback_keys=\"DOWN ENTER\")，或用 desktop_click(..., text=..., wait_text=...)；浏览器用 browser_batch 或 ref_N/cf_N（默认隔离当前会话标签）；3) 浏览器默认走极速 DOM 回执并按需穿透跨域 iframe，报错/无变化时自动附截图；桌面动作默认已回传最新画面，无需重复观察；4) 遇到顶置「⚠️ 检测到弹窗/校验提示」必须先完整读完报错正文再决定点击，切勿盲点确定；若收到「结果未知」「未取得新帧」「歧义候选」「禁用控件」「实际命中不符」「点击前语义护栏拦截」或「检测到你移动了物理鼠标」，必须先重新观察或暂停汇报，严禁盲目重复点击、输入或提交。";

pub(super) async fn load_actor_cfg(
    app: &crate::App,
    wire: &crate::wire::Transport,
    sid: i64,
    tid: i64,
    agent_id: i64,
    actor_id: i64,
) -> Option<ActorCfg> {
    let loaded = app.db.run(false, move |c| {
        let cur_mid: i64 = c.query_row(
            "SELECT coalesce(model_id,0) FROM agents WHERE session_id=?1 AND id=?2",
            params![sid, agent_id],
            |r| r.get(0),
        )?;
        if cur_mid == actor_id {
            return Ok(None);
        }
        let row = c.query_row(
            "SELECT m.name,m.api_format,coalesce(nullif(m.base_url,''),p.base_url,''),coalesce(m.context_window,0),coalesce(p.name,m.provider,'')
             FROM models m LEFT JOIN providers p ON p.id=m.provider_id
             WHERE m.id=?1 AND m.is_active=1 AND (p.id IS NULL OR p.is_active)",
            [actor_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)?, r.get::<_, String>(4)?)),
        ).optional()?;
        let binding = crate::provider_transport::select(c, actor_id)?
            .map(|b| b.attach_actor(c, sid, tid, agent_id)).transpose()?;
        Ok(row.map(|(n, f, b, w, p)| (n, f, b, w.max(0) as u64, p, binding, super::control::fast_effort(c,actor_id))))
    }).await.ok().flatten();
    loaded.and_then(|(name, fmt, base, win, provider, binding, effort)| {
        let format = binding.as_ref().map(|b| b.format).or_else(|| wire.select(&fmt, &base))?;
        Some(ActorCfg { id: actor_id, name, provider, format, binding, local_url: None, window: win, effort })
    })
}

pub(super) async fn build_subagent_reminder(app: &crate::App, sid: i64, step_index: usize) -> Option<String> {
    let active: Result<Vec<String>> = app.db.run(false, move |c| {
        let mut st = c.prepare_cached(
            "SELECT id,coalesce(name,'SubAgent') FROM agents WHERE session_id=?1 AND kind='sub' AND status='running' ORDER BY id LIMIT 32",
        )?;
        let rows = st.query_map([sid], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        Ok(rows.map(|r| r.map(|(id, n)| format!("#{id}「{n}」"))).collect::<rusqlite::Result<_>>()?)
    }).await;
    let unknown = active.is_err();
    let active_names = active.unwrap_or_default();
    if !unknown && step_index != 0 && active_names.is_empty() { return None; }
    let cap = crate::global::limits().cap;
    let used = active_names.len() as i64;
    let left = (cap - used).max(0);
    Some(if unknown {
        "[子代理并发额度] 当前在跑数量待核对，请暂缓派发并先查询状态。".to_owned()
    } else if active_names.is_empty() {
        format!("[子代理并发额度] 上限 {cap}｜当前在跑 0｜剩余 {left}。请勿单批或并发派发超过 {cap} 个子代理，每次派发回执也会附带实时额度。")
    } else if left == 0 {
        format!("[子代理并发额度] 上限 {cap}｜当前在跑 {used}（{}）｜剩余 0。并发额度已满，请勿继续调用 spawn_subagent，请先调用 collect_results 等待现有子代理完成。", active_names.join("、"))
    } else {
        format!("[子代理并发额度] 上限 {cap}｜当前在跑 {used}（{}）｜剩余 {left}。如需继续派发，请确保总在跑数不超过上限 {cap}。", active_names.join("、"))
    })
}

pub(super) fn apply_subagent_reminder(outbound: &mut V, reminder: &Option<String>, ta3_request: bool) {
    let Some(text) = reminder.as_deref() else { return; };
    if let Some(msgs) = outbound["messages"].as_array_mut() {
        if ta3_request {
            if let Some(first) = msgs.first_mut()
                && first["role"] == "system"
                && let Some(merged) = first["content"].as_str().map(|existing| format!("{existing}\n\n{text}"))
            {
                first["content"] = json!(merged);
            } else {
                msgs.insert(0, json!({"role": "system", "content": text}));
            }
        } else {
            msgs.push(json!({"role": "system", "content": text}));
        }
    }
}

pub(super) fn agent_tools_out_ok(text: String) -> crate::agent_tools_fs::ToolOutcome {
    crate::agent_tools_fs::ToolOutcome::ok(text, json!({}))
}

pub(super) fn agent_tools_out_err(err: impl Into<String>) -> crate::agent_tools_fs::ToolOutcome {
    crate::agent_tools_fs::ToolOutcome::err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn structured_preview_keeps_long_decisions_bounded() {
        let args = json!({"questions":[{"question":"说明".repeat(360)}]});
        for tool in ["ask_user_question", "plan_workflow"] {
            assert_eq!(
                serde_json::from_str::<V>(&args_preview(tool, &args)).unwrap(),
                args
            );
        }
        assert!(args_preview("fs_write", &args).ends_with('…'));
        assert!(args_preview("plan_workflow", &json!({"goal":"a".repeat(17000)})).ends_with('…'));
    }

    #[test]
    fn visual_history_compacts_in_batches_without_touching_user_images() {
        let mk = |tag: &str| {
            json!({"role":"user","content":[{"type":"text","text":tag},{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,AA"}}]})
        };
        let user_img = mk("用户上传截图");
        let mut msgs = vec![user_img.clone()];
        for i in 0..7 {
            msgs.push(mk(&format!("[电脑操控实时屏幕画面] 时间 {} ms · desktop_click 已返回",i+500)));
            let prefix=msgs.clone();
            assert_eq!(compact_visual_history(&mut msgs,8,2),0);
            assert_eq!(msgs,prefix);
        }
        msgs.push(mk("[内置浏览器实时截图]"));
        assert_eq!(compact_visual_history(&mut msgs,8,2),6);
        assert_eq!(msgs[0],user_img);
        for (i,item) in msgs[1..7].iter().enumerate(){
            assert!(item["content"].as_str().unwrap().contains(&format!("{} ms · desktop_click 已返回",i+500)));
            assert!(!item.to_string().contains("base64"));
        }
        assert!(msgs[7..].iter().all(is_stream_visual_msg));
        let folded=msgs.clone();
        assert_eq!(compact_visual_history(&mut msgs,8,2),0);
        assert_eq!(msgs,folded);
        assert_eq!(compact_visual_history(&mut msgs,1,1),1);
        assert_eq!(msgs[0],user_img);
    }

    #[test]
    fn latest_input_is_not_cumulative_billing() {
        let first = merge_usage(&V::Null, &json!({"prompt_tokens":410000,"completion_tokens":12}));
        let second = merge_usage(&first, &json!({"prompt_tokens":454371,"completion_tokens":8}));
        assert_eq!(second["last_prompt_tokens"], 454371);
        assert_eq!(second["prompt_tokens"], 864371);
        assert_eq!(second["completion_tokens"], 20);
        assert_eq!(merge_usage(&second, &json!({}))["last_prompt_tokens"], 454371);
    }

    #[test]
    fn unindexed_parallel_calls_keep_separate_arguments() {
        let mut batch = ToolBatch::default();
        batch
            .append(&json!([
                {"id":"a","function":{"name":"fs_read","arguments":"{}"}},
                {"id":"b","function":{"name":"grep","arguments":"{}"}}
            ]))
            .unwrap();
        assert_eq!(batch.items.len(), 2);
        assert_eq!(batch.items[1].name, "grep");
        assert!(batch.append(&json!([{"index":0,"id":"c"}])).is_err());
    }

    #[test]
    fn tool_batch_accumulates_multiple_parallel_calls() {
        let mut b = ToolBatch { enabled: true, ..Default::default() };
        b.append(&json!([
            {"index": 0, "id": "c1", "function": {"name": "fs_", "arguments": "{\"pa"}},
            {"index": 1, "id": "c2", "function": {"name": "grep", "arguments": "{\"pattern\":"}}
        ]))
        .unwrap();
        b.append(&json!([
            {"index": 0, "function": {"name": "read", "arguments": "th\":\"a.rs\"}"}},
            {"index": 1, "function": {"arguments": "\"fn\"}"}}
        ]))
        .unwrap();
        assert_eq!(b.items.len(), 2);
        assert_eq!(b.items[0].name, "fs_read");
        assert_eq!(b.items[0].args, "{\"path\":\"a.rs\"}");
        assert_eq!(b.items[1].name, "grep");
        assert_eq!(b.items[1].args, "{\"pattern\":\"fn\"}");
    }

    #[test]
    fn tool_batch_handles_many_parallel_and_sparse_indices() {
        let mut b = ToolBatch { enabled: true, ..Default::default() };
        let many: Vec<V> = (0..40)
            .map(|i| json!({"index": i * 2 + 5, "id": format!("c{i}"), "function": {"name": "fs_read", "arguments": "{}"}}))
            .collect();
        b.append(&V::Array(many)).unwrap();
        assert_eq!(b.items.len(), 40);
        assert_eq!(b.items[39].index, 83);
    }
}
