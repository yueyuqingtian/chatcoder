//! plan-ui08-1 评估结论（verdict）解析与返工决策，1:1 复刻老版 workflow/verdict.py。
use crate::{prefix::list, store::*};

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ReviewDecision {
    pub action: &'static str, // pass | rework | gate
    pub reason: String,
}

fn json_objects(text: &str) -> Vec<V> {
    let mut out = Vec::new();
    for (idx, _) in text.match_indices('{') {
        if let Some(Ok(val)) = serde_json::Deserializer::from_str(&text[idx..]).into_iter::<V>().next()
            && val.is_object()
        {
            out.push(val);
        }
    }
    out
}

pub(crate) fn validate_verdict(obj: &V) -> Option<V> {
    let decision = obj["decision"].as_str()?;
    if !matches!(decision, "pass" | "rework" | "escalate") {
        return None;
    }
    let criteria_raw = if obj["criteria"].is_null() {
        &[][..]
    } else {
        obj["criteria"].as_array()?.as_slice()
    };
    let issues_raw = if obj["issues"].is_null() {
        &[][..]
    } else {
        obj["issues"].as_array()?.as_slice()
    };
    let mut criteria = Vec::new();
    for item in criteria_raw {
        let result = item["result"].as_str()?;
        if !matches!(result, "met" | "unmet" | "unverified") {
            return None;
        }
        criteria.push(json!({
            "id": item["id"].as_str().unwrap_or(""),
            "result": result,
            "evidence": item["evidence"].as_str().unwrap_or(""),
        }));
    }
    let mut issues = Vec::new();
    for item in issues_raw {
        let severity = item["severity"].as_str()?;
        if !matches!(severity, "blocker" | "major" | "minor") {
            return None;
        }
        issues.push(json!({
            "severity": severity,
            "file": item["file"].as_str().unwrap_or(""),
            "line": item["line"],
            "problem": item["problem"].as_str().unwrap_or(""),
            "fix_hint": item["fix_hint"].as_str().unwrap_or(""),
        }));
    }
    Some(json!({
        "decision": decision,
        "summary": obj["summary"].as_str().unwrap_or(""),
        "criteria": criteria,
        "issues": issues,
    }))
}

pub(crate) fn parse_verdict(text: &str) -> Option<V> {
    let candidate = json_objects(text)
        .into_iter()
        .filter(|obj| obj.get("decision").is_some())
        .last()?;
    validate_verdict(&candidate)
}

pub(crate) fn decide_review(
    verdict: Option<&V>,
    checks_passed: bool,
    rework_round: i64,
    max_rework: i64,
) -> ReviewDecision {
    let exhausted = rework_round >= max_rework;
    let rework_or_gate = |reason: String| {
        if exhausted {
            ReviewDecision {
                action: "gate",
                reason: format!("{reason}；返工次数已用尽"),
            }
        } else {
            ReviewDecision {
                action: "rework",
                reason,
            }
        }
    };
    let Some(v) = verdict else {
        return rework_or_gate("评估输出不符合契约".into());
    };
    let decision = v["decision"].as_str().unwrap_or("");
    if decision == "escalate" {
        return ReviewDecision {
            action: "gate",
            reason: "评估者请求人工决定".into(),
        };
    }
    let blockers = list(&v["issues"]).iter().filter(|i| i["severity"] == "blocker").count();
    let majors = list(&v["issues"]).iter().filter(|i| i["severity"] == "major").count();
    let unmet = list(&v["criteria"]).iter().filter(|c| c["result"] == "unmet").count();
    if decision == "pass" && checks_passed && blockers == 0 && unmet == 0 {
        return ReviewDecision {
            action: "pass",
            reason: "评估通过".into(),
        };
    }
    if checks_passed && blockers == 0 && majors == 0 && unmet == 0 {
        return ReviewDecision {
            action: "pass",
            reason: "评估通过（仅有次要问题，已记入结论）".into(),
        };
    }
    let mut reasons = Vec::new();
    if !checks_passed {
        reasons.push("确定性检查未通过".to_owned());
    }
    if blockers > 0 {
        reasons.push(format!("{blockers} 个阻断问题"));
    }
    if majors > 0 {
        reasons.push(format!("{majors} 个重要问题"));
    }
    if unmet > 0 {
        reasons.push(format!("{unmet} 条验收标准未满足"));
    }
    if reasons.is_empty() {
        reasons.push("评估要求整改".to_owned());
    }
    rework_or_gate(reasons.join("；"))
}

fn issue_line(issue: &V) -> String {
    let file = issue["file"].as_str().unwrap_or("");
    let line = issue["line"].as_i64();
    let where_str = match (file.is_empty(), line) {
        (false, Some(n)) => format!("{file}:{n}"),
        (false, None) => file.to_owned(),
        (true, _) => "（未指定位置）".to_owned(),
    };
    let sev = match issue["severity"].as_str() {
        Some("blocker") => "阻断",
        Some("major") => "重要",
        Some("minor") => "次要",
        other => other.unwrap_or(""),
    };
    let hint = issue["fix_hint"].as_str().unwrap_or("");
    let hint_part = if hint.is_empty() {
        String::new()
    } else {
        format!("；建议：{hint}")
    };
    format!("- [{sev}] {where_str} {}{hint_part}", issue["problem"].as_str().unwrap_or(""))
}

pub(crate) fn issues_as_feedback(verdict: Option<&V>) -> String {
    let Some(v) = verdict else {
        return "评估输出不符合契约，请按要求逐条复核并修复后重新给出结果。".into();
    };
    let mut lines = Vec::new();
    let must: Vec<&V> = list(&v["issues"])
        .iter()
        .filter(|i| matches!(i["severity"].as_str(), Some("blocker" | "major")))
        .take(12)
        .collect();
    let optional: Vec<&V> = list(&v["issues"])
        .iter()
        .filter(|i| i["severity"] == "minor")
        .take(12)
        .collect();
    if !must.is_empty() {
        lines.push("需要处理的问题：".to_owned());
        lines.extend(must.into_iter().map(issue_line));
    }
    for c in list(&v["criteria"]).iter().filter(|c| c["result"] == "unmet") {
        lines.push(format!(
            "- [验收未满足] {}：{}",
            c["id"].as_str().unwrap_or(""),
            c["evidence"].as_str().unwrap_or("")
        ));
    }
    if !optional.is_empty() {
        lines.push("次要问题（顺手可改，不强制）：".to_owned());
        lines.extend(optional.into_iter().map(issue_line));
    }
    if lines.is_empty() {
        return "评估要求整改，请复核验收标准后修复。".into();
    }
    lines.push("请逐条处理，并在最终汇报中逐条说明处理结果；若认为某条问题不成立，说明理由与证据。".into());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn verdict_rules_enforce_checks_blockers_and_exhaustion() {
        let v = parse_verdict("分析完毕\n{\"decision\":\"pass\",\"issues\":[{\"severity\":\"minor\",\"problem\":\"命名\"}]}").unwrap();
        assert_eq!(decide_review(Some(&v), true, 0, 2).action, "pass");
        assert_eq!(decide_review(Some(&v), false, 0, 2).action, "rework");
        assert_eq!(decide_review(Some(&v), false, 2, 2).action, "gate");
        let esc = parse_verdict("{\"decision\":\"escalate\"}").unwrap();
        assert_eq!(decide_review(Some(&esc), true, 0, 2).action, "gate");
        let bad = parse_verdict("{\"decision\":\"pass\",\"issues\":[{\"severity\":\"blocker\",\"problem\":\"崩溃\"}]}").unwrap();
        assert_eq!(decide_review(Some(&bad), true, 0, 2).action, "rework");
        assert!(issues_as_feedback(Some(&bad)).contains("阻断"));
    }
}
