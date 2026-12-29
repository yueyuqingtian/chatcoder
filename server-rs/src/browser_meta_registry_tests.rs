//! Startup gates exercise the same staged registry and method-aware mount table used by HTTP.
use super::*;
use crate::{browser, route_bindings};

#[test]
fn disable_switches_are_independent_and_remove_all_aliases() {
    for usage in [false, true] {
        let enabled = Registry::with_domains(usage, true).unwrap();
        let disabled = Registry::with_domains(usage, false).unwrap();
        let only: BTreeSet<_> = browser::ROUTES
            .iter()
            .flat_map(|&(verbs, path)| {
                verbs
                    .split_ascii_whitespace()
                    .map(move |method| (method, path))
            })
            .collect();
        assert_eq!(only.len(), 10);
        assert_eq!(
            enabled
                .keys
                .difference(&disabled.keys)
                .copied()
                .collect::<BTreeSet<_>>(),
            only
        );
        assert!(disabled.keys.is_subset(&enabled.keys));
        assert_eq!(enabled.plugins.contains("usage"), usage);
        assert_eq!(disabled.plugins.contains("usage"), usage);
        assert!(enabled.plugins.contains(browser::ID));
        assert!(!disabled.plugins.contains(browser::ID));
        assert!(
            route_bindings::bindings(&disabled)
                .iter()
                .all(|b| !b.actual.starts_with("/api/browser/"))
        );
        let bindings = route_bindings::bindings(&enabled);
        for binding in bindings
            .iter()
            .filter(|b| b.actual.starts_with("/api/browser/"))
        {
            let r = binding.route;
            assert_eq!(r.plugin, browser::ID);
            let entry = r.sql.unwrap();
            for v in r.methods.split_ascii_whitespace() {
                assert!(if v == "GET" {
                    entry.read.is_some()
                } else {
                    entry.write.is_some()
                });
            }
            assert_eq!(
                (r.group, r.group.capacity(), r.body, r.read_deadline_ms()),
                (Group::Interactive, 128, 2 * 1024 * 1024, None)
            );
        }
        for r in enabled.routes.iter().filter(|r| r.plugin == browser::ID) {
            let entry = r.sql.unwrap();
            assert_eq!(
                entry.read.is_some(),
                r.methods.split_ascii_whitespace().any(|v| v == "GET")
            );
            assert_eq!(
                entry.write.is_some(),
                r.methods.split_ascii_whitespace().any(|v| v != "GET")
            );
        }
        let report = enabled.report(true);
        let rows = report["contracts"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| r["plugin"] == browser::ID)
            .collect::<Vec<_>>();
        assert_eq!(rows.len(), 10);
        assert_eq!(rows.iter().filter(|r| r["method"] == "GET").count(), 3);
        for r in rows {
            assert_eq!(
                r["retry"],
                if r["method"] == "GET" {
                    "read"
                } else {
                    "never_automatic"
                }
            );
        }
    }
}
#[test]
fn missing_dependency_and_late_method_conflict_publish_nothing() {
    assert!(
        Registry::default()
            .install(&crate::browser_meta_store::PLUGIN)
            .is_err()
    );
    let mut r = Registry::with_domains(true, false).unwrap();
    // Last template conflicts, so non-atomic startup would expose nine methods.
    r.add(Route::new(
        "fixture",
        "DELETE",
        "/api/browser/history/{history_id}",
        false,
    ))
    .unwrap();
    let before = r.report(true);
    assert!(r.install(&crate::browser_meta_store::PLUGIN).is_err());
    assert_eq!(r.report(true), before);
    assert!(!r.plugins.contains(browser::ID));
    assert!(r.routes.iter().all(|r| r.plugin != browser::ID));
}
