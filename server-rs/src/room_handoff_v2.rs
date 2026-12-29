//! plan-co2d-1 对读者授权后才计入历史深度。只在已提交结果上建立索引，预览不产生写入。
use super::*;
use std::collections::{HashMap, HashSet};

pub(super) fn estimate(s: &str) -> usize {
    crate::messages::estimate("text", &V::String(s.to_owned()))
}
fn truncate_to(text: &str, tokens: usize, chars: usize) -> String {
    if chars == 0 || tokens <= 4 {
        return String::new();
    }
    let clip = text.chars().take(chars).collect::<String>();
    if estimate(&clip) <= tokens {
        return clip;
    }
    let (mut lo, mut hi) = (0, clip.len());
    while hi > lo + 1 {
        let mid = (hi + lo) / 2;
        let end = clip.floor_char_boundary(mid);
        if estimate(&clip[..end]) <= tokens { lo = mid } else { hi = mid }
    }
    let cut = &clip[..clip.floor_char_boundary(lo)];
    if let Some((head, _)) = cut.rsplit_once('\n')
        && head.len() > cut.len() * 8 / 10
    {
        return head.into();
    }
    cut.into()
}

pub(super) fn policy(options: &V, body: &V) -> Result {
    let custom = &body["overrides"];
    let bounds = crate::global::collaboration::bounds();
    let mut result = json!({"include_tools":options["collab_handoff_include_tools"].as_bool().unwrap_or(true),
        "chat":options["collab_allow_member_chat"].as_bool().unwrap_or(true),
        "summarize":options["collab_auto_summarize"].as_bool().unwrap_or(true),
        "timeout":options["collab_member_timeout_sec"].as_u64().unwrap_or(900),
        "system":options["collab_system_prompt"].as_str().unwrap_or_default()});
    for (name, default) in [("exchange_limit", 20), ("handoff_rounds", 20), ("handoff_max_chars", 32000)] {
        let key = format!("collab_{name}");
        let value = custom.get(name).or_else(|| options.get(&key)).cloned().unwrap_or(json!(default));
        if !value
            .as_i64()
            .is_some_and(|n| n >= bounds[&key][0].as_i64().unwrap() && n <= bounds[&key][1].as_i64().unwrap())
        {
            return Err(fail(422, format!("{name} 必须在 {} 至 {} 之间", bounds[&key][0], bounds[&key][1])));
        }
        result[name] = value;
    }
    Ok(result)
}
fn window(member: &V) -> usize {
    member["window"].as_u64().filter(|v| *v > 0).unwrap_or(65536) as usize
}
pub(super) fn prepare(
    c: &Connection,
    rid: i64,
    member: &V,
    policy: &V,
    input: &str,
    system: &str,
    extra: usize,
) -> Result<(Vec<V>, V)> {
    let max = window(member);
    let output = crate::global::limits().output;
    let reserve = if output > 0 { output as usize } else { (max / 8).min(8192) };
    let fixed = estimate(input) + estimate(system) + extra + max.div_ceil(32) + reserve + 32;
    let Some(mut remaining) = max.checked_sub(fixed) else {
        return Err(fail(
            413,
            format!(
                "{} 的必要输入与输出预留约 {fixed} 个 token，超过模型窗口 {max}。请缩短引用或更换模型",
                member["display_name"]
            ),
        ));
    };
    let original = remaining;
    let cap = policy["handoff_max_chars"].as_u64().unwrap_or(32000) as usize;
    let rounds = policy["handoff_rounds"].as_i64().unwrap_or(20);
    let me = member["member_id"].as_str().unwrap_or_default();
    let epoch = member["context_epoch"].as_str().unwrap_or_default();
    let continued=matches!(text(member,"agent"),"codex"|"antigravity")&&c.query_row(
        "SELECT EXISTS(SELECT 1 FROM collaboration_rooms r,json_each(r.contexts) t WHERE r.id=? AND t.key=? AND t.type='text' AND length(t.value)>0)",
        params![rid,me],|r|r.get::<_,bool>(0))?;
    let mut sources: HashMap<String, usize> = HashMap::new();
    let mut carried = 0usize;
    let mut unseen = HashSet::new();
    let mut candidates: HashMap<String, usize> = HashMap::new();
    let mut included = HashSet::new();
    let mut entries = Vec::new();
    let mut selected = Vec::new();
    let mut eligible = 0;
    let mut short = false;
    let mut scanned = 0;
    let mut before = i64::MAX;
    // 用户指定 0 轮不会清除本人的成功对话。独立回答与私聊只对同一上下文代次可见。
    while remaining > 16 && scanned < 50_000 {
        let page = rows(
            c,
            r#"SELECT round_id,member_id,author,chars,epoch,tools AS "tools#json" FROM collaboration_handoffs h
            WHERE room_id=?1 AND round_id<?2 AND ((member_id=?3 AND epoch=?4) OR
            (member_id!=?3 AND ?5 AND EXISTS(SELECT 1 FROM json_each(h.audience) WHERE key=?3 AND value=?4)))
            ORDER BY round_id DESC,member_id LIMIT 64"#,
            params![rid, before, me, epoch, eligible < rounds],
        )?;
        if page.is_empty() {
            break;
        }
        let last = page.last().unwrap()["round_id"].as_i64().unwrap();
        let next = if page.len() == 64 { last + 1 } else { 0 };
        // plan-co2d-1 第一批合格来源各保留一份空间，短回复的余额由后面来源继续使用。
        for h in &page {
            let src = text(h, "member_id");
            if num(h, "round_id") >= next && !sources.contains_key(src) && !(continued && src == me) {
                unseen.insert(src.to_owned());
            }
        }
        let mut prior = 0;
        for h in &page {
            let row = h["round_id"].as_i64().unwrap();
            if row < next {
                break;
            }
            scanned += 1;
            let src = h["member_id"].as_str().unwrap();
            let personal = src == me;
            unseen.remove(src);
            if !personal && row != prior {
                if eligible >= rounds {
                    continue;
                }
                eligible += 1;
                prior = row;
            }
            let n = h["chars"].as_u64().unwrap_or_default() as usize;
            let read = h["tools"]["receipts"][me].as_u64().unwrap_or_default().min(n as u64) as usize;
            let skip = if continued { if personal { n } else { read } } else { 0 };
            if skip >= n {
                carried += n;
                continue;
            }
            let fair = remaining / (1 + unseen.len());
            *candidates.entry(src.to_owned()).or_default() += n;
            let used = sources.entry(src.to_owned()).or_default();
            let allowed = if personal { remaining.saturating_mul(4) } else { cap.saturating_sub(*used) };
            if allowed == 0 || remaining <= 16 {
                short = true;
                continue;
            }
            let take = allowed.min(fair.saturating_mul(4)).min(n - skip);
            let (text,prompt):(String,String)=c.query_row("SELECT substr(h.body,?5+1,?1),r.prompt FROM collaboration_handoffs h JOIN collaboration_rounds r ON r.id=h.round_id WHERE h.room_id=?2 AND h.round_id=?3 AND h.member_id=?4",params![take as i64,rid,row,src,skip as i64],|r|Ok((r.get(0)?,r.get(1)?)))?;
            let header = if personal {
                prompt
            } else {
                format!("此前共同任务 #{row} · {}（仅作参考）", h["author"].as_str().unwrap_or(""))
            };
            let tools = if policy["include_tools"] == true && h["tools"]["count"].as_u64().unwrap_or(0) > 0 {
                format!("\n公开工具摘要：{}", json!({"count":h["tools"]["count"],"files":h["tools"]["files"]}))
            } else {
                String::new()
            };
            let head = estimate(&header) + estimate(&tools) + 12;
            let fitted = truncate_to(&text, fair.saturating_sub(head), allowed);
            if fitted.is_empty() {
                short = true;
                continue;
            }
            let length = fitted.chars().count();
            *used += length;
            if skip + length < n {
                short = true
            }
            remaining = remaining.saturating_sub(estimate(&fitted) + head);
            let value = if personal {
                vec![json!({"role":"user","content":header}), json!({"role":"assistant","content":fitted})]
            } else {
                included.insert(row);
                vec![json!({"role":"user","content":format!("{header}\n{fitted}{tools}")})]
            };
            selected.push(value);
            entries.push(json!({"round_id":row,"member_id":src,"author":h["author"],"original_chars":n,"sent_chars":length,"offset":skip,"read_chars":read,"personal":personal}));
        }
        if next == 0 || next >= before {
            break;
        }
        before = next;
    }
    let messages = selected.into_iter().rev().flatten().collect::<Vec<_>>();
    let stats = json!({"member_id":me,"window":max,"estimated":true,"history_tokens":original-remaining,"fixed_tokens":fixed,
        "available_tokens":remaining,"requested_rounds":rounds,"eligible_rounds":eligible,"included_rounds":included.len(),
        "handoff_max_chars":cap,"continued_chars":carried,"source_chars":sources,"candidate_chars":candidates,
        "limited":short||remaining<=16||scanned>=50000,"entries":entries,
        "reason":if remaining<=16{"接收模型窗口不足"}else if short{"来源上限或模型窗口不足"}else if scanned>=50000{"达到本次检索预算"}else{""}});
    Ok((messages, stats))
}
pub(super) fn acknowledge(active: &Active, me: &V, entries: &V) {
    let mut receipts = active.handoff_receipts.lock().unwrap();
    for e in list(entries).iter().filter(|e| e["personal"] == false) {
        let end = (num(e, "offset") + num(e, "sent_chars")) as usize;
        if end <= num(e, "read_chars") as usize {
            continue;
        }
        let key = (
            num(e, "round_id"),
            text(e, "member_id").to_owned(),
            text(me, "member_id").to_owned(),
            text(me, "context_epoch").to_owned(),
        );
        let pos = receipts.entry(key).or_default();
        *pos = (*pos).max(end);
    }
}
pub(super) fn commit_receipts(
    c: &Connection,
    rid: i64,
    receipts: HashMap<(i64, String, String, String), usize>,
) -> Result<()> {
    let mut stmt = c.prepare_cached(
        "UPDATE collaboration_handoffs SET tools=json_set(tools,?1,?2)
        WHERE room_id=?3 AND round_id=?4 AND member_id=?5 AND json_extract(audience,?6)=?7
        AND coalesce(json_extract(tools,?1),0)<?2 AND ?2<=chars",
    )?;
    for ((row, src, reader, epoch), end) in receipts {
        stmt.execute(params![
            format!("$.receipts.\"{reader}\""),
            end as i64,
            rid,
            row,
            src,
            format!("$.\"{reader}\""),
            epoch
        ])?;
    }
    Ok(())
}
pub(super) fn save(c: &Connection, rid: i64, row: i64, snap: &V, request: &V) -> Result<()> {
    let mut audience = json!({});
    let shared = snap["mode"] != "parallel" && list(&request["target_member_ids"]).len() > 1;
    if shared {
        for m in list(&request["roster"]) {
            audience[m["member_id"].as_str().unwrap()] = m["context_epoch"].clone();
        }
    }
    for job in list(&snap["jobs"]) {
        if job["state"] != "done" || job["kind"] == "planner" || job["kind"] == "exchange" {
            continue;
        }
        let text = job["text"].as_str().unwrap_or("");
        if text.is_empty() {
            continue;
        }
        let tools = json!({"count":list(&job["tools"]).len(),"files":list(&job["files"]).iter().filter_map(|f|f["path"].as_str()).take(16).collect::<Vec<_>>()});
        c.execute("INSERT INTO collaboration_handoffs VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(room_id,round_id,member_id) DO UPDATE SET body=excluded.body,chars=excluded.chars,tools=excluded.tools",
            params![rid,row,job["member_id"].as_str(),job["context_epoch"].as_str(),audience,job["display_name"].as_str(),text,text.chars().count() as i64,tools])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn continued_thread_receives_only_the_missing_prefix_and_preserves_other_sources() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(BASE).unwrap();
        c.execute_batch(r#"PRAGMA foreign_keys=OFF;
            INSERT INTO collaboration_rooms VALUES(7,1,'示例','[]','{"reader":"thread"}',0,0,0,'relay',NULL);
            INSERT INTO collaboration_rounds(id,room_id,prompt,jobs,started,running,mode) VALUES(9,7,'核对','[]',0,0,'discuss');"#).unwrap();
        let m = json!({"member_id":"reader","context_epoch":"new","agent":"codex","window":64000});
        let policy = json!({"handoff_rounds":2,"handoff_max_chars":250000,"include_tools":true});
        for (id, body) in [("a", "甲".repeat(120000)), ("b", "保留来源乙".to_owned())] {
            c.execute(
                "INSERT INTO collaboration_handoffs VALUES(7,9,?,'e',?,'来源',?,?,?)",
                params![
                    id,
                    json!({"reader":"new"}),
                    body,
                    body.chars().count() as i64,
                    json!({"count":1,"files":["目录"]})
                ],
            )
            .unwrap();
        }
        let (first, s) = prepare(&c, 7, &m, &policy, "检查", "", 0).unwrap();
        assert!(json!(first).to_string().contains("保留来源乙"));
        assert_eq!(s["entries"][0]["offset"], 0);
        let pos = s["entries"][0]["sent_chars"].as_u64().unwrap() as usize;
        assert!(pos > 0 && pos < 120000);
        let receipt = |source: &str, epoch: &str, n: usize| {
            HashMap::from([((9, source.to_owned(), "reader".to_owned(), epoch.to_owned()), n)])
        };
        commit_receipts(&c, 7, receipt("a", "old", 100)).unwrap();
        assert_eq!(prepare(&c, 7, &m, &policy, "检查", "", 0).unwrap().1["entries"][0]["offset"], 0);
        commit_receipts(&c, 7, receipt("a", "new", pos)).unwrap();
        commit_receipts(&c, 7, receipt("b", "new", 5)).unwrap();
        commit_receipts(&c, 7, receipt("a", "new", 1)).unwrap();
        let (msgs, res) = prepare(&c, 7, &m, &policy, "检查", "", 0).unwrap();
        assert_eq!(res["entries"][0]["offset"], pos);
        assert_eq!(msgs.len(), 1);
        assert!(!json!(msgs).to_string().contains("receipts"));
    }
    #[test]
    fn qualified_history_is_paged_and_scoped_by_epoch() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(BASE).unwrap();
        c.execute_batch("PRAGMA foreign_keys=OFF").unwrap();
        let receiver = json!({"member_id":"reader","context_epoch":"new","window":512000,"display_name":"审查"});
        let rules = json!({"handoff_rounds":180,"handoff_max_chars":250000});
        for row in 1..=220 {
            let shared = row % 10 != 0;
            let audience = if shared { json!({"reader":"new"}) } else { json!({}) };
            let body = if !shared {
                "绝密私聊".into()
            } else if row == 21 {
                "甲".repeat(33000) + "🧩尾证据"
            } else {
                format!("材料 {row}")
            };
            c.execute("INSERT INTO collaboration_rounds(id,room_id,prompt,jobs,started,running,mode) VALUES(?,7,'原任务','[]',0,0,'discuss')",[row]).unwrap();
            c.execute(
                "INSERT INTO collaboration_handoffs VALUES(7,?,'source','s',?,'前端',?,?,'{}')",
                params![row, audience, body, body.chars().count() as i64],
            )
            .unwrap();
            c.execute(
                "INSERT INTO collaboration_handoffs VALUES(7,?,'reader','old','{}','旧身份','不应复用',4,'{}')",
                [row],
            )
            .unwrap();
        }
        let (msgs, stats) = prepare(&c, 7, &receiver, &rules, "检查", "", 0).unwrap();
        assert_eq!(stats["eligible_rounds"], 180);
        assert_eq!(stats["included_rounds"], 180);
        let sent = json!(msgs).to_string();
        assert!(sent.contains("🧩尾证据") && !sent.contains("绝密私聊") && !sent.contains("不应复用"));
        let (items, _) = prepare(&c, 7, &receiver, &json!({"handoff_rounds":0}), "检查", "", 0).unwrap();
        assert!(items.is_empty());
        let (_, stats) =
            prepare(&c, 7, &receiver, &json!({"handoff_rounds":180,"handoff_max_chars":37}), "检查", "", 0).unwrap();
        assert_eq!(stats["source_chars"]["source"], 37);
        assert_eq!(stats["limited"], true);
        assert_eq!(prepare(&c, 7, &receiver, &rules, "检查", "", 520000).unwrap_err().0.as_u16(), 413);
    }
}
