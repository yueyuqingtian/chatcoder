//! Execution policy metadata only. No command dispatch, grants, App or raw database access.
use crate::{input::Input, store::{Result, V, fail}};

const RULES: &str = "/api/exec-policy";
const TOOLS: &str = "/api/exec-policy/tools";
const RULE: &str = "/api/exec-policy/{rule_id}";

pub(crate) const ROUTES: crate::kernel::Routes = &[("GET", TOOLS), ("GET POST", RULES), ("DELETE", RULE)];
pub(crate) const EXTENSIONS: crate::kernel::Routes = &[("PATCH", RULE)];

pub(crate) struct Fields<'a> {
    pub(crate) pattern: &'a str,
    pub(crate) decision: &'a str,
    pub(crate) justification: Option<&'a str>,
    pub(crate) tool: Option<&'a str>,
}
pub(crate) trait Reader {
    fn rules(&self) -> Result;
    fn tool_directory(&self) -> Result;
}
pub(crate) trait Writer {
    fn create(&self, session: Option<i64>, fields: Fields<'_>) -> Result;
    fn replace(&self, id: i64, expected: &V, fields: Fields<'_>) -> Result;
    fn delete(&self, id: i64) -> Result;
}

pub(crate) fn read(repo: &dyn Reader, i: &Input) -> Result {
    match (i.method.as_str(), i.route) {
        ("GET", RULES) => repo.rules(),
        ("GET", TOOLS) => repo.tool_directory(),
        _ => Err(fail(405, "Method Not Allowed")),
    }
}
pub(crate) fn write(repo: &dyn Writer, i: &Input) -> Result {
    match (i.method.as_str(), i.route) {
        ("PATCH", RULE) => edit_rule(repo, i),
        ("DELETE", RULE) => repo.delete(i.id("rule_id")?),
        ("POST", RULES) => {
            let pattern = i.required("command_pattern")?;
            let decision = i.required("decision")?;
            if !matches!(decision, "allow" | "deny" | "ask") {
                return Err(fail(400, "decision 必须为 allow/deny/ask"));
            }
            // Legacy create validation is intentionally not changed to the stricter PATCH contract.
            let session = i.number("session_id")?;
            repo.create(session, Fields {
                pattern, decision, justification: i.text("justification")?, tool: i.text("tool_name")?,
            })
        }
        _ => Err(fail(405, "Method Not Allowed")),
    }
}

fn edit_rule(repo: &dyn Writer, i: &Input) -> Result {
    let id = i.id("rule_id")?;
    let expected = &i.body["expected"];
    let shape = i.body.as_object().is_some_and(|m| m.len() == 5)
        && ["command_pattern", "decision", "justification", "tool_name"]
            .iter()
            .all(|&k| i.body.get(k).is_some())
        && expected.as_object().is_some_and(|m| m.len() == 6)
        && expected["id"].is_i64()
        && expected
            .get("session_id")
            .is_some_and(|v| v.is_null() || v.is_i64())
        && expected["command_pattern"].is_string()
        && expected["decision"].is_string()
        && ["justification", "tool_name"].iter().all(|&k| {
            expected
                .get(k)
                .is_some_and(|v| v.is_null() || v.is_string())
        });
    if !shape {
        return Err(fail(422, "请提交完整原始规则，不能修改规则编号或会话"));
    }
    let pattern = i.required("command_pattern")?;
    let choice = i.required("decision")?;
    let reason = i.text("justification")?;
    let tool = i.text("tool_name")?;
    if !matches!(choice, "allow" | "deny" | "ask") {
        return Err(fail(400, "decision 必须为 allow/deny/ask"));
    }
    if pattern.trim().is_empty()
        || pattern.contains(['\n', '\r', '\0'])
        || pattern.chars().count() > 200
        || reason.is_some_and(|s| s.chars().count() > 300)
        || match tool {
            Some(t) => {
                t.is_empty()
                    || t.trim() != t
                    || t.chars().count() > 60
                    || pattern != format!("(tool){t}")
            }
            None => pattern.trim_start().starts_with("(tool)"),
        }
    {
        return Err(fail(400, "命令、工具或说明不符合规则格式"));
    }
    repo.replace(id, expected, Fields { pattern, decision:choice, justification:reason, tool })
}
