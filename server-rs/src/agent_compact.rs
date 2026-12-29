//! plan-fix21-1 以已完成轮次为单位建立本地摘录，避免历史超出窗口时直接丢掉较早约定。
//! 原文留在消息表，恢复、撤销和分叉沿用工作台已有的检查点契约。
use crate::store::*;
#[path="context_read_budget.rs"]
pub(crate) mod budget;
#[path="agent_compact_prompt.rs"]
pub(crate) mod prompt;
#[path="agent_compact_allocation.rs"]
pub(crate) mod allocation;
#[path="agent_compact_mapreduce.rs"]
mod mapreduce;
#[path="agent_compact_turn.rs"]
pub(crate) mod live;
#[cfg(test)]
#[path="agent_compact_tests.rs"]
mod integration;
#[path="agent_compact_manual.rs"]
pub(crate) mod manual;
#[path="agent_compact_llm.rs"]
pub(crate) mod llm;

fn excerpt(body: &str) -> String {
    let mut head: String = body.chars().take(144).collect();
    if body.chars().nth(216).is_some() {
        head.push('…');
        head.extend(
            body.chars()
                .rev()
                .take(64)
                .collect::<Vec<_>>()
                .into_iter()
                .rev(),
        );
    } else {
        head = body.to_owned();
    }
    head.replace("<compacted-summary>", "")
        .replace("</compacted-summary>", "")
}

pub(crate) fn checkpoint(
    c: &Connection,
    sid: i64,
    tid: i64,
    model: i64,
    input: i64,
) -> Result<Option<V>> {
    let Some((window, raw)) = c
        .query_row(
            "SELECT m.context_window,coalesce(s.shared_context,'{}') FROM sessions s
         JOIN models m ON m.id=?2 WHERE s.id=?1",
            [sid, model],
            |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?
    else {
        return Ok(None);
    };
    // plan-ctx26-1 缺少供应商用量时沿用占用环的本地估算，临时切换模型以本轮为准。
    let input = if input > 0 { input } else {
        crate::messages::usage(c, sid)?["total"].as_i64().unwrap_or_default()
    };
    if input < budget::threshold(budget::window(window), crate::global::limits().compact_ratio) as i64 {
        return Ok(None);
    }
    let Ok(mut ctx) = serde_json::from_str::<V>(&raw) else {
        return Ok(None);
    };
    if !ctx.is_object() {
        return Ok(None);
    }
    for key in ["compactions", "compacted_ids"] {
        if ctx[key].is_null() {
            ctx[key] = json!([]);
        }
        if !ctx[key].is_array() {
            return Ok(None);
        }
    }
    // 最近两轮保持原样。只处理同一会话的主线程，排除撤回、已压缩的消息和未完成的轮次。
    let mut query = c.prepare_cached(
        "WITH earlier AS (
           SELECT id FROM turns WHERE session_id=?1 AND status='completed' AND id<=?2
           ORDER BY id DESC LIMIT -1 OFFSET 2
         )
         SELECT m.id,m.turn_id,m.msg_type,m.content
         FROM messages m JOIN earlier e ON e.id=m.turn_id
         WHERE m.session_id=?1 AND m.thread_id IS NULL AND m.deleted IS 0
         AND m.sender_type='agent' AND m.msg_type IN ('text','tool_call','tool_result')
         AND m.id NOT IN (SELECT value FROM json_each(?3) WHERE type='integer')
         AND json_valid(m.content)
         ORDER BY m.id DESC LIMIT 129",
    )?;
    let mut stream = query.query(params![sid, tid, ctx["compacted_ids"]])?;
    let mut lines = Vec::new();
    let mut tokens = 0;
    let mut bytes = 0;
    let mut cut = None;
    let mut seen=0;
    let mut tool_rows:std::collections::BTreeMap<(i64,String),Vec<(String,String,i64,usize,Option<bool>)>>=Default::default();
    while let Some(r) = stream.next()? {
        bytes += r.get_ref(3)?.as_str().map(str::len).unwrap_or_default();
        seen+=1;
        if seen > 128 || bytes > 4 * 1024 * 1024 {
            cut = Some(r.get::<_, i64>(1)?);
            break;
        }
        let body: String = r.get(3)?;
        let kind: String = r.get(2)?;
        let Ok(content) = serde_json::from_str::<V>(&body) else {
            continue;
        };
        let turn: i64 = r.get(1)?;
        let n = crate::messages::estimate(&kind, &content);
        let id=r.get::<_,i64>(0)?;
        if kind=="text"{
            if let Some(text)=content["text"].as_str().filter(|s|!s.trim().is_empty()){
                lines.push((turn,id,vec![id],n,format!("助手（原消息 #{id}）：{}",excerpt(&budget::safe_lines(text.trim())))));
            }
        }else if let (Some(key),Some(tool))=(content["call_key"].as_str(),content["tool"].as_str()){
            // A lone call/result, duplicate or ambiguous key stays outside the shadow set.
            if !key.is_empty()&&key.len()<=256&&!tool.is_empty()&&tool.len()<=80&&tool.bytes().all(|c|c.is_ascii_alphanumeric()||matches!(c,b'_'|b'-'|b'.')){
                tool_rows.entry((turn,key.to_owned())).or_default().push((kind,tool.to_owned(),id,n,content["ok"].as_bool()));
            }
        }
    }
    drop(stream);
    // plan-ctx26-1 长工具轮次可能跨越读取上限。仅核对边界轮的键，防止漏看重名调用或整轮永远无法压缩。
    let mut ambiguous = std::collections::HashSet::new();
    if let Some(turn) = cut && tool_rows.keys().any(|(t, _)| *t == turn) {
        let mut keys = c.prepare_cached(
            "SELECT json_extract(content,'$.call_key') AS k FROM messages
             WHERE session_id=? AND turn_id=? AND thread_id IS NULL AND deleted IS 0
               AND sender_type='agent' AND msg_type IN ('tool_call','tool_result')
               AND CASE WHEN json_valid(content) THEN json_type(content,'$.call_key')='text' END
             GROUP BY k HAVING count(*)>2"
        )?;
        for key in keys.query_map([sid,turn], |r| r.get::<_,String>(0))? {
            ambiguous.insert(key?);
        }
    }
    for ((turn,key),mut pair) in tool_rows{
        if pair.len()!=2 || (Some(turn)==cut && ambiguous.contains(&key)) { continue; }
        pair.sort_by_key(|p|p.2);
        let (call,out)=(&pair[0],&pair[1]);
        if call.0!="tool_call"||out.0!="tool_result"||call.1!=out.1{continue;}
        let Some(ok)=out.4 else{continue;};
        lines.push((turn,call.2,vec![call.2,out.2],call.3+out.3,format!("工具 {}：{}；原调用 #{}、结果 #{} 可从本会话恢复核对（未摘录参数或输出）。",
            call.1,if ok{"成功"}else{"失败"},call.2,out.2)));
    }
    // plan-ctx26-1 摘录过长时按完整调用对分批，未进入摘要的原文必须继续参与回放。
    lines.sort_by_key(|r| r.1);
    let mut shadowed = Vec::new();
    let mut notes = Vec::new();
    let mut remaining = 16_384usize - 128;
    for (_, _, ids, original, note) in lines {
        if note.len() + 1 > remaining || budget::text(&note) >= original {
            continue;
        }
        remaining -= note.len() + 1;
        shadowed.extend(ids);
        tokens += original;
        notes.push(note);
    }
    shadowed.sort_unstable();
    if notes.is_empty() || tokens < 256 {
        return Ok(None);
    }
    let text = format!(
        "<compacted-summary>较早对话摘录（仅供参考）\n{}</compacted-summary>",
        notes.join("\n")
    );
    let cost = crate::messages::estimate("summary", &json!({"text":text}));
    if cost + 128 >= tokens || text.len() > 16384 {
        return Ok(None);
    }
    let idx = ctx["compactions"].as_array().unwrap().len() + 1;
    let key = format!("native-{sid}-{tid}-{idx}");
    let mut block = json!({"compaction_id":key,"index":idx,"trigger":"pressure","created_at":now(c)?,
        "shadowed_ids":shadowed,"shadowed_tokens":tokens,"saved_tokens":tokens-cost});
    let mut content = block.clone();
    content["text"] = json!(text);
    content["checkpoint"] = json!(true);
    let inserted = c.execute(
        "INSERT INTO messages(session_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
       VALUES(?,?,'system','summary',?,0,0)",
        params![sid, tid, content],
    )?;
    if inserted != 1 {
        return Err(fail(409, "压缩记录未写入"));
    }
    let id = c.last_insert_rowid();
    block["summary_message_id"] = json!(id);
    ctx["compactions"].as_array_mut().unwrap().push(block);
    crate::compact::index::sync(c,sid,&ctx)?;
    ctx["compacted_ids"]
        .as_array_mut()
        .unwrap()
        .extend(shadowed.into_iter().map(V::from));
    if c.execute(
        "UPDATE sessions SET shared_context=?,last_prompt_tokens=0 WHERE id=?",
        params![ctx, sid],
    )? != 1
    {
        return Err(fail(409, "会话状态已变化"));
    }
    Ok(Some(crate::generation::message(c, id)?))
}
