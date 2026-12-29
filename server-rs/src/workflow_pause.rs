//! Public pause intent. Only the original route's program ID reaches this
//! domain; scope observation, persistence, and stopping workers stay host-side.
use crate::{
    input::Input,
    store::{Result, V},
};

pub(crate) const ROUTE: &str = "/api/workflows/{program_id}/pause";
pub(crate) const ROUTES: crate::kernel::Routes = &[("POST", ROUTE)];

pub(crate) struct UserPause {
    program_id: i64,
}
impl UserPause {
    pub(crate) fn parse(program_id: Option<String>) -> Result<Self> {
        // Reuse the original missing/invalid path ID behavior, including its
        // precise validation body. No reason or mode can enter this intent.
        let input = Input {
            route: ROUTE,
            method: "POST".into(),
            ids: program_id.into_iter().map(|id| ("program_id".into(), id)).collect(),
            query: Default::default(),
            body: V::Null,
        };
        Ok(Self { program_id: input.id("program_id")? })
    }

    pub(crate) fn program_id(&self) -> i64 {
        self.program_id
    }
}
