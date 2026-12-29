//! Fixed HTTP gate decision. The host alone resolves persisted targets and applies a decision.
use crate::{
    input::{Input, validation},
    store::{Fault, Result, V, fail, json},
    workflow_dag::unsupported,
};
use std::{future::Future, pin::Pin};

pub(crate) const ROUTE: &str = "/api/workflows/{program_id}/gates/{flow_key}/{node_key}";
pub(crate) const ROUTES: crate::kernel::Routes = &[("POST", ROUTE)];

pub(crate) type Action<'a> = Pin<Box<dyn Future<Output = Result> + Send + 'a>>;
pub(crate) type Handler = fn(Box<dyn Host>, Input) -> Action<'static>;

pub(crate) trait Host: Send + Sync {
    fn decide_gate(&self, request: Request) -> Action<'_>;
}

pub(crate) fn handle(host: Box<dyn Host>, input: Input) -> Action<'static> {
    Box::pin(async move {
        // As before, an HTTP disconnect must not cancel the durable transition / event handoff.
        tokio::spawn(async move { host.decide_gate(Request(input)).await })
            .await
            .map_err(|_| fail(500, "工作流操作意外中断"))?
    })
}

pub(crate) const TERMINAL_IF_MATCH: &str = "terminal_gate_if_match";
pub(crate) const TERMINAL_IF_MATCH_V1: &str = "terminal_gate_if_match_v1";
// The terminal abort appends one node event and one log event.
pub(crate) const TERMINAL_MAX_LAST_SEQ: i64 = crate::sessions::MAX_UI_ID - 2;
const TERMINAL_FIELDS: [&str; 5] = ["program_id", "session_id", "last_seq", "plan_rev", "node_id"];

pub(crate) fn safe_ui_integer(n: i64) -> bool {
    (1..=crate::sessions::MAX_UI_ID).contains(&n)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct TerminalIfMatch([i64; 5]);

impl TerminalIfMatch {
    pub(crate) fn program_id(self) -> i64 {
        self.0[0]
    }

    pub(crate) fn matches(self, run: &V, revision: Option<i64>, node: i64) -> bool {
        run["status"] == "failed"
            && run["id"].as_i64() == Some(self.0[0])
            && run["session_id"].as_i64() == Some(self.0[1])
            && run["last_seq"].as_i64() == Some(self.0[2])
            && run["plan_rev"].as_i64() == revision
            && revision == Some(self.0[3])
            && node == self.0[4]
    }
}

pub(crate) fn snapshot_conflict() -> Fault {
    let mut fault = fail(409, "工作流或闸门已变化，请重新读取后再决定");
    fault.1["code"] = json!("terminal_gate_snapshot_conflict");
    fault
}

fn terminal_validation(field: Option<&str>, kind: &str, message: &str) -> Fault {
    // Do not echo arbitrary malformed metadata or extra keys supplied by the client.
    let mut fault = validation("body", TERMINAL_IF_MATCH, V::Null, kind, message.to_owned(), None);
    if let Some(field) = field {
        fault.1["detail"][0]["loc"] = json!(["body", TERMINAL_IF_MATCH, field]);
    }
    fault
}

fn terminal_if_match(body: &V) -> Result<Option<TerminalIfMatch>> {
    let Some(value) = body.get(TERMINAL_IF_MATCH) else { return Ok(None); };
    let fields = value.as_object().ok_or_else(||
        terminal_validation(None, "dict_type", "Input should be a valid object"))?;
    let mut values = [0; 5];
    for (index, key) in TERMINAL_FIELDS.into_iter().enumerate() {
        let field = fields.get(key).ok_or_else(||
            terminal_validation(Some(key), "missing", "Field required"))?;
        values[index] = field.as_i64().filter(|n| safe_ui_integer(*n)).ok_or_else(||
            terminal_validation(Some(key), "int_type", "Input should be a positive safe integer"))?;
    }
    if fields.len() != TERMINAL_FIELDS.len() {
        return Err(terminal_validation(None, "extra_forbidden", "Unexpected field in terminal gate condition"));
    }
    if values[2] > TERMINAL_MAX_LAST_SEQ {
        return Err(terminal_validation(Some("last_seq"), "less_than_equal",
            "Input should leave room for two safe integer event sequences"));
    }
    Ok(Some(TerminalIfMatch(values)))
}

pub(crate) struct Request(Input);
impl Request {
    pub(crate) fn program_id(&self) -> Result<i64> {
        self.0.id("program_id")
    }

    pub(crate) fn terminal_if_match(&self) -> Result<Option<TerminalIfMatch>> {
        terminal_if_match(&self.0.body)
    }

    pub(crate) fn feedback(&self) -> Result<String> {
        limit(&self.0, "feedback", 2000, false)
    }

    pub(crate) fn choice(&self) -> Result<Choice> {
        let decision = option(
            &self.0,
            "decision",
            "^(approve|rework|abort|include)$",
            &["approve", "rework", "abort", "include"],
        )?;
        limit(&self.0, "feedback", 2000, false)?;
        Ok(match decision {
            "approve" => Choice::Approve,
            "rework" => Choice::Rework,
            "abort" => Choice::Abort,
            // Valid syntax, but only approve/rework/abort are effective for waiting gates.
            _ => Choice::NotSupported,
        })
    }

    pub(crate) fn target_keys(&self) -> (&str, &str) {
        (&self.0.ids["flow_key"], &self.0.ids["node_key"])
    }
}

pub(crate) struct View {
    pub(crate) node_waiting_human: bool,
    pub(crate) conflict_is_gate: bool,
    pub(crate) run_allows_decision: bool,
    pub(crate) can_rework: bool,
}

pub(crate) enum Choice {
    Approve,
    Rework,
    Abort,
    NotSupported,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Decision {
    Approve,
    Rework,
    Abort,
}

impl Choice {
    pub(crate) fn is_abort(&self) -> bool {
        matches!(self, Self::Abort)
    }

    // Unlike the ordinary decision, this never approves a waiting gate.
    pub(crate) fn require_terminal_abort(self, waiting: bool, human_gate: bool) -> Result<()> {
        if !self.is_abort() {
            return Err(unsupported());
        }
        self.decide(View {
            node_waiting_human: waiting,
            conflict_is_gate: human_gate,
            run_allows_decision: true,
            can_rework: false,
        })?;
        Ok(())
    }

    pub(crate) fn decide(self, view: View) -> Result<Decision> {
        if !view.node_waiting_human {
            return Err(fail(409, "该节点不在等待决定状态"));
        }
        if !view.conflict_is_gate || !view.run_allows_decision {
            return Err(unsupported());
        }
        match self {
            Self::Approve => Ok(Decision::Approve),
            Self::Rework if view.can_rework => Ok(Decision::Rework),
            Self::Rework => Err(fail(409, "这一步未配置返工目标，只能选择继续或中止")),
            Self::Abort => Ok(Decision::Abort),
            Self::NotSupported => Err(fail(409, "这一步只能选择继续或中止")),
        }
    }
}


pub(crate) fn limit(i: &Input, name: &str, max: usize, required: bool) -> Result<String> {
    let value = if required {
        i.required(name)?
    } else {
        i.text(name)?.unwrap_or("")
    };
    if required && value.is_empty() {
        return Err(validation(
            "body",
            name,
            json!(value),
            "string_too_short",
            "String should have at least 1 character".to_owned(),
            Some(json!({"min_length":1})),
        ));
    }
    if value.chars().count() > max {
        return Err(validation(
            "body",
            name,
            json!(value),
            "string_too_long",
            format!("String should have at most {max} characters"),
            Some(json!({"max_length":max})),
        ));
    }
    Ok(value.to_owned())
}
pub(crate) fn option<'a>(i: &'a Input, name: &str, pattern: &str, valid: &[&str]) -> Result<&'a str> {
    let s = i.required(name)?;
    if !valid.contains(&s) {
        return Err(validation(
            "body",
            name,
            json!(s),
            "string_pattern_mismatch",
            format!("String should match pattern '{pattern}'"),
            Some(json!({"pattern":pattern})),
        ));
    }
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_gate_condition_only_admits_the_exact_current_snapshot() {
        let mut body = json!({"decision":"abort", (TERMINAL_IF_MATCH):{
            "program_id":6,"session_id":7,"last_seq":8,"plan_rev":9,"node_id":10
        }});
        assert_eq!(terminal_if_match(&json!({"decision":"abort"})).unwrap(), None);
        let guard = terminal_if_match(&body).unwrap().unwrap();
        assert_eq!(guard.program_id(), 6);
        let run = json!({"id":6,"session_id":7,"last_seq":8,"plan_rev":9,"status":"failed"});
        assert!(guard.matches(&run, Some(9), 10));
        for (field, wrong) in [
            ("id", json!(60)), ("session_id", json!(70)), ("last_seq", json!(81)),
            ("status", json!("running")), ("plan_rev", json!(90)),
        ] {
            let mut changed = run.clone();
            changed[field] = wrong;
            assert!(!guard.matches(&changed, Some(9), 10));
        }
        assert!(!guard.matches(&run, Some(8), 10));
        assert!(!guard.matches(&run, None, 10));
        assert!(!guard.matches(&run, Some(9), 11));
        for bad in [V::Null, json!([]), json!("{}"), json!({})] {
            let fault = terminal_if_match(&json!({(TERMINAL_IF_MATCH):bad})).unwrap_err();
            assert_eq!(fault.0.as_u16(), 422);
        }
        for bad in [V::Null, json!(true), json!("10"), json!(10.0), json!(0), json!(-1),
                    json!(crate::sessions::MAX_UI_ID + 1)] {
            body[TERMINAL_IF_MATCH]["node_id"] = bad;
            let fault = terminal_if_match(&body).unwrap_err();
            assert_eq!(fault.0.as_u16(), 422);
            assert_eq!(fault.1["detail"][0]["loc"], json!(["body", TERMINAL_IF_MATCH, "node_id"]));
        }
        body[TERMINAL_IF_MATCH]["node_id"] = json!(crate::sessions::MAX_UI_ID);
        assert!(terminal_if_match(&body).unwrap().is_some());
        for (last_seq, valid) in [(TERMINAL_MAX_LAST_SEQ, true), (TERMINAL_MAX_LAST_SEQ + 1, false),
                                  (crate::sessions::MAX_UI_ID, false)] {
            body[TERMINAL_IF_MATCH]["last_seq"] = json!(last_seq);
            match terminal_if_match(&body) {
                Ok(Some(_)) if valid => {}
                Err(fault) if !valid => {
                    assert_eq!(fault.0.as_u16(), 422);
                    assert_eq!(fault.1["detail"][0]["loc"], json!(["body", TERMINAL_IF_MATCH, "last_seq"]));
                }
                _ => panic!("unexpected result for last_seq={last_seq}"),
            }
        }
        body[TERMINAL_IF_MATCH]["last_seq"] = json!(8);
        body[TERMINAL_IF_MATCH]["other"] = V::Null;
        assert_eq!(terminal_if_match(&body).unwrap_err().0.as_u16(), 422);
        let fault = snapshot_conflict();
        assert_eq!(fault.0.as_u16(), 409);
        assert_eq!(fault.1["code"], "terminal_gate_snapshot_conflict");
    }

    #[test]
    fn failed_program_gate_policy_only_admits_a_still_pending_human_abort() {
        assert!(Choice::Abort.require_terminal_abort(true, true).is_ok());
        assert!(Choice::Abort.require_terminal_abort(false, true).is_err());
        assert!(Choice::Abort.require_terminal_abort(true, false).is_err());
        assert!(Choice::Approve.require_terminal_abort(true, true).is_err());
        assert!(Choice::NotSupported.require_terminal_abort(true, true).is_err());
    }

    #[test]
    fn gate_policy_keeps_conflict_precedence_and_only_two_effective_decisions() {
        let view = |waiting, gate, active| View {
            node_waiting_human: waiting,
            conflict_is_gate: gate,
            run_allows_decision: active,
            can_rework: false,
        };
        let fault = Choice::NotSupported.decide(view(false, false, false)).unwrap_err();
        assert_eq!(fault.1["message"], "该节点不在等待决定状态");
        let fault = Choice::NotSupported.decide(view(true, false, false)).unwrap_err();
        assert_eq!(fault.1, unsupported().1);
        let fault = Choice::NotSupported.decide(view(true, true, true)).unwrap_err();
        assert_eq!(fault.1["message"], "这一步只能选择继续或中止");
        assert_eq!(Choice::Approve.decide(view(true, true, true)).unwrap(), Decision::Approve);
        assert_eq!(Choice::Abort.decide(view(true, true, true)).unwrap(), Decision::Abort);
        assert!(Choice::Rework.decide(view(true, true, true)).is_err());
        let rework_view = View { can_rework: true, ..view(true, true, true) };
        assert_eq!(Choice::Rework.decide(rework_view).unwrap(), Decision::Rework);
    }
}

