//! plan-20261219-native-master：L1-BE-001 兼容垫片，实体已迁至 `crates/mod-workspace`。
use crate::store::{Result, fail};
pub fn counts(before: Option<&str>, after: Option<&str>) -> Result<(usize, usize)> {
    mod_workspace::textdiff::counts(before, after).map_err(|(n, m)| fail(n, m))
}
pub fn payload(
    path: &str,
    before: Option<&str>,
    after: Option<&str>,
    action: &str,
    single: bool,
    full: bool,
    reason: Option<&str>,
) -> Result {
    mod_workspace::textdiff::payload(path, before, after, action, single, full, reason)
        .map_err(|(n, m)| fail(n, m))
}
pub(crate) fn unified(path: &str, before: &str, after: &str) -> Result<String> {
    mod_workspace::textdiff::unified(path, before, after).map_err(|(n, m)| fail(n, m))
}
