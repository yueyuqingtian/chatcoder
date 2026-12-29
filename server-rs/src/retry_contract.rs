//! R1: route-level retry hints (not a request replay engine or an authorization policy).
//! A mixed GET must use its least repeatable supported mode; flags aren't encoded in the route.
const CAUTIOUS_GETS: &[(&str, &str)] = &[
    ("/api/credentials/{credential_id}/reveal", "opens the native confirmation for protected plaintext"),
    ("/api/community/identity", "first use may create and persist a local community identity"),
    ("/api/collaboration/accounts/login/{login_id}", "Antigravity flow: inspect only observes; ordinary poll can exchange and save a returned authorization"),
    ("/api/providers/{provider_id}/workbuddy/login/status", "non-inspect poll can consume a ready callback and save the account"),
    ("/api/providers/{provider_id}/workbuddy/credits", "refresh=true contacts the supplier and persists verified balances; false only reads cached balances"),
    ("/api/providers/{provider_id}/antigravity/login/status", "a matching login_id can complete the callback and persist authorization; inspect is observational"),
    ("/api/providers/{provider_id}/antigravity/quota", "contacts the remote quota service; force is accepted but is not a local-only switch"),
    ("/api/providers/{provider_id}/ta3/login/status", "matching login_id with a ready callback and non-inspect mode can exchange and save the account"),
    ("/api/providers/{provider_id}/ta3/quota", "queries the supplier and replaces any in-memory grant for reset/overdraft"),
    ("/api/providers/{provider_id}/ta3/quota/trend", "calls the supplier quota history service"),
    ("/api/providers/{provider_id}/ta3/model-status", "calls the supplier model-status service"),
    ("/api/providers/{provider_id}/trae/login/status", "ordinary poll can consume a ready callback, exchange and persist credentials; inspect does not"),
    ("/api/providers/{provider_id}/kiro/login/status", "preserves existing conservative login policy; current code checks only local pending or protected login state"),
    ("/api/providers/{provider_id}/kiro/quota", "force or a missing/expired cache performs a supplier call"),
];

pub(super) fn label(method: &str, path: &str) -> &'static str {
    // Preserve the pre-existing fail-closed guard if a future reveal/login route is introduced.
    if method == "GET" && !path.ends_with("/reveal") && !path.ends_with("/login/status")
        && !CAUTIOUS_GETS.iter().any(|(p, _)| *p == path) {
        "read"
    } else {
        "never_automatic"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::Registry;
    use std::collections::{BTreeMap, BTreeSet};

    #[test]
    fn hazardous_modes_keep_a_single_conservative_route_hint() {
        let report = Registry::builtin().unwrap().report(true);
        let rows = report["contracts"].as_array().unwrap();
        let get = rows.iter().filter(|r| r["method"] == "GET").map(|r| (
            r["path"].as_str().unwrap(), r["retry"].as_str().unwrap(),
        )).collect::<BTreeMap<_,_>>();
        let declared = CAUTIOUS_GETS.iter().map(|(p,note)| {
            assert!(!note.is_empty());
            assert_eq!(get.get(p), Some(&"never_automatic"), "{p}");
            *p
        }).collect::<BTreeSet<_>>();
        assert_eq!(declared.len(), CAUTIOUS_GETS.len());
        assert_eq!(get.iter().filter(|(_,hint)| **hint == "never_automatic").count(), declared.len());
        assert!(rows.iter().filter(|r| r["method"] != "GET").all(|r| r["retry"] == "never_automatic"));
    }

    #[test]
    fn local_reads_are_not_blocked_by_nearby_names_or_query_flags() {
        let report = Registry::builtin().unwrap().report(true);
        let rows = report["contracts"].as_array().unwrap();
        for path in ["/api/usage/records", "/api/community/list", "/api/community/blocklist",
            "/api/providers/{provider_id}/credentials", "/api/sessions/{session_id}",
            "/api/diagnostics/performance", "/api/git/sync/progress"] {
            let row = rows.iter().find(|r| r["method"] == "GET" && r["path"] == path).unwrap();
            assert_eq!(row["retry"], "read", "{path}");
        }
    }
}
