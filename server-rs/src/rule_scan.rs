//! plan-20261219-native-master：L1-BE-001 兼容垫片，实体已迁至 `crates/mod-automation`。
use crate::store::Result;
use std::path::Path;
pub fn project(root: &Path) -> Result {
    Ok(mod_automation::rule_scan::project(root))
}
