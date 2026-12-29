//! Contract tests for the optional built-in async index domain.
use super::*;

#[test]
fn index_manifest_removes_only_eight_registrations_and_keeps_existing_limits() {
    let on = Registry::builtin().unwrap();
    let off = Registry::with_async_domains(true, true, false).unwrap();
    assert!(on.installed("symbol_index"));
    assert!(!off.installed("symbol_index"));
    let owned: BTreeSet<_> = crate::symbols::PLUGIN.routes.iter().copied().collect();
    assert_eq!(owned.len(), 8);
    let missing: BTreeSet<_> = on.keys.difference(&off.keys).copied().collect();
    assert_eq!(missing, owned);
    for route in &on.routes {
        if owned.contains(&(route.methods, route.path)) {
            assert_eq!(route.plugin, "symbol_index");
            assert!(route.async_entry.is_some() && route.sql.is_none() && !route.extension);
            assert_eq!(route.body, 2 * 1024 * 1024);
            assert_eq!(route.read_deadline_ms(), None);
            let expected = if route.path.starts_with("/api/diagnostics/") {
                Group::Interactive
            } else {
                Group::Index
            };
            assert_eq!(route.group, expected);
        } else {
            assert!(route.async_entry.is_none());
        }
    }
    for r in [&on, &off] {
        let jobs: Vec<_> = r.routes.iter()
            .filter(|route| route.path.contains("/bg-processes"))
            .collect();
        assert_eq!(jobs.len(), 2);
        assert!(jobs.iter().all(|route| route.plugin == "workspace" && route.async_entry.is_none()));
    }
}

#[test]
fn invalid_or_conflicting_async_manifest_does_not_publish_valid_prefix() {
    let mut r = Registry::builtin().unwrap();
    let before = r.report(true);
    for last in [("GET", "/api/health"), ("WS", "/ws/never-registered")] {
        let routes: Routes = if last.0 == "GET" {
            &[("GET", "/api/async-fixture"), ("GET", "/api/health")]
        } else {
            &[("GET", "/api/async-fixture"), ("WS", "/ws/never-registered")]
        };
        let invalid = AsyncDomain { id: "async-fixture", requires: &["workspace"], routes,
            handle: crate::symbols::PLUGIN.handle };
        assert!(r.install(&invalid).is_err());
        assert_eq!(r.report(true), before);
        assert!(!r.installed("async-fixture"));
        assert!(!r.keys.contains(&("GET", "/api/async-fixture")));
    }
}
