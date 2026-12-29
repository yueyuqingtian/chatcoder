//! plan-20261216-rust：稳定 ID 游标、正文预算、工具调用补全和大纲懒读。
use crate::{
    input::{Input, invalid},
    store::*,
};
use std::collections::HashSet;
pub(crate) const FIELDS: &str = r#"id,session_id,turn_id,thread_id,sender_type,sender_id,msg_type,content AS "content#json",token_usage,created_at"#;
const SELECT: &str = "FROM messages WHERE session_id=?1 AND thread_id IS ?2 AND deleted IS 0";
const BUDGET: usize = 1 << 20;
fn revision(c: &Connection, sid: i64) -> Result<i64> {
    c.query_row(
        "SELECT message_revision FROM sessions WHERE id=?",
        [sid],
        |r| r.get(0),
    )
    .optional()?
    .ok_or_else(|| fail(404, "会话不存在"))
}
#[path = "message_batch.rs"]
mod batch;
pub(crate) use batch::full;

#[path = "subsession_history.rs"]
pub(crate) mod subsession_history;

fn uploads_root() -> Option<std::path::PathBuf> {
    std::env::var_os("UPLOADS_DIR")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::current_dir().ok().map(|p| p.join("uploads")))
}
fn enrich(content: &mut V, root: &std::path::Path) {
    if let Some(items) = content.get_mut("attachments").and_then(V::as_array_mut) {
        for file in items {
            if file["abs_path"].as_str().is_none_or(str::is_empty)
                && let Some(path) = file["path"].as_str().filter(|s| !s.is_empty())
            {
                file["abs_path"] =
                    json!(root.join(path.replace('/', std::path::MAIN_SEPARATOR_STR)));
            }
        }
    }
}
pub(crate) fn with_uploads(list: &mut [V]) {
    if let Some(root) = uploads_root() {
        for msg in list {
            if let Some(content) = msg.get_mut("content") {
                enrich(content, &root);
            }
        }
    }
}
struct Scope<'a> {
    c: &'a Connection,
    sid: i64,
    thread: Option<i64>,
}
impl Scope<'_> {
    fn all(&self) -> Result {
        let mut list = rows(
            self.c,
            &format!("SELECT {FIELDS} {SELECT} ORDER BY id"),
            params![self.sid, self.thread],
        )?;
        with_uploads(&mut list);
        Ok(V::Array(list))
    }
    fn take(&self, bound: Option<i64>, kind: &str, limit: usize, max: usize) -> Result<Vec<V>> {
        let (filter, order) = match kind {
            "left" => ("AND id<?3", "DESC"),
            "right" => ("AND id>=?3", "ASC"),
            "after" => ("AND id>?3", "ASC"),
            _ => ("AND ?3 IS NULL", "DESC"),
        };
        let mut q = self.c.prepare_cached(&format!(
            "SELECT id,octet_length(content) {SELECT} {filter} ORDER BY id {order} LIMIT ?4"
        ))?;
        let mut it = q.query(params![self.sid, self.thread, bound, limit as i64])?;
        // db.run 的同一读事务中，按 id 单调取到预算边界。在相同 SELECT 作用域下，
        // 首尾之间的所有可见 id 恰好是本页，即使中间有软删、旁路和跨会话空洞。
        let mut span: Option<(i64, i64)> = None;
        let mut cost = 0;
        while let Some(r) = it.next()? {
            cost += r.get::<_, i64>(1)? as usize + 384;
            if cost > max && span.is_some() {
                break;
            }
            let id = r.get::<_, i64>(0)?;
            span = Some((span.map_or(id, |(first, _)| first), id));
        }
        let Some((first, last)) = span else {
            return Ok(vec![]);
        };
        rows(
            self.c,
            &format!("SELECT {FIELDS} {SELECT} AND id BETWEEN ?3 AND ?4 ORDER BY id"),
            params![self.sid, self.thread, first.min(last), first.max(last)],
        )
    }
    fn edges(&self, lower: Option<i64>, upper: Option<i64>) -> Result<(bool, bool)> {
        let before = lower.filter(|n| *n != 0);
        let after = upper.filter(|n| *n != 0);
        if before.is_none() && after.is_none() {
            return Ok((false, false));
        }
        let mut stmt = self.c.prepare_cached(&format!(
            "SELECT EXISTS(SELECT 1 {SELECT} AND id<?3), EXISTS(SELECT 1 {SELECT} AND id>?4)"
        ))?;
        Ok(
            stmt.query_row(params![self.sid, self.thread, before, after], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?,
        )
    }
    fn context(&self, items: &[V], turns: &[i64]) -> Result<Vec<V>> {
        let key = |row: &V| {
            row["content"]["call_key"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        };
        let calls: HashSet<_> = items
            .iter()
            .filter(|r| r["msg_type"] == "tool_call")
            .map(|r| (r["turn_id"].as_i64(),key(r)))
            .collect();
        let mut missing = vec![];
        let mut ids = vec![];
        let mut unbound = vec![];
        for item in items.iter().filter(|r| r["msg_type"] == "tool_result") {
            let k = key(item);
            let turn = item["turn_id"].as_i64();
            if k.is_empty() || calls.contains(&(turn, k.clone())) { continue; }
            if let Some(n) = turn {
                ids.push(n);
                missing.push(k);
            } else if self.thread.is_some() {
                unbound.push(k);
            }
        }
        let mut context = vec![];
        if !missing.is_empty() && !ids.is_empty() {
            // 单轮、单个缺失调用可直接按等值索引定位。多轮仍保留原先的集合语义和顺序。
            let single = ids
                .first()
                .copied()
                .filter(|id| ids.iter().all(|n| n == id));
            context = match (single, missing.as_slice()) {
                (Some(turn), [call]) => rows(
                    self.c,
                    &format!(
                        "SELECT {FIELDS} {SELECT} AND msg_type='tool_call' AND turn_id=?3 AND json_extract(content,'$.call_key')=?4 ORDER BY id LIMIT 200"
                    ),
                    params![self.sid, self.thread, turn, call],
                )?,
                _ => rows(
                    self.c,
                    &format!(
                        "SELECT {FIELDS} {SELECT} AND msg_type='tool_call' AND turn_id IN (SELECT value FROM json_each(?3)) AND json_extract(content,'$.call_key') IN (SELECT value FROM json_each(?4)) ORDER BY id LIMIT 200"
                    ),
                    params![self.sid, self.thread, json!(ids), json!(missing)],
                )?,
            };
        }
        // plan-tr23-1 工作流线程可能没有轮次，跨页时仍按本会话、同线程、同调用键补回请求。
        if !unbound.is_empty() {
            context.extend(rows(
                self.c,
                &format!("SELECT {FIELDS} {SELECT} AND turn_id IS NULL AND msg_type='tool_call'
                    AND json_extract(content,'$.call_key') IN (SELECT value FROM json_each(?3)) ORDER BY id LIMIT 200"),
                params![self.sid,self.thread,json!(unbound)],
            )?);
        }
        if !turns.is_empty() {
            let known: HashSet<_> = items
                .iter()
                .chain(context.iter())
                .filter_map(|r| r["id"].as_i64())
                .collect();
            // 每个边界只需首条可见消息；有序索引命中即止，不按整段历史分组。
            // 角色条件必须在首行确定后再过滤，不能把后续任意系统事件当作轮首。
            let firsts = rows(
                self.c,
                &format!(
                    "SELECT {FIELDS} {SELECT} AND id IN (
                        SELECT (SELECT id {SELECT} AND turn_id=edge.value ORDER BY id LIMIT 1)
                        FROM json_each(?3) AS edge
                        WHERE EXISTS (SELECT 1 {SELECT} AND sender_type='system')
                    ) AND sender_type='system' ORDER BY id"
                ),
                params![self.sid, self.thread, json!(turns)],
            )?;
            context.extend(
                firsts
                    .into_iter()
                    .filter(|row| !known.contains(&row["id"].as_i64().unwrap_or(0))),
            );
        }
        Ok(context)
    }
    fn page(&self, i: &Input) -> Result {
        let before = i.bounds("before_id", 1, i64::MAX)?;
        let after = i.bounds("after_id", 0, i64::MAX)?;
        let mut around = i.bounds("around_id", 1, i64::MAX)?;
        let limit = i.limit(100, 200)? as usize;
        let count = [before, after, around].into_iter().flatten().count();
        if let Some(t) = i.bounds("turn_id", 1, i64::MAX)? {
            if count > 0 {
                return Err(fail(400, "turn_id 不能与消息游标同时提供"));
            }
            around = self
                .c
                .query_row(
                    &format!("SELECT id {SELECT} AND turn_id=?3 ORDER BY id LIMIT 1"),
                    params![self.sid, self.thread, t],
                    |r| r.get(0),
                )
                .optional()?;
            if around.is_none() {
                return Err(fail(404, "轮次消息不存在"));
            }
        }
        if count > 1 {
            return Err(fail(400, "before_id、after_id、around_id 只能提供一个"));
        }
        let rev = revision(self.c, self.sid)?;
        let mut items = if around.is_some() {
            let mut l = self.take(around, "left", limit / 2, BUDGET / 2)?;
            l.append(&mut self.take(around, "right", limit - l.len(), BUDGET / 2)?);
            l
        } else if after.is_some() {
            self.take(after, "after", limit, BUDGET)?
        } else {
            self.take(
                before,
                if before.is_some() { "left" } else { "latest" },
                limit,
                BUDGET,
            )?
        };
        let lower = items.first().and_then(|r| r["id"].as_i64()).or(before);
        let upper = items.last().and_then(|r| r["id"].as_i64()).or(after);
        let mut seen = HashSet::new();
        let turns: Vec<_> = items
            .iter()
            .filter_map(|r| r["turn_id"].as_i64())
            .filter(|n| seen.insert(*n))
            .collect();
        let mut context = self.context(&items, &turns)?;
        with_uploads(&mut items);
        with_uploads(&mut context);
        let (has_before, has_after) = self.edges(lower, upper)?;
        let mut out = json!({"before_id":lower,"after_id":upper,"has_before":has_before,"has_after":has_after,"revision":rev,"boundary_turn_ids":turns});
        out["items"] = V::Array(items);
        out["context"] = V::Array(context);
        Ok(out)
    }
    fn search(&self, i: &Input) -> Result {
        let q = i
            .query
            .get("q")
            .ok_or_else(|| invalid("query", "q", "missing", V::Null))?;
        if q.is_empty() {
            return Err(invalid("query", "q", "string_too_short", json!(q)));
        }
        if q.chars().count() > 200 {
            return Err(invalid("query", "q", "string_too_long", json!(q)));
        }
        let before = i.bounds("before_id", 1, i64::MAX)?;
        let limit = i.limit(100, 200)? as usize;
        // 历史搜索游标直接约束有序索引，避免 (? IS NULL OR ...) 扫过更晚消息。
        let cursor = if before.is_some() {
            "id<?3"
        } else {
            "?3 IS NULL"
        };
        let expr = "coalesce(json_extract(content,'$.text'),json_extract(content,'$.output'),'')";
        let like = format!(
            "%{}%",
            q.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        );
        let mut r = rows(
            self.c,
            &format!(
                "SELECT id,turn_id,{expr} AS text {SELECT} AND {cursor} AND {expr} LIKE ?4 ESCAPE '\\' ORDER BY id DESC LIMIT ?5"
            ),
            params![self.sid, self.thread, before, like, limit as i64 + 1],
        )?;
        let more = r.len() > limit;
        r.truncate(limit);
        let needle = q.to_lowercase();
        for item in &mut r {
            let text = item["text"].take();
            let s = text.as_str().unwrap_or_default();
            let source = s.to_lowercase();
            let from = source
                .find(&needle)
                .map(|n| source[..n].chars().count().saturating_sub(50))
                .unwrap_or(0);
            item.as_object_mut().unwrap().remove("text");
            item["snippet"] = V::String(s.chars().skip(from).take(240).collect());
        }
        let mut out = json!({"items":null,"has_more":more,"before_id":r.last().map(|r|&r["id"])});
        out["items"] = V::Array(r);
        Ok(out)
    }
    fn outline(&self) -> Result {
        let rev = revision(self.c, self.sid)?;
        let items = rows_project(
            self.c,
            &format!(
                r#"SELECT id AS message_id,turn_id,content AS "content#json",created_at {SELECT} AND sender_type='user' ORDER BY id"#
            ),
            params![self.sid, self.thread],
            outline_item,
        )?;

        let mut out = json!({"items":null,"revision":rev});
        out["items"] = V::Array(items);
        Ok(out)
    }
}

fn outline_item(mut item: V) -> Option<V> {
    let data = item
        .as_object_mut()
        .unwrap()
        .remove("content")
        .unwrap_or_default();
    if ["subagent_wakeup", "workflow_wakeup", "goal_continuation"]
        .iter()
        .any(|k| data[*k] == true)
    {
        return None;
    }
    let refs:Vec<_>=array(&data["refs"]).filter_map(|r|{
 let value=r["value"].as_str()?;
 let mut out=json!({"kind":r["kind"].as_str()?,"value":value,"label":r["label"].as_str().filter(|s|!s.is_empty()).unwrap_or(value)});
 if let Some(s)=r["project_label"].as_str().filter(|s|!s.is_empty()){out["project_label"]=json!(s)}Some(out)
 }).collect();
    let files:Vec<_>=array(&data["attachments"]).filter_map(|a|{
 let mut out=json!({"size":a["size"].as_i64().or_else(||a["size"].as_str()?.parse().ok()).unwrap_or(0)});
 for key in ["filename","url","file_id","mime_type","type"]{out[key]=json!(string(a,key))}
 (out["filename"]!=""||out["url"]!="").then_some(out)
 }).collect();
    let text = string(&data, "text");
    let filtered;
    let clean = if refs.is_empty() {
        text
    } else {
        filtered = text
            .split('\n')
            .filter(|s| {
                ![
                    "引用文件：",
                    "引用文件夹：",
                    "引用会话：",
                    "使用技能：",
                    "使用连接器：",
                    "使用插件：",
                    "使用微应用：",
                ]
                .iter()
                .any(|prefix| s.trim().starts_with(prefix))
            })
            .collect::<Vec<_>>()
            .join("\n");
        filtered.as_str()
    };
    let mut t = clean.trim().chars();
    let mut preview = t.by_ref().take(200).collect::<String>();
    if t.next().is_some() {
        preview.push('…')
    }
    item["refs"] = V::Array(refs);
    item["attachments"] = V::Array(files);
    item["text"] = V::String(preview);
    Some(item)
}

fn array(v: &V) -> impl Iterator<Item = &V> {
    v.as_array().into_iter().flatten()
}
fn string<'a>(v: &'a V, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
#[path = "message_estimate.rs"]
mod message_estimate;
// plan-ctx26-1 大窗口逐步校验时避免复制整段工具输出。
pub(crate) fn estimate_text(text: &str) -> usize {
    4 + message_estimate::tokens(text)
}
pub(crate) fn estimate(kind: &str, content: &V) -> usize {
    message_estimate::estimate(kind, content)
}
pub(crate) fn usage(c: &Connection, sid: i64) -> Result {
    let window=crate::agent_compact::budget::resolve_session_window(c,sid,None)?;
    let (known,fixed,last_src):(i64,i64,String)=c.query_row(
        "SELECT s.last_prompt_tokens,
           coalesce(json_extract(CASE WHEN json_valid(s.shared_context) THEN s.shared_context ELSE '{}' END,'$.fixed_overhead_tokens'),0),
           coalesce(json_extract(CASE WHEN json_valid(s.shared_context) THEN s.shared_context ELSE '{}' END,'$.last_usage_source'),'')
         FROM sessions s WHERE s.id=?",
        [sid],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?.ok_or_else(||fail(404,"会话不存在"))?;
    let scope = "FROM messages m WHERE m.session_id=? AND m.thread_id IS NULL AND m.deleted IS 0 AND (m.msg_type IN ('text','tool_call','tool_result') OR
        (m.msg_type='summary' AND CASE WHEN json_valid(m.content) THEN json_extract(m.content,'$.checkpoint')=1
          AND coalesce(json_extract(m.content,'$.restored'),0)=0
          AND coalesce(json_extract(m.content,'$.merged'),0)=0 END
          AND NOT EXISTS (SELECT 1 FROM sessions s,json_each(CASE WHEN json_valid(s.shared_context) THEN s.shared_context ELSE '{}' END,'$.compactions') b
          WHERE s.id=m.session_id AND b.type='object' AND b.value->>'$.summary_message_id'=m.id
            AND (b.value->>'$.merged'=1 OR b.value->>'$.restored'=1))))
        AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.id=m.turn_id AND t.status='rolled_back')
        AND NOT EXISTS(SELECT 1 FROM sessions s,json_each(CASE WHEN json_valid(s.shared_context) THEN s.shared_context ELSE '{}' END,'$.compacted_ids') j
          WHERE s.id=m.session_id AND j.type='integer' AND j.value=m.id)";
    let (count, total, source) = if known > 0 && (known as usize)<=window {
        (
            c.query_row(&format!("SELECT count(*) {scope}"), [sid], |r| {
                r.get::<_, i64>(0)
            })?,
            known,
            if last_src == "est_after_compact" { "est_after_compact" } else { "api_last" },
        )
    } else {
        let mut stmt = c.prepare_cached(&format!("SELECT msg_type,content {scope}"))?;
        let mut it = stmt.query([sid])?;
        let (mut count, mut sum) = (0, 0);
        while let Some(r) = it.next()? {
            sum += estimate(
                &r.get::<_, String>(0)?,
                &serde_json::from_str(&r.get::<_, String>(1)?).unwrap_or_default(),
            );
            count += 1;
        }
        (count, (sum as i64).saturating_add(fixed.max(0)), "est")
    };
    // plan-ui9fix23：补齐平均缓存命中率（按本会话真实 usage_records 聚合），与老版上下文容量浮窗一致。
    let (prompt_sum, cached_sum): (i64, i64) = c
        .query_row(
            "SELECT coalesce(SUM(max(prompt_tokens,0)),0), coalesce(SUM(max(cached_tokens,0)),0)
             FROM usage_records WHERE session_id=?1",
            [sid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or((0, 0));
    let avg_cache_hit_rate = if prompt_sum > 0 {
        json!(((cached_sum as f64 / prompt_sum as f64) * 100.0).round().clamp(0.0, 100.0) as i64)
    } else {
        V::Null
    };
    Ok(
        json!({"total":total,"context_window":window,"message_count":count,"input":total,"cached_input":cached_sum,"output":0,"reasoning_output":0,"avg_cache_hit_rate":avg_cache_hit_rate,"agent_name":"main","source":source}),
    )
}
fn message_scope<'a>(c: &'a Connection, i: &Input) -> Result<Scope<'a>> {
    Ok(Scope { c, sid: i.id("session_id")?, thread: i.int("thread_id")? })
}

pub(crate) fn history_outline(c: &Connection, i: &Input) -> Result {
    message_scope(c, i)?.outline()
}

pub(crate) fn history_usage(c: &Connection, i: &Input) -> Result {
    // The legacy path validates thread_id even though usage is session-wide.
    usage(c, message_scope(c, i)?.sid)
}

pub fn handle(c: &Connection, i: &Input) -> Result {
    let sc = message_scope(c, i)?;
    match i.route.rsplit('/').next().unwrap_or_default() {
        "page" => sc.page(i),
        "messages" => sc.all(),
        "search" => sc.search(i),
        _ => Err(fail(404, "未找到接口")),
    }
}

#[cfg(test)]
#[path = "message_card_tests.rs"]
mod card_tests;
