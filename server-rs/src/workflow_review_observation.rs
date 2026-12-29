//! Readback-only evidence from the final answer of one completed native review attempt.
//! This module cannot advance a workflow, send a request, open a gate, or modify SQL.
use crate::store::*;
use std::collections::HashMap;

fn clipped(value: &V, size: usize) -> Option<String> {
    if value.is_null() { return Some(String::new()); }
    value.as_str().map(|s| s.chars().take(size).collect())
}
fn normalize(obj: &V) -> Option<V> {
    let decision=obj["decision"].as_str()?;
    if !matches!(decision, "pass"|"rework"|"escalate") { return None; }
    if let Some(items)=obj.get("criteria") {
        for item in items.as_array()? {
            if !matches!(item["result"].as_str(),Some("met"|"unmet"|"unverified"))
                || (decision=="pass" && item["result"]=="unmet") { return None; }
        }
    }
    let mut issues=Vec::new();
    if let Some(items)=obj.get("issues") {
        // Do not silently discard reported issues or present an incomplete review as a pass.
        let list=items.as_array()?;
        if list.len()>20 { return None; }
        for item in list {
            let severity=item["severity"].as_str()?;
            if !matches!(severity,"blocker"|"major"|"minor") || (decision=="pass" && severity=="blocker") { return None; }
            let problem=clipped(&item["problem"],300)?;
            if problem.trim().is_empty() {return None;}
            let line=match &item["line"] {
                V::Null=>None, v=>Some(v.as_i64().filter(|n| (1..=i64::from(i32::MAX)).contains(n))?),
            };
            issues.push(json!({"severity":severity,"file":clipped(&item["file"],256)?,"line":line,
                "problem":problem,"fix_hint":clipped(&item["fix_hint"],300)?}));
        }
    }
    Some(json!({"disposition":"observation_only","decision":decision,"summary":clipped(&obj["summary"],400)?,"issues":issues}))
}
fn unparsed() -> V {
    json!({"disposition":"observation_only","decision":"unparsed","summary":"","issues":[]})
}
fn observation(text:&str) -> V {
    let s=text.trim();
    // Accept one complete JSON object, or an explicitly delimited final JSON block.
    // Never infer decisions from prose, quoted examples mid-answer, or an issue's contents.
    if let Ok(v)=serde_json::from_str::<V>(s) { return normalize(&v).unwrap_or_else(unparsed); }
    let candidate = { s.strip_suffix("```").and_then(|before|{
            if !before.ends_with('\n') { return None; }
            let pos=before.rfind("```json")?;
            if pos!=0 && !before[..pos].ends_with('\n') { return None; }
            before[pos+7..].strip_prefix('\r').unwrap_or(&before[pos+7..]).strip_prefix('\n')
        }) };
    candidate.and_then(|v|serde_json::from_str::<V>(v).ok()).as_ref().and_then(normalize).unwrap_or_else(unparsed)
}
pub(crate) fn record(owner:[i64;8], answer:&str)->V {
    json!({"owner":owner,"observation":observation(answer)})
}

// Each key originates in a row already selected for this response. Match again in a
// single indexed batch, including latest attempt, last message, actor, turn and owners.
pub(crate) type Target = [i64;4]; // program, node, agent, attempt number
pub(crate) fn load(c:&Connection,sid:i64,targets:&[Target])->Result<HashMap<Target,V>> {
    let mut map=HashMap::new();
    if targets.is_empty() { return Ok(map); }
    let sql=r#"SELECT p.id,f.id,n.id,a.id,x.id,x.attempt_no,m.seq,
        CASE WHEN json_valid(m.payload_json) THEN
            CASE WHEN json_type(m.payload_json,'$.native_review_v1')='object' THEN
                json_extract(m.payload_json,'$.native_review_v1') END END
        FROM json_each(?1) target
        JOIN workflow_nodes n ON n.id=json_extract(target.value,'$[1]') AND n.status='done'
            AND n.kind='review' AND n.rework_to IS NULL AND n.attempt_no=json_extract(target.value,'$[3]')
        JOIN workflow_runs f ON f.id=n.run_id AND f.kind='flow' AND f.session_id=?2
        JOIN workflow_runs p ON p.id=f.parent_run_id AND p.id=json_extract(target.value,'$[0]')
            AND p.kind='program' AND p.parent_run_id IS NULL AND p.session_id=?2
        JOIN agents a ON a.id=n.agent_id AND a.id=json_extract(target.value,'$[2]') AND a.workflow_node_id=n.id
            AND a.kind='sub' AND a.subagent_mode='readonly' AND a.status='done' AND a.session_id=?2
            AND (a.turn_id IS NULL OR EXISTS(SELECT 1 FROM turns t WHERE t.id=a.turn_id AND t.session_id=?2))
        JOIN workflow_attempts x ON x.id=(SELECT max(y.id) FROM workflow_attempts y WHERE y.node_id=n.id)
            AND x.agent_id=a.id AND x.attempt_no=n.attempt_no AND x.status='done'
            AND NOT EXISTS(SELECT 1 FROM workflow_attempts y WHERE y.node_id=n.id AND y.attempt_no=x.attempt_no AND y.id<>x.id)
        JOIN workflow_messages m ON m.attempt_id=x.id AND m.kind='answer'
            AND m.seq=(SELECT max(z.seq) FROM workflow_messages z WHERE z.attempt_id=x.id)
            AND NOT EXISTS(SELECT 1 FROM workflow_messages z WHERE z.attempt_id=x.id AND z.seq=m.seq AND z.id<>m.id)"#;
    let mut stmt=c.prepare_cached(sql)?;
    let mut rows=stmt.query(params![json!(targets),sid])?;
    while let Some(row)=rows.next()? {
        let Some(raw)=row.get::<_,Option<String>>(7)? else {continue};
        if raw.len()>96*1024 { continue; }
        let Ok(value)=serde_json::from_str::<V>(&raw) else {continue};
        let owner:[i64;8]=[sid,row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?,row.get(5)?,row.get(6)?];
        if value["owner"]!=json!(owner) {continue;}
        let mark=&value["observation"];
        if mark["disposition"]!="observation_only" {continue;}
        let safe=if mark["decision"]=="unparsed" {unparsed()} else {
            let Some(checked)=normalize(mark) else {continue}; checked
        };
        if safe!=*mark {continue;}
        map.insert([owner[1],owner[3],owner[4],owner[6]],safe);
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn decisions_are_data_not_actions() {
        for raw in ["pass","rework","escalate"] {
            let answer=json!({"decision":raw,"summary":"example","issues":[{"severity":"major","problem":"fixture"}]});
            let v=record([1,2,3,4,5,6,7,8],&format!("final\n```json\r\n{answer}\r\n```"));
            assert_eq!(v["observation"]["decision"],raw);
            assert_eq!(v["observation"]["disposition"],"observation_only");
            assert_eq!(v["observation"]["issues"][0]["line"],V::Null);
            assert!(v["observation"].get("action").is_none());
        }
        for s in [r#"example {"decision":"pass"} then no conclusion"#, r#"{"decision":"maybe"}"#,
                  r#"{"decision":"pass","criteria":[{"result":"bad"}]}"#, r#"{"decision":"pass","issues":{}}"#,
                  r#"{"decision":"pass","issues":[{"severity":"major","problem":" "}]}"#,
                  r#"{"decision":"pass","criteria":[{"result":"unmet"}]}"#,
                  r#"{"decision":"pass","issues":[{"severity":"blocker","problem":"not fixed"}]}"#] {
            assert_eq!(observation(s),unparsed());
        }
    }
}
