//! Built-in usage reports own only these queries; no App, SQLite, credentials or writer.
use crate::{input::Input, kernel::ReadDomain, store::{Result, fail}};

pub(crate) trait Reports {
    fn usage_activity(&self, input: &Input) -> Result;
    fn usage_stats(&self, input: &Input) -> Result;
    fn usage_records(&self, input: &Input) -> Result;
}

const STATS: &str = "/api/usage/stats";
const RECORDS: &str = "/api/usage/records";

pub(crate) const PLUGIN: ReadDomain = ReadDomain {
    id: "usage",
    routes: &[("GET", STATS), ("GET", RECORDS)],
    handle: crate::kernel::usage_query,
};

pub(crate) fn handle(repo: &dyn Reports, input: &Input) -> Result {
    match input.route {
        STATS if input.query.get("view").is_some_and(|v| v == "activity") => repo.usage_activity(input),
        STATS => repo.usage_stats(input),
        RECORDS => repo.usage_records(input),
        _ => Err(fail(404, "报表不存在")),
    }
}
