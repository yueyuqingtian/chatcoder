//! Request validation and start intent. Only the host owns the persisted draft
//! view, writes the start evidence and may authorize workflow model work.
use crate::{
    input::Input,
    store::{Result, V, fail, json},
};

pub(crate) const ROUTE: &str = "/api/workflows/{program_id}/start";
pub(crate) const ROUTES: crate::kernel::Routes = &[("POST", ROUTE)];

pub(crate) struct Request(Input);
impl Request {
    pub(crate) fn capture(
        program_id: Option<String>,
        accept_local_changes: V,
        shared_workspace: V,
    ) -> Self {
        Self(Input {
            route: ROUTE,
            method: "POST".into(),
            ids: program_id.into_iter().map(|id| ("program_id".into(), id)).collect(),
            query: Default::default(),
            body: json!({"accept_local_changes":accept_local_changes,"shared_workspace":shared_workspace}),
        })
    }

    pub(crate) fn program_id(&self) -> Result<i64> {
        self.0.id("program_id")
    }

    pub(crate) fn intent(&self, view: View) -> Result<StartIntent> {
        // These legacy optional fields were type-checked, not treated as consent.
        self.0.boolean("accept_local_changes")?;
        self.0.boolean("shared_workspace")?;
        if !view.draft {
            return Err(fail(409, "只有待确认的工作流可以开始执行"));
        }
        Ok(StartIntent { log: "工作流开始执行" })
    }
}

pub(crate) struct View {
    pub(crate) draft: bool,
}

pub(crate) struct StartIntent {
    log: &'static str,
}
impl StartIntent {
    pub(crate) fn log(&self) -> &'static str {
        self.log
    }
}
