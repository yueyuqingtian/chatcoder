//! Retry intent for one failed workflow node. The host resolves the persisted
//! program/node, owns the transaction and decides whether model work may run.
use crate::{
    input::Input,
    store::{Result, V, fail},
    workflow_gate::option,
};

pub(crate) const ROUTE: &str = "/api/workflows/{program_id}/nodes/{flow_key}/{node_key}/retry";
pub(crate) const ROUTES: crate::kernel::Routes = &[("POST", ROUTE)];

pub(crate) struct Request(Input);
impl Request {
    pub(crate) fn capture(
        program_id: Option<String>,
        flow_key: Option<String>,
        node_key: Option<String>,
        validation_body: V,
    ) -> Self {
        Self(Input {
            route: ROUTE,
            method: "POST".into(),
            ids: [("program_id", program_id), ("flow_key", flow_key), ("node_key", node_key)]
                .into_iter()
                .filter_map(|(key, value)| value.map(|v| (key.into(), v)))
                .collect(),
            query: Default::default(),
            body: validation_body,
        })
    }

    pub(crate) fn program_id(&self) -> Result<i64> {
        self.0.id("program_id")
    }

    pub(crate) fn target_keys(&self) -> (&str, &str) {
        // Both keys are required by the original Axum path template.
        (&self.0.ids["flow_key"], &self.0.ids["node_key"])
    }

    pub(crate) fn mode(&self) -> Result<Mode> {
        let mode = option(&self.0, "mode", "^(checkpoint|fresh)$", &["checkpoint", "fresh"])?;
        Ok(Mode(if mode == "fresh" { Kind::Fresh } else { Kind::Checkpoint }))
    }
}

enum Kind {
    Checkpoint,
    Fresh,
}

pub(crate) struct Mode(Kind);
impl Mode {
    pub(crate) fn failed_program(self, failed: bool) -> Result<FailedProgramRetry> {
        if !failed {
            return Err(fail(409, "只有失败的工作流可以重试节点"));
        }
        Ok(FailedProgramRetry(self.0))
    }
}

pub(crate) struct FailedProgramRetry(Kind);
impl FailedProgramRetry {
    pub(crate) fn failed_node(self, failed: bool) -> Result<RetryIntent> {
        if !failed {
            return Err(fail(409, "只能重试已失败的节点"));
        }
        Ok(RetryIntent(self.0))
    }
}

pub(crate) struct RetryIntent(Kind);
impl RetryIntent {
    pub(crate) fn mode(&self) -> &'static str {
        match self.0 {
            Kind::Checkpoint => "checkpoint",
            Kind::Fresh => "fresh",
        }
    }

    pub(crate) fn label(&self) -> &'static str {
        match self.0 {
            Kind::Checkpoint => "从断点继续",
            Kind::Fresh => "从头重做",
        }
    }
}
