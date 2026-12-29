//! 兼容 /diagnostics/context，只写入结构统计，禁止存储正文、工具参数和思考内容。
use crate::{input::Input, store::*};
#[path="wire_trace_ring.rs"]
mod buffer;
static RECENT: buffer::Ring<V,LIMIT> = buffer::Ring::new();
const LIMIT: usize = 100;
fn structure(sid: i64, tid: i64, request: &V) -> V {
    let messages = request["messages"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut roles = vec![];
    let mut checkpoints = vec![];
    let mut reasoning = vec![];
    let mut calls = 0;
    let mut results = 0;
    for (index, m) in messages.iter().enumerate() {
        let raw = m["role"].as_str().unwrap_or("");
        let role = match raw {
            "user" | "assistant" | "system" | "developer" | "tool" => raw,
            _ => "unknown",
        };
        roles.push(role);
        let checkpoint =
            |s: &str| s.contains("<conversation_summary>") || s.contains("<compacted-summary>");
        calls += m["tool_calls"].as_array().map_or(0, Vec::len);
        if m.get("reasoning_content").is_some() {
            reasoning.push(index)
        }
        if let Some(blocks) = m["content"].as_array() {
            if blocks
                .iter()
                .any(|b| b["text"].as_str().is_some_and(checkpoint))
            {
                checkpoints.push(index)
            }
            for b in blocks {
                match b["type"].as_str() {
                    Some("tool_use" | "tool-call") => calls += 1,
                    Some("tool_result" | "tool-result") => results += 1,
                    _ => {}
                }
            }
        } else {
            if m["content"].as_str().is_some_and(checkpoint) {
                checkpoints.push(index)
            }
            if role == "tool" {
                results += 1
            }
        }
    }
    json!({"stage":"wire_validation","protocol":"openai","session_id":sid,"turn_id":tid,"messages":roles.len(),
 "roles":roles,"first":roles.first(),"last":roles.last(),"calls":calls,"results":results,"reasoning_positions":reasoning,"checkpoint_positions":checkpoints})
}
pub fn record(sid: i64, tid: i64, request: &V, protocol: &str) {
    let mut item = structure(sid, tid, request);
    item["protocol"] = V::from(protocol);
    RECENT.push(item);
}
pub fn read(i: &Input) -> Result {
    let sid=i.int("session_id")?;
    let snapshot=RECENT.snapshot();
    let items=snapshot.iter().filter(|row|sid.is_none_or(|s|row["session_id"]==s))
        .map(|row|row.as_ref()).collect::<Vec<_>>();
    Ok(json!({"events":items,"limit":LIMIT}))
}
pub fn metrics()->V{
    let (skipped,evicted)=RECENT.counts();
    json!({"capacity":LIMIT,"skipped_busy":skipped,"evicted_old":evicted})
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shape_no_text() {
        let event = structure(
            42,
            9,
            &json!({"messages":[{"role":"system","content":"<conversation_summary>"},
       {"role":"assistant","content":[{"type":"tool_use","text":"synthetic"}],"reasoning_content":"synthetic"},
       {"role":"user","content":[{"type":"tool_result","text":"synthetic"}]}]}),
        );
        assert!(!event.to_string().contains("synthetic"));
        assert_eq!(event["checkpoint_positions"], json!([0]));
        assert_eq!(event["reasoning_positions"], json!([1]));
        assert_eq!(event["calls"], 1);
        assert_eq!(event["results"], 1)
    }
}
