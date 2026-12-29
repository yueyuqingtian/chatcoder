//! One workflow note. The host resolves the run/node and the exact live attempt;
//! this domain validates input and derives an append intent without a write port.
use crate::{
    input::Input,
    store::{Result, V, fail},
    workflow_gate::limit,
};

pub(crate) const ROUTE: &str = "/api/workflows/{program_id}/nodes/{flow_key}/{node_key}/note";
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

    pub(crate) fn content(&self) -> Result<Content> {
        Ok(Content(limit(&self.0, "content", 800, true)?))
    }
}

pub(crate) struct View {
    pub(crate) program_running: bool,
    pub(crate) node_running: bool,
    pub(crate) has_assigned_agent: bool,
}

pub(crate) struct Content(String);
impl Content {
    pub(crate) fn running(self, view: View) -> Result<RunningNote> {
        if !view.node_running || !view.has_assigned_agent || !view.program_running {
            return Err(fail(409, "这个步骤现在不在运行，补充说明无法送达"));
        }
        Ok(RunningNote(self.0))
    }
}

pub(crate) struct RunningNote(String);
impl RunningNote {
    pub(crate) fn append(&self, next_seq: i64) -> Result<AppendNote<'_>> {
        // Capacity uses the real attempt sequence, including answers. Its error
        // wins over the legacy whitespace-only check.
        if next_seq > 24 {
            return Err(fail(429, "当前步骤的补充说明已满"));
        }
        let content = self.0.trim();
        if content.is_empty() {
            return Err(fail(400, "补充说明不能为空"));
        }
        Ok(AppendNote { content })
    }
}

pub(crate) struct AppendNote<'a> {
    content: &'a str,
}
impl AppendNote<'_> {
    pub(crate) fn content(&self) -> &str {
        self.content
    }
}
