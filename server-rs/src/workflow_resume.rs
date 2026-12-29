//! Pure request validation and intent for resuming an already-paused workflow.
use crate::{
    input::Input,
    store::{Result, V, fail, json},
    workflow_gate::limit,
};

pub(crate) const ROUTE: &str = "/api/workflows/{program_id}/resume";
pub(crate) const ROUTES: crate::kernel::Routes = &[("POST", ROUTE)];

pub(crate) struct Request(Input);
impl Request {
    /// The HTTP adapter projects only the two resume fields; no host hints or flags enter this type.
    pub(crate) fn capture(program_id: Option<String>, note: V, accept_drift: V) -> Self {
        Self(Input {
            route: ROUTE,
            method: "POST".into(),
            ids: program_id.into_iter().map(|id| ("program_id".into(), id)).collect(),
            query: Default::default(),
            body: json!({"note":note,"accept_drift":accept_drift}),
        })
    }

    pub(crate) fn program_id(&self) -> Result<i64> {
        self.0.id("program_id")
    }

    pub(crate) fn checkpoint(&self, paused: bool) -> Result<CheckpointResume> {
        let feedback = limit(&self.0, "note", 500, false)?;
        // This is the legacy optional type check, not a new approval or drift decision.
        self.0.boolean("accept_drift")?;
        if !paused {
            return Err(fail(409, "只有已暂停的工作流可以继续"));
        }
        let log = if feedback.is_empty() {
            "从断点继续，保留已完成的进度".to_owned()
        } else {
            format!("从断点继续，保留已完成的进度：{feedback}")
        };
        Ok(CheckpointResume { feedback, log })
    }
}

#[derive(Debug)]
pub(crate) struct CheckpointResume {
    pub(crate) feedback: String,
    pub(crate) log: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resume_validates_fields_before_paused_and_preserves_optional_drift_type_check() {
        let id = || Some("8".into());
        let both_invalid = Request::capture(id(), json!("字".repeat(501)), json!("false"));
        assert_eq!(both_invalid.checkpoint(false).unwrap_err().1["detail"][0]["loc"], json!(["body","note"]));
        let drift = Request::capture(id(), V::Null, json!("false"));
        assert_eq!(drift.checkpoint(false).unwrap_err().1["detail"][0]["loc"], json!(["body","accept_drift"]));
        let inputs = Request::capture(id(), json!("继续"), json!(false));
        assert_eq!(inputs.checkpoint(false).unwrap_err().1["message"], "只有已暂停的工作流可以继续");
        let checkpoint = inputs.checkpoint(true).unwrap();
        assert_eq!(checkpoint.feedback, "继续");
        assert_eq!(checkpoint.log, "从断点继续，保留已完成的进度：继续");
    }
}
