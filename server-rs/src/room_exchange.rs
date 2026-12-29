//! plan-co2d-1 交流只接受完整的结构化动作。问答正文独立分页，普通快照仅携带计数。
use super::*;
pub(super) fn event(c: &Connection, rid: i64, row: i64, action: &V, kind: &str, text: &str) -> Result<i64> {
    let (from, to) =
        if kind == "requested" { (&action["from"], &action["to"]) } else { (&action["to"], &action["from"]) };
    let id = key()?;
    let seq: i64 =
        c.query_row("SELECT coalesce(max(seq),0)+1 FROM collaboration_events WHERE room_id=?", [rid], |r| r.get(0))?;
    let payload = json!({"text":text,"round_seq":action["round_seq"],"process":action["process"],"intent":action["intent"],"job_id":action["job_id"],"attempt":1,
        "sender_name":if kind=="requested"{&action["from_name"]}else{&action["to_name"]},
        "recipient_name":if kind=="requested"{&action["to_name"]}else{&action["from_name"]},"visibility":"participants"});
    c.execute(
        "INSERT INTO collaboration_events VALUES(?,?,?,?,?,?,?,?,?,?)",
        params![rid, seq, id, row, kind, from.as_str(), to.as_str(), action["id"].as_str(), payload, roles::stamp()],
    )?;
    Ok(seq)
}
pub(super) fn reserve(c: &Connection, rid: i64, row: i64, action: &V) -> Result<Option<i64>> {
    if c.query_row(
        "SELECT EXISTS(SELECT 1 FROM collaboration_events WHERE room_id=? AND round_id=? AND exchange_id=?)",
        params![rid, row, action["id"].as_str()],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(fail(409, "该交流请求已经派发"));
    }
    if c.execute("UPDATE collaboration_runs SET reserved=reserved+1,rev=rev+1 WHERE room_id=? AND round_id=? AND state='running' AND used+reserved<limit_total",[rid,row])?!=1{return Ok(None)}
    Ok(Some(event(c, rid, row, action, "requested", action["question"].as_str().unwrap_or(""))?))
}
pub(super) fn delivered(
    c: &Connection,
    rid: i64,
    row: i64,
    action: &V,
    success: bool,
    text: &str,
) -> Result<(i64, i64)> {
    // plan-co2d-1 迟到回执不得占用下一条问答刚取得的额度。
    let open=c.query_row("SELECT count(*)=1 AND min(kind)='requested' FROM collaboration_events WHERE room_id=? AND round_id=? AND exchange_id=?",
        params![rid,row,action["id"].as_str()],|r|r.get::<_,bool>(0))?;
    if !open {
        return Err(fail(409, "交流已结束或请求不存在"));
    }
    let used=c.query_row("UPDATE collaboration_runs SET reserved=reserved-1,used=used+1,rev=rev+1 WHERE room_id=? AND round_id=? AND reserved>0 AND state='running' RETURNING used",[rid,row],|r|r.get::<_,i64>(0)).optional()?.ok_or_else(||fail(409,"交流任务已停止"))?;
    let seq = event(c, rid, row, action, if success { "answered" } else { "failed" }, text)?;
    Ok((seq, used))
}
pub(super) fn events(c: &Connection, rid: i64, i: &Input) -> Result {
    let room = crate::rooms::room(c, rid)?;
    if let Some(g) = i.query.get("generation")
        && room["generation"] != g.as_str()
    {
        return Err(fail(409, "协作会话已变化，请刷新"));
    }
    let after = i.int("after_seq")?.unwrap_or(0);
    let before = i.int("before_seq")?.unwrap_or(i64::MAX);
    let round = i.int("round_id")?;
    let member = i.query.get("member_id");
    let limit = i.inclusive("limit", 1, 100)?.unwrap_or(50) as usize;
    let reverse = i.query.contains_key("before_seq");
    let direction = if reverse { "DESC" } else { "ASC" };
    let single = i.query.get("event_id");
    let offset = i.int("offset")?.unwrap_or(0).max(0);
    let sql = format!(
        r#"SELECT room_id,seq,event_id,round_id,kind,sender AS from_member_id,recipient AS to_member_id,exchange_id,created,
        json_extract(payload,'$.sender_name') AS sender_name,json_extract(payload,'$.recipient_name') AS recipient_name,
        json_extract(payload,'$.round_seq') AS round_seq, coalesce(json_extract(payload,'$.process'),'null') AS "process#json",
        json_extract(payload,'$.job_id') AS job_id,length(json_extract(payload,'$.text')) AS chars,
        substr(json_extract(payload,'$.text'),?7+1,?8) AS text
        FROM collaboration_events WHERE room_id=?1 AND seq>?2 AND seq<?3 AND (?4 IS NULL OR round_id=?4)
        AND (?5 IS NULL OR sender=?5 OR recipient=?5) AND (?6 IS NULL OR event_id=?6) ORDER BY seq {direction} LIMIT ?9"#
    );
    let size = if single.is_some() { 65536 } else { 8192 };
    let mut items = rows(c, &sql, params![rid, after, before, round, member, single, offset, size, limit as i64 + 1])?;
    let mut bytes = 0;
    let count = items
        .iter()
        .take(limit)
        .take_while(|e| {
            bytes += e["text"].as_str().unwrap_or("").len()+e["process"].to_string().len();
            bytes <= 512 * 1024
        })
        .count();
    let more = items.len() > count;
    items.truncate(count);
    let next = items.last().and_then(|v| v["seq"].as_i64()).unwrap_or(after);
    if reverse {
        items.reverse()
    }
    Ok(
        json!({"room_id":rid,"project_id":room["project"],"generation":room["generation"],"items":items,"more":more,"next_cursor":next}),
    )
}
pub(super) fn enabled(req: &V) -> bool {
    req["policy"]["chat"] == true && list(&req["roster"]).len() > 1 && req["effective"] != "parallel"
}
pub(super) fn instructions(req: &V, member: &V) -> String {
    if !enabled(req) {
        return String::new();
    }
    let roster = list(&req["roster"])
        .iter()
        .filter(|m| m["member_id"] != member["member_id"])
        .map(|m| json!({"id":m["member_id"],"name":m["display_name"],"role":m["role_name"]}))
        .collect::<Vec<_>>();
    format!(
        r#"
本轮你可以主动向以下成员提问或请求复核：{}。先给出你自己的回答。没有必要提问时直接输出正文。
确需交流时，整个回复必须是单个 JSON 对象，不加代码围栏，格式为
{{"action":"ask_member","answer":"给用户的公开回答","requests":[{{"to_member_id":"成员 id","intent":"verify","question":"具体问题和必要背景"}}]}}。
答复收到的问题时也可按此格式追问。不要重复已经解决的问题，不得传递密钥、内部思考或未获授权的资料。"#,
        json!(roster)
    )
}
pub(super) fn parse(req: &V, job: &V, text: &str) -> (String, Vec<V>) {
    let unchanged = || (text.to_owned(), vec![]);
    if !enabled(req) || !matches!(job["kind"].as_str(), Some("opinion" | "exchange" | "step")) {
        return unchanged();
    }
    let Ok(raw) = serde_json::from_str::<V>(text.trim()) else { return unchanged() };
    if raw["action"] != "ask_member" || !raw["answer"].is_string() {
        return unchanged();
    }
    let requests = if raw["requests"].is_array() { list(&raw["requests"]) } else { std::slice::from_ref(&raw) };
    if requests.is_empty() || requests.len() > 32 {
        return unchanged();
    }
    let mut actions = Vec::new();
    for a in requests {
        let Some(m) = list(&req["roster"])
            .iter()
            .find(|m| m["member_id"] == a["to_member_id"] && m["member_id"] != job["member_id"])
        else {
            return unchanged();
        };
        let Ok(question) = members::field(&a["question"], 4000, true) else { return unchanged() };
        let Ok(id) = key() else { return unchanged() };
        actions.push(json!({"id":id,"from":job["member_id"],"to":m["member_id"],"from_name":job["display_name"],"to_name":m["display_name"],
            "job_id":job["job_id"],"question":question,"intent":match a["intent"].as_str(){Some("verify")=>"verify",Some("feedback")=>"feedback",_=>"ask"}}));
    }
    (raw["answer"].as_str().unwrap_or("").to_owned(), actions)
}
pub(super) fn history(c: &Connection, rid: i64, row: i64, member: &V, summary: bool, chars: usize) -> Result<String> {
    let mut messages = Vec::new();
    let mut remaining = chars;
    let mut stmt=c.prepare("SELECT json_extract(payload,'$.sender_name'),json_extract(payload,'$.recipient_name'),json_extract(payload,'$.text') FROM collaboration_events WHERE room_id=?1 AND round_id=?2 AND (?3 OR sender=?4 OR recipient=?4) ORDER BY seq DESC")?;
    let mut rs = stmt.query(params![rid, row, summary, member.as_str()])?;
    while remaining > 0 {
        let Some(r) = rs.next()? else { break };
        let s = format!("{} → {}：{}", r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?);
        let part = s.chars().take(remaining).collect::<String>();
        remaining -= part.chars().count();
        messages.push(part);
    }
    messages.reverse();
    Ok(messages.join("\n"))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn last_permit_reply_and_replay() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(BASE).unwrap();
        c.execute_batch(
            "PRAGMA foreign_keys=OFF;INSERT INTO collaboration_runs VALUES(4,2,'r','h','running','{}','{}',74,0,75,1);",
        )
        .unwrap();
        let a = json!({"from":"a","to":"b","question":"验证一下","id":"one"});
        assert_eq!(reserve(&c, 2, 4, &a).unwrap(), Some(1));
        assert!(reserve(&c, 2, 4, &a).is_err());
        for n in ["two", "three"] {
            let mut b = a.clone();
            b["id"] = json!(n);
            assert_eq!(reserve(&c, 2, 4, &b).unwrap(), None);
        }
        assert_eq!(delivered(&c, 2, 4, &a, true, "确认").unwrap(), (2, 75));
        assert!(delivered(&c, 2, 4, &a, true, "迟到").is_err());
        c.execute("UPDATE collaboration_runs SET limit_total=76", []).unwrap();
        let mut b = a.clone();
        b["id"] = json!("next");
        assert_eq!(reserve(&c, 2, 4, &b).unwrap(), Some(3));
        assert!(delivered(&c, 2, 4, &a, false, "迟到的失败").is_err());
        assert_eq!(delivered(&c, 2, 4, &b, true, "完成").unwrap(), (4, 76));
    }
    #[test]
    fn round_sequence_and_exchange_tools_survive_delivery(){
        let c=Connection::open_in_memory().unwrap();
        c.execute_batch(BASE).unwrap();
        c.execute_batch("PRAGMA foreign_keys=OFF;INSERT INTO collaboration_runs VALUES(4,2,'r','h','running','{}','{}',0,0,5,1);").unwrap();
        let mut a=json!({"id":"q1","from":"a","to":"b","round_seq":11,"question":"能复现吗？"});
        reserve(&c,2,4,&a).unwrap();
        a["round_seq"]=json!(16);
        a["process"]=crate::room_live::timeline::exchange_process(&json!({"job_id":"q1","started_seq":12,"completed_seq":15,
            "tools":[{"key":"cmd","name":"shell","state":"done","ok":true,"output":"复现"}]}));
        delivered(&c,2,4,&a,true,"可以复现").unwrap();
        let entries=rows(&c,r#"SELECT json_extract(payload,'$.round_seq') AS round_seq,
          coalesce(json_extract(payload,'$.process'),'null') AS "process#json" FROM collaboration_events ORDER BY seq"#,[]).unwrap();
        assert_eq!(entries[0]["round_seq"],11);
        assert_eq!(entries[1]["round_seq"],16);
        assert_eq!(entries[1]["process"]["tools"][0]["output"],"复现");
    }
    #[test]
    fn only_explicit_structured_questions() {
        let mut req =
            json!({"effective":"discuss","roster":[{"member_id":"a"},{"member_id":"b"}],"policy":{"chat":true}});
        let job = json!({"member_id":"a","kind":"opinion"});
        let data = json!({"action":"ask_member","answer":"意见","to_member_id":"b","question":"复核？"}).to_string();
        for text in ["@b 请复核", "{}", &format!("示例 {data}"), &format!("~~~{data}~~~")] {
            assert!(parse(&req, &job, text).1.is_empty());
        }
        assert_eq!(parse(&req, &job, &data).1.len(), 1);
        req["effective"] = json!("parallel");
        assert!(parse(&req, &job, &data).1.is_empty());
    }
}
