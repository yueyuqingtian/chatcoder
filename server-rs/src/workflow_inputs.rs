//! “并行调研 · 汇总”预设跨流程的只读材料。depends_on 一般只定义先后，
//! 不把其它自定义模板、会话、工具轨迹或备注当作本步骤材料。
use crate::{
    drafts::is_parallel_research,
    store::*,
    workflow_dag::{list, text},
};

fn mismatch() -> Fault {
    fail(409, "三路调研结果不完整，未执行汇总")
}

fn prefix(s: &str, bytes: usize) -> (&str, bool) {
    // 上游输出作为 JSON 字符串输入，又被嵌入模型请求的 content 字符串，按两层转义计费。
    let mut left = bytes;
    for (pos, ch) in s.char_indices() {
        let cost = match ch {
            '"' | '\\' => 4,
            '\n' | '\r' | '\t' | '\u{0008}' | '\u{000c}' => 3,
            '\0'..='\u{001f}' => 7,
            _ => ch.len_utf8(),
        };
        if cost > left {
            return (&s[..pos], true);
        }
        left -= cost;
    }
    (s, false)
}

fn owner(snap: &V, f: &V, node: &V) -> bool {
    let run = &f["run"];
    let parent = &snap["run"];
    run["kind"] == "flow"
        && run["isolation"] == "shared"
        && run["id"].is_i64()
        && run["id"] == node["run_id"]
        && parent["id"].is_i64()
        && run["parent_run_id"] == parent["id"]
        && parent["session_id"].is_i64()
        && run["session_id"] == parent["session_id"]
}

fn source<'a>(snap: &'a V, key: &str) -> Result<&'a str> {
    let mut matched = list(&snap["flows"])
        .iter()
        .filter(|f| f["run"]["package_key"] == key);
    let f = matched.next().ok_or_else(mismatch)?;
    let [node] = list(&f["nodes"]) else {
        return Err(mismatch());
    };
    if matched.next().is_some()
        || !owner(snap, f, node)
        || f["run"]["status"] != "done"
        || node["status"] != "done"
        || node["kind"] != "explore"
        || node["key"] != "explore"
    {
        return Err(mismatch());
    }
    node["output"]["summary"]
        .as_str()
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(mismatch)
}

pub(super) fn attach(snap: &V, f: &V, n: &V, prompt: &mut V, limit: usize) -> Result<()> {
    if text(&f["run"]["package_key"]) != "synthesis"
        || n["key"] != "summarize"
        || !is_parallel_research(&snap["run"]["graph"])
    {
        return Ok(());
    }
    let sources = ["research_a", "research_b", "research_c"];
    if !owner(snap, f, n)
        || n["kind"] != "review"
        || list(&snap["flows"]).len() != 4
        || f["run"]["depends_on"] != json!(sources)
        || n["inputs"] != json!([])
    {
        return Err(mismatch());
    }
    // 均分正文预算，留出模型、系统提示、转义后的输入键和截断声明。外层仍校验完整请求。
    let base = json!(prompt.to_string()).to_string().len();
    let share = (limit.saturating_sub(base + 896) / sources.len()).min(24 * 1024);
    if share < 16 {
        return Err(fail(413, "本机模型文本预算不足以容纳三路汇总"));
    }
    let mut inputs = Vec::new();
    for key in sources {
        let (summary, cut) = prefix(source(snap, key)?, share);
        let mut item = json!({"flow":key,"step":"explore","output":{"summary":summary}});
        if cut {
            item["output"]["truncated"] = V::Bool(true);
        }
        inputs.push(item)
    }
    prompt["inputs"] = V::Array(inputs);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> V {
        let mut rows = vec![];
        for (i, name) in ["research_a", "research_b", "research_c", "synthesis"]
            .iter()
            .enumerate()
        {
            let mut flow = json!({
                "run":{"id":i+2,"kind":"flow","parent_run_id":1,"session_id":33,
                    "isolation":"shared","status":"done","package_key":name},
                "nodes":[{"run_id":i+2,"kind":"explore","key":"explore","status":"done",
                  "output":{"summary":format!("{name} {}", "文🙂\n\\\"\u{0003}".repeat(1250)),
                     "private":"not-shared"}}]});
            if i == 3 {
                flow["run"]["depends_on"] = json!(["research_a", "research_b", "research_c"]);
                flow["nodes"] = json!([{"run_id":5,"kind":"review","key":"summarize","inputs":[]}]);
            }
            rows.push(flow)
        }
        json!({"run":{"id":1,"session_id":33,"graph":crate::drafts::research_graph()},"flows":rows})
    }
    fn prepare(s: &V) -> Result {
        let flow = &s["flows"][3];
        let mut p = json!({"inputs":[],"goal":"test"});
        attach(s, flow, &flow["nodes"][0], &mut p, 4096)?;
        Ok(p)
    }
    #[test]
    fn two_level_encoding_never_splits_codepoints() {
        let text = "好🙂\n\\\"\u{0003}\u{0008}";
        let total = json!(json!(text).to_string()).to_string().len() - 6;
        for n in 0..=total {
            let (p, cut) = prefix(text, n);
            assert!(text.starts_with(p));
            assert_eq!(cut, n < total);
            assert!(json!(json!(p).to_string()).to_string().len() <= n + 6);
        }
        let s = sample();
        let f = &s["flows"][3];
        let mut p = json!({"inputs":[]});
        assert_eq!(
            attach(&s, f, &f["nodes"][0], &mut p, 256).unwrap_err().0,
            413
        );
        assert_eq!(p, json!({"inputs":[]}));
    }
    #[test]
    fn encodes_boundaries_for_all_three_sources() {
        let mut s = sample();
        s["flows"].as_array_mut().unwrap().swap(0, 2);
        let p = prepare(&s).unwrap();
        assert!(json!(p.to_string()).to_string().len() < 3650);
        for (i, name) in ["research_a", "research_b", "research_c"]
            .iter()
            .enumerate()
        {
            let item = &p["inputs"][i];
            assert_eq!(item["flow"], *name);
            assert!(text(&item["output"]["summary"]).starts_with(*name));
            assert_eq!(item["output"]["truncated"], true);
            assert!(item["output"].get("private").is_none());
        }
    }
    #[test]
    fn no_implicit_sharing_outside_the_original_preset() {
        let mut s = sample();
        s["run"]["graph"]["goal"] = json!("custom");
        assert_eq!(prepare(&s).unwrap()["inputs"], json!([]));
        for (ptr, value) in [
            ("/flows/0/run/session_id", json!(31)),
            ("/flows/1/run/parent_run_id", json!(9)),
            ("/flows/0/nodes/0/run_id", json!(8)),
            ("/flows/2/nodes/0/status", json!("failed")),
            ("/flows/1/nodes/0/output/summary", json!(" ")),
            ("/flows/3/run/depends_on", json!(["research_b"])),
            ("/flows/3/nodes/0/inputs", json!("invalid")),
            ("/flows/2/run/package_key", json!("research_b")),
        ] {
            let mut s = sample();
            *s.pointer_mut(ptr).unwrap() = value;
            assert_eq!(prepare(&s).unwrap_err().0, 409);
        }
    }
}
