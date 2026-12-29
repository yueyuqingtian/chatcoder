//! plan-compact-ai-1226：新版轮内 AI 模型结构化上下文压缩运行时（状态跟踪、熔断、模型调用、落库检查点与事件广播）。
use super::{budget, prompt};
use crate::{App, store::*, wire::Feed};
use std::collections::BTreeSet;

pub(crate) const MAX_CONSECUTIVE_FAILURES: u8 = 3;
pub(crate) const MAX_COMPACTS_PER_TURN: usize = 4;

/// 每轮独立维护的上下文占用与压缩熔断跟踪器。
#[derive(Debug, Default)]
pub(crate) struct Tracker {
    pub last_real_prompt: usize,
    pub last_est_raw: usize,
    pub compact_failures: u8,
    pub compact_count: usize,
    pub manual: Option<super::manual::Receipt>,
}

impl Tracker {
    /// 新轮启动时读取数据库最近一次真实 `prompt_tokens`（与占用环同口径：仅在 `<= window` 且非压缩估算时采信）。
    pub(crate) async fn seed(app: &App, sid: i64, window: usize) -> Self {
        let row = app.db.run(false, move |c| {
            Ok(c.query_row(
                "SELECT last_prompt_tokens,
                    coalesce(json_extract(CASE WHEN json_valid(shared_context) THEN shared_context ELSE '{}' END,'$.last_usage_source'),''),
                    coalesce(json_extract(CASE WHEN json_valid(shared_context) THEN shared_context ELSE '{}' END,'$.last_est_raw_tokens'),0)
                 FROM sessions WHERE id=?1",
                [sid],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)),
            ).optional()?)
        }).await.ok().flatten();
        let mut tracker = Self::default();
        if let Some((tokens, src, raw)) = row
            && tokens > 0
            && src != "est_after_compact"
            && (window == 0 || (tokens as usize) <= window)
        {
            tracker.last_real_prompt = tokens as usize;
            tracker.last_est_raw = raw.max(0) as usize;
        }
        tracker
    }

    // plan-core4-1228：工具表缩减或屏幕帧折叠时仍沿用真实分词比例，避免下一步骤退回未校准的估算。
    pub(crate) fn used_tokens(&self, est_raw: usize) -> usize {
        if self.last_real_prompt == 0 || self.last_est_raw == 0 {
            return self.last_real_prompt.max(((est_raw as u128 * 115).div_ceil(100)).min(usize::MAX as u128) as usize);
        }
        let factor = (self.last_real_prompt as f64 / self.last_est_raw as f64).clamp(0.85, 1.85);
        if let Some(new) = est_raw.checked_sub(self.last_est_raw) {
            self.last_real_prompt.saturating_add((new as f64 * factor).round() as usize)
        } else {
            (est_raw as f64 * factor).round() as usize
        }
    }

    pub(crate) fn observe(&mut self, est_sent: usize, latest_prompt: usize) {
        if latest_prompt > 0 {
            self.last_real_prompt = latest_prompt;
            self.last_est_raw = est_sent;
        }
    }

    pub(crate) fn reset_after_compact(&mut self) {
        self.last_real_prompt = 0;
        self.last_est_raw = 0;
        self.compact_failures = 0;
        self.compact_count = self.compact_count.saturating_add(1);
    }

    pub(crate) fn can_auto_compact(&self) -> bool {
        self.compact_failures < MAX_CONSECUTIVE_FAILURES && self.compact_count < MAX_COMPACTS_PER_TURN
    }
}

pub(crate) enum CompactOutcome {
    Compacted,
    Skipped,
    HostClosing,
}

#[derive(Default)]
pub(crate) struct Archive {
    pub excerpts: Vec<i64>,
    pub anchor: Option<i64>,
    pub cap: usize,
    pub batch:String,
    pub count:usize,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn persist_checkpoint(
    c: &Connection,
    sid: i64,
    tid: i64,
    trigger: &str,
    wrapped_text: &str,
    candidate_prior_ids: &[i64],
    shadowed_tokens: usize,
    saved_tokens: usize,
    post_compact_tokens: usize,
    in_turn: bool,
    receipt: &Archive,
) -> Result<Option<V>> {
    let raw: String = c.query_row("SELECT coalesce(shared_context,'{}') FROM sessions WHERE id=?1", [sid], |r| r.get(0))
        .optional()?.ok_or_else(|| fail(404, "会话不存在"))?;
    let mut ctx: V = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
    if !ctx.is_object() { ctx = json!({}); }
    for key in ["compactions", "compacted_ids"] {
        if ctx[key].is_null() { ctx[key] = json!([]); }
        if !ctx[key].is_array() { return Err(fail(409, "会话压缩记录格式异常")); }
    }
    let mut regular_ids = BTreeSet::new();
    let mut old_summary_ids = BTreeSet::new();
    if !candidate_prior_ids.is_empty() {
        let mut uniq: Vec<i64> = candidate_prior_ids.iter().copied().filter(|&id| id > 0).collect();
        uniq.sort_unstable();
        uniq.dedup();
        let mut stmt = c.prepare_cached(
            "SELECT m.id, m.msg_type, m.turn_id,
                CASE WHEN json_valid(m.content) THEN coalesce(json_extract(m.content,'$.checkpoint'),0) ELSE 0 END
             FROM messages m
             WHERE m.session_id=?1 AND m.thread_id IS NULL AND m.deleted IS 0
               AND (m.turn_id IS NULL OR m.turn_id<?2 OR (m.turn_id=?2 AND (?4 OR m.msg_type='summary')))
               AND m.id IN (SELECT value FROM json_each(?3) WHERE type='integer')
               AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.id=m.turn_id AND t.status='rolled_back')",
        )?;
        for row in stmt.query_map(params![sid, tid, json!(uniq), in_turn||trigger=="manual"], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?.unwrap_or(0), r.get::<_, i64>(3)?))
        })? {
            let (id, kind, msg_tid, ck) = row?;
            if kind == "summary" && ck == 1 { old_summary_ids.insert(id); }
            else if msg_tid < tid || in_turn || trigger=="manual" { regular_ids.insert(id); }
        }
    }
    let shadowed: Vec<i64> = regular_ids.into_iter().collect();
    let idx = ctx["compactions"].as_array().unwrap().len() + 1;
    let key = format!("native-{sid}-{tid}-{idx}");
    let mut block = json!({
        "compaction_id": key, "index": idx, "trigger": trigger, "summary_source": "model",
        "in_turn": in_turn, "created_at": now(c)?, "shadowed_ids": shadowed,
        "shadowed_tokens": shadowed_tokens, "saved_tokens": saved_tokens,
        "post_compact_tokens": post_compact_tokens,
    });
    if !receipt.excerpts.is_empty(){
        block["excerpt_ids"]=json!(&receipt.excerpts);
        block["replay_anchor"]=json!(receipt.anchor);
        block["excerpt_cap"]=json!(receipt.cap);
    }
    let mut content = block.clone();
    if !receipt.batch.is_empty(){
        block["note_batch"]=json!(&receipt.batch);
        block["note_count"]=json!(receipt.count);
    }
    content["text"] = json!(wrapped_text);
    content["checkpoint"] = json!(true);
    if c.execute(
        "INSERT INTO messages(session_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
         VALUES(?,?,'system','summary',?,0,0)",
        params![sid, tid, content],
    )? != 1 { return Err(fail(409, "压缩检查点未写入")); }
    let msg_id = c.last_insert_rowid();
    block["summary_message_id"] = json!(msg_id);
    if !old_summary_ids.is_empty() && let Some(arr) = ctx["compactions"].as_array_mut() {
        for prev in arr.iter_mut() {
            let pid = prev["summary_message_id"].as_i64().unwrap_or(0);
            if old_summary_ids.contains(&pid) && prev["restored"] != true {
                prev["merged"] = V::Bool(true);
                prev["merged_into"] = json!(key);
            }
        }
    }
    ctx["compactions"].as_array_mut().unwrap().push(block);
    let mut existing: BTreeSet<i64> = ctx["compacted_ids"].as_array().unwrap().iter().filter_map(V::as_i64).collect();
    existing.extend(shadowed.iter().copied());
    ctx["compacted_ids"] = json!(existing.into_iter().collect::<Vec<_>>());
    ctx["last_usage_source"] = json!("est_after_compact");
    ctx["last_est_raw_tokens"] = json!(0);
    crate::compact::index::sync(c,sid,&ctx)?;
    if c.execute(
        "UPDATE sessions SET shared_context=?,last_prompt_tokens=?,message_revision=message_revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?",
        params![ctx, post_compact_tokens as i64, sid],
    )? != 1 { return Err(fail(409, "会话状态已变化")); }
    Ok(Some(crate::generation::message(c, msg_id)?))
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn compact_now(
    app: &App,
    feed: &Feed,
    sid: i64,
    tid: i64,
    model_id: i64,
    window: usize,
    used_tokens: usize,
    trigger: &str,
    emergency: bool,
    request: &mut V,
    history_rows: &mut usize,
    history_ids: &mut Vec<Vec<i64>>,
    tracker: &mut Tracker,
    reply: Option<&mut crate::wire::Reply>,
    closing_flag: &(impl Fn() -> bool + Sync),
) -> Result<CompactOutcome> {
    let ratio = if window > 0 { ((used_tokens as f64 / window as f64) * 1000.0).round() / 10.0 } else { 0.0 };
    feed.emit("compact.started", json!({
        "session_id": sid, "turn_id": tid, "agent_id": feed.agent,
        "used_tokens": used_tokens, "context_window": window, "ratio": ratio, "trigger": trigger,
    }));
    match run_compact_inner(app, feed, sid, tid, model_id, window, trigger, emergency, request, history_rows, history_ids, reply, tracker.manual, closing_flag).await {
        Ok(CompactOutcome::HostClosing) => Ok(CompactOutcome::HostClosing),
        Ok(CompactOutcome::Skipped) => {
            feed.emit("compact.failed", json!({
                "session_id": sid, "turn_id": tid, "agent_id": feed.agent,
                "error": "当前没有可安全压缩的较早历史", "failures": tracker.compact_failures, "circuit_open": false,
            }));
            Ok(CompactOutcome::Skipped)
        }
        Ok(ok @ CompactOutcome::Compacted) => {
            tracker.reset_after_compact();
            Ok(ok)
        }
        Err(err) => {
            if closing_flag() || err.0.as_u16() == 499 { return Ok(CompactOutcome::HostClosing); }
            tracker.compact_failures = tracker.compact_failures.saturating_add(1);
            let msg = err.1["message"].as_str().unwrap_or("自动压缩失败").to_owned();
            feed.emit("compact.failed", json!({
                "session_id": sid, "turn_id": tid, "agent_id": feed.agent,
                "error": msg, "failures": tracker.compact_failures,
                "circuit_open": tracker.compact_failures >= MAX_CONSECUTIVE_FAILURES,
            }));
            Err(err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_compact_inner(
    app: &App,
    feed: &Feed,
    sid: i64,
    tid: i64,
    model_id: i64,
    window: usize,
    trigger: &str,
    emergency: bool,
    request: &mut V,
    history_rows: &mut usize,
    history_ids: &mut Vec<Vec<i64>>,
    mut reply: Option<&mut crate::wire::Reply>,
    manual: Option<super::manual::Receipt>,
    closing_flag: &(impl Fn() -> bool + Sync),
) -> Result<CompactOutcome> {
    let extra=manual.map_or(0,|m|m.fixed);
    let before_cost=budget::request_cost(request).saturating_add(extra);
    let rows=request["messages"].as_array().ok_or_else(||fail(422,"上下文消息序列无效"))?;
    let sys_end=rows.iter().take_while(|m|m["role"]=="system"||m["role"]=="developer").count();
    let active=&rows[sys_end..];
    if history_ids.len()!=active.len(){return Err(fail(409,"压缩前无法核对每条消息的归属"));}
    let static_cost=before_cost.saturating_sub(active.iter().map(prompt::msg_cost).sum::<usize>());
    let mut quota=super::allocation::Budget::new(window,static_cost,emergency);
    let tip=quota.pin;
    let (pin,previous)=app.db.run(false,move|c|super::allocation::anchors(c,sid,tip)).await?;
    quota.fit(active,static_cost+budget::text(&pin))?;
    let Some(cut)=quota.cut(active,emergency||manual.is_some()).or_else(||quota.cut(active,true)) else {
        return Ok(CompactOutcome::Skipped);
    };
    let large:Vec<usize>=(cut..active.len()).filter(|&i|quota.large(&active[i])).collect();
    let mut items=Vec::new();
    let mut shadowed_tokens=0;
    for i in (0..cut).chain(large.iter().copied()){
        shadowed_tokens+=prompt::msg_cost(&active[i]);
        let ids=history_ids.get(i).map(|ids|ids.iter().filter(|n|**n>0).map(i64::to_string).collect::<Vec<_>>().join(",")).unwrap_or_default();
        for mut item in prompt::format_transcript_items(&active[i..=i]){
            if !ids.is_empty(){item.push_str(&format!(" [原消息 #{ids}]"));}
            items.push(item);
        }
    }
    if items.is_empty(){return Ok(CompactOutcome::Skipped);}
    let lang=prompt::detect_language(active);
    let summary=super::mapreduce::summarize(app,sid,model_id,window,&items,lang,quota.summary,closing_flag).await?;
    if closing_flag(){return Ok(CompactOutcome::HostClosing);}
    let mut mapping=history_ids.clone();
    let needed=mapping.iter().take(cut).flatten().any(|&n|n<0)
        ||large.iter().any(|&i|mapping[i].iter().any(|&n|n<0));
    let pending=super::live::Pending::prepare(reply.as_deref_mut(),needed);
    let in_turn=manual.is_none()&&(cut>*history_rows||needed);
    let (has_pending,flushed)=(!pending.batch.is_empty(),pending.len());
    let trigger_owned=trigger.to_owned();
    let agent=feed.agent;
    let mut tail=active[cut..].to_vec();
    let result=app.db.run(true,move|c|{
        if let Some(check)=manual {
            check.verify(c,sid)?;
        } else {
            let current=c.query_row("SELECT EXISTS(SELECT 1 FROM turns t JOIN agents a ON a.turn_id=t.id
                WHERE t.id=? AND t.session_id=? AND a.id=? AND a.session_id=t.session_id
                AND a.kind='main' AND a.status='running' AND t.status='running' AND NOT t.inherited)",
                params![tid,sid,agent],|r|r.get::<_,bool>(0))?;
            if !current{return Err(fail(409,"当前轮次已结束，未保存过期摘要"));}
        }
        let notes=pending.flush(c,sid,tid,agent,&mut mapping)?;
        let prior_ids:Vec<i64>=mapping[..cut].iter().flatten().copied().collect();
        if prior_ids.iter().any(|&n|n<=0) {return Err(fail(409,"无法定位本轮被压缩的原文"));}
        let mut archive=Archive{batch:pending.batch,count:flushed,cap:quota.tool,..Default::default()};
        if cut==0 {archive.anchor=mapping.iter().flatten().find(|id|**id>0).copied();}
        for i in large{
            let id=mapping[i].iter().find(|v|**v>0).copied().ok_or_else(||fail(409,"无法确认大工具结果的原文编号"))?;
            let body=tail[i-cut]["content"].as_str().unwrap_or("");
            let quoted=super::allocation::tool_excerpt(body,id,quota.tool);
            tail[i-cut]["content"]=json!(quoted);
            archive.excerpts.push(id);
        }
        if prior_ids.is_empty() && archive.excerpts.is_empty(){return Err(fail(409,"找不到可归档的真实消息"));}
        let appendix=super::allocation::directory(c,sid,&prior_ids,&archive.excerpts,&previous)?;
        let wrapped=prompt::wrap_checkpoint(&format!("{pin}{summary}\n\n{appendix}"),lang);
        let checkpoint=json!({"role":"assistant","content":wrapped});
        let after=static_cost+prompt::msg_cost(&checkpoint)+tail.iter().map(prompt::msg_cost).sum::<usize>();
        if after>=before_cost {return Err(fail(409,"压缩摘要未减小上下文占用，已保留原历史"));}
        if after>quota.max {
            return Err(fail(413,format!("系统提示、工具和最近一组消息需要约 {after} tokens，超过压缩上限 {}，已保留原历史",quota.max)));
        }
        let saved=before_cost-after;
        let msg=persist_checkpoint(c,sid,tid,&trigger_owned,&wrapped,&prior_ids,shadowed_tokens,saved,after,in_turn,&archive)?
            .ok_or_else(||fail(409,"压缩检查点未确认"))?;
        mapping.drain(..cut);
        mapping.insert(0,vec![msg["id"].as_i64().ok_or_else(||fail(409,"压缩检查点缺少消息编号"))?]);
        Ok((notes,msg,checkpoint,tail,mapping,after,saved))
    }).await?;
    let (notes,saved,checkpoint,tail,mapping,after_tokens,saved_tokens)=result;
    let saved_msg=Some(saved);
    let array=request["messages"].as_array_mut().unwrap();
    array.truncate(sys_end);
    array.push(checkpoint);
    array.extend(tail);
    *history_ids=mapping;
    *history_rows=1+history_rows.saturating_sub(cut);
    if let Some(reply)=reply{
        if has_pending{reply.compact_note_count=flushed;}
        reply.last_est_raw_tokens=0;
        reply.compact_reset=true;
    }
    for msg in notes{feed.emit("message.created",json!({"msg":msg}));}
    let post_ratio = if window > 0 { ((after_tokens as f64 / window as f64) * 1000.0).round() / 10.0 } else { 0.0 };
    if let Some(msg) = saved_msg {
        let content = &msg["content"];
        let (cid, index) = (content["compaction_id"].clone(), content["index"].clone());
        feed.emit("message.created", json!({"msg": msg}));
        feed.emit("compact.summary", json!({
            "session_id": sid, "turn_id": tid, "agent_id": feed.agent,
            "compaction_id": cid, "index": index, "summary_message_id": msg["id"],
            "shadowed_tokens": shadowed_tokens, "saved_tokens": saved_tokens,
            "post_compact_tokens": after_tokens, "post_compact_ratio": post_ratio, "summary_source": "model",
        }));
        feed.emit("usage.update", json!({
            "session_id": sid, "turn_id": tid,
            "usage": {"prompt_tokens": after_tokens, "completion_tokens": 0, "usage_source": "est_after_compact"}
        }));
        feed.emit("compact.completed", json!({
            "session_id": sid, "turn_id": tid, "agent_id": feed.agent,
            "compaction_id": cid, "summary_message_id": msg["id"],
            "shadowed_tokens": shadowed_tokens, "saved_tokens": saved_tokens,
            "post_compact_tokens": after_tokens, "post_compact_ratio": post_ratio,
            "summary_source": "model", "trigger": trigger,"below_target":after_tokens<quota.min,
        }));
    }
    Ok(CompactOutcome::Compacted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracker_uses_real_delta_and_trips_circuit_breaker() {
        let mut t = Tracker::default();
        assert_eq!(t.used_tokens(40_000), 46_000);
        t.observe(40_000, 90_000);
        assert_eq!(t.used_tokens(42_500), 94_625);
        assert_eq!(t.used_tokens(30_000), 55_500);
        t.observe(520_000, 880_000);
        assert!(t.used_tokens(580_000) >= 900_000);
        assert_eq!(t.used_tokens(510_000), 863_077);
        assert!(t.can_auto_compact());
        t.compact_failures = 2;
        assert!(t.can_auto_compact());
        t.compact_failures = 3;
        assert!(!t.can_auto_compact());
        t.reset_after_compact();
        assert_eq!(t.compact_failures, 0);
        assert_eq!(t.last_real_prompt, 0);
        assert!(t.can_auto_compact());
    }

    #[test]
    fn keep_from_preserves_tool_pairs_and_allows_orphan_interrupted_call() {
        let mut msgs = vec![
            json!({"role": "system", "content": "rules"}),
            json!({"role": "user", "content": "旧问题".repeat(1200)}),
            json!({"role": "assistant", "content": "", "tool_calls": [{"id": "orphan", "function": {"name": "ask_user_question", "arguments": "{}"}}]}),
            json!({"role": "assistant", "content": "继续"}),
            json!({"role": "user", "content": "新需求".repeat(600)}),
            json!({"role": "assistant", "content": "", "tool_calls": [{"id": "k1", "function": {"name": "fs_read", "arguments": "{}"}}]}),
            json!({"role": "tool", "tool_call_id": "k1", "name": "fs_read", "content": "内容".repeat(400)}),
        ];
        let keep = prompt::select_keep_from(&msgs, 10_000, false).expect("must pick cut");
        assert!(keep > 1);
        assert_ne!(msgs[keep]["role"], "tool");
        let items = prompt::format_transcript_items(&msgs[1..keep]);
        assert!(items.iter().any(|l| l.contains("ask_user_question")));
        msgs.push(json!({"role": "assistant", "content": "完成"}));
        assert!(prompt::select_keep_from(&msgs[..2], 32_000, false).is_none());
    }

    #[test]
    fn clean_summary_strips_analysis_and_fences_and_rejects_unclosed() {
        let raw = "<analysis>内部推导</analysis>\n```markdown\n## 核心诉求与目标\n- 修好压缩\n```";
        assert_eq!(prompt::clean_model_summary(raw).unwrap(), "## 核心诉求与目标\n- 修好压缩");
        assert!(prompt::clean_model_summary("<analysis>未闭合").is_err());
        assert!(prompt::clean_model_summary("   ").is_err());
        assert_eq!(prompt::detect_language(&[json!({"role":"user","content":"请帮我重构这个压缩功能"})]), "zh");
        assert_eq!(prompt::detect_language(&[json!({"role":"user","content":"Please refactor the compaction pipeline"})]), "en");
    }

    #[test]
    fn chunk_transcript_bounds_oversized_history_and_keeps_first_and_last() {
        let items: Vec<String> = (0..12).map(|i| format!("[消息 {i}] {}", "甲".repeat(800))).collect();
        let chunks = prompt::chunk_transcript(&items, 2_000);
        assert!(chunks.len()>4);
        for item in 0..12 { assert!(chunks.join("").contains(&format!("[消息 {item}]"))); }
        assert!(chunks.iter().all(|s|budget::text(s)<=2_000));
        assert!(chunks[0].contains("[消息 0]"));
        assert!(chunks.last().unwrap().contains("[消息 11]"));
    }

    #[test]
    fn persist_checkpoint_merges_prior_summary_and_sets_est_after_compact() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE sessions(id INTEGER PRIMARY KEY, shared_context TEXT, last_prompt_tokens INTEGER, message_revision INTEGER DEFAULT 0, updated_at TEXT);
             CREATE TABLE turns(id INTEGER PRIMARY KEY, session_id INTEGER, status TEXT);
             CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id INTEGER, turn_id INTEGER, thread_id INTEGER, sender_type TEXT, sender_id INTEGER, msg_type TEXT, content TEXT, token_usage INTEGER, deleted INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
             INSERT INTO sessions(id,shared_context,last_prompt_tokens) VALUES(1,'{\"compactions\":[{\"compaction_id\":\"old\",\"index\":1,\"summary_message_id\":10,\"shadowed_ids\":[1]}],\"compacted_ids\":[1]}',90000);
             INSERT INTO turns VALUES(1,1,'completed'),(2,1,'completed'),(3,1,'running');
             INSERT INTO messages(id,session_id,turn_id,sender_type,msg_type,content) VALUES
               (1,1,1,'user','text','{\"text\":\"旧1\"}'),
               (10,1,1,'system','summary','{\"text\":\"旧摘要\",\"checkpoint\":true}'),
               (11,1,2,'user','text','{\"text\":\"第2轮需求\"}'),
               (12,1,2,'agent','text','{\"text\":\"第2轮答复\"}'),
               (13,1,3,'user','text','{\"text\":\"当前轮\"}');",
        ).unwrap();
        let msg = persist_checkpoint(&c, 1, 3, "pressure", "<compacted-summary>合并摘要</compacted-summary>", &[10, 11, 12, 13], 5000, 4200, 22000, false,&Archive::default())
            .unwrap().unwrap();
        assert_eq!(msg["content"]["summary_source"], "model");
        let shadowed = msg["content"]["shadowed_ids"].as_array().unwrap();
        assert_eq!(shadowed, &vec![json!(11), json!(12)]);
        let (raw, tokens): (String, i64) = c.query_row("SELECT shared_context,last_prompt_tokens FROM sessions WHERE id=1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        let ctx: V = serde_json::from_str(&raw).unwrap();
        assert_eq!(tokens, 22000);
        assert_eq!(ctx["last_usage_source"], "est_after_compact");
        assert_eq!(ctx["compactions"][0]["merged"], true);
        assert_eq!(ctx["compactions"][1]["index"], 2);
        assert_eq!(ctx["compacted_ids"], json!([1, 11, 12]));
    }

    #[tokio::test]
    async fn compact_now_emits_started_and_failed_without_truncating_on_missing_model() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        let db = Db::start(db_path.clone(), true, true, false).unwrap();
        db.run_sessions(true, |c,_,delta| {
            c.execute_batch(
                "INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
                 VALUES(1,'t','/tmp',0,0,0,0);
                 INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,shared_context)
                 VALUES(7,1,'测试','active',0,'agent',90000,'none',0,'{}');",
            )?;
            delta.born(crate::session_life::EntityKey::Session(7));
            Ok(())
        }).await.unwrap();
        let settings = crate::config::Config::new(&db_path, true);
        let wire = crate::wire::Transport::init().unwrap();
        let engine = crate::generation::Engine {
            wire,
            slots: std::sync::Arc::new(tokio::sync::Semaphore::new(1)),
            lifecycle: Default::default(),
        };
        let app = crate::assemble(db, settings, engine, true).unwrap();
        let mut req = json!({
            "model": "missing",
            "messages": [
                {"role": "system", "content": "rules"},
                {"role": "user", "content": "需求".repeat(1200)},
                {"role": "assistant", "content": "答复".repeat(1200)},
                {"role": "user", "content": "最新要求"},
            ],
        });
        let before = req["messages"].clone();
        let mut rows = 2usize;
        let mut ids = vec![vec![1], vec![2]];
        let mut tracker = Tracker::default();
        let res = compact_now(&app, &Feed {
            room: None,
            hub: app.hub.clone(),
            session: 7,
            agent: 1,
            started: std::time::Instant::now(),
        }, 7, 3, 999, 10_000, 9_200, "pressure", false, &mut req, &mut rows, &mut ids, &mut tracker, None, &|| false).await;
        assert!(res.is_err());
        assert_eq!(req["messages"], before);
        assert_eq!(tracker.compact_failures, 1);
        let events = app.hub.test_events(7);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["event"], "compact.started");
        assert_eq!(events[1]["event"], "compact.failed");
    }
}
