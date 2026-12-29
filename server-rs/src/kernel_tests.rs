#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn history_reads_keep_public_workspace_limits_without_optional_domains() {
        for enabled in [false, true] {
            let r = Registry::with_domain_options(enabled, enabled, enabled, enabled).unwrap();
            assert!(r.installed("session_history"));
            for &(path, handler) in HISTORY_READS {
                let route = r.routes.iter().find(|route| route.path == path).unwrap();
                assert_eq!((route.plugin, route.methods, route.extension, route.group, route.body),
                     ("workspace", "GET", false, Group::Interactive, 2 * 1024 * 1024));
                let sql = route.sql.unwrap();
                assert!(std::ptr::fn_addr_eq(sql.read.unwrap(), handler));
                assert!(sql.write.is_none());
                assert_eq!(route.read_deadline_ms(), None);
            }
            for path in ["/api/turns/sessions/{session_id}/messages",
                "/api/turns/sessions/{session_id}/messages/page",
                "/api/turns/sessions/{session_id}/messages/search"] {
                assert!(r.routes.iter().find(|v| v.path == path).unwrap().sql.is_none());
            }
        }
    }

    #[test]
    fn turn_control_is_required_and_installs_only_its_typed_post_handlers() {
        use crate::turn_control::{ACCEPT_SUGGESTION, CANCEL, CONFIRM_PLAN, CREATE, ENTRIES, INPUTS, RESUME};
        assert!(Registry::default().install(&TurnControlDomain { entries: ENTRIES }).is_err());
        for mask in 0..16 {
            let r = Registry::with_domain_options(
                mask & 1 != 0, mask & 2 != 0, mask & 4 != 0, mask & 8 != 0,
            ).unwrap();
            assert!(r.installed("turn_control"));
            assert_eq!(r.routes.iter().filter(|x| x.turn_control.is_some()).count(), 6);
            for (path, group) in [
                (CREATE, Group::Interactive), (CANCEL, Group::Control),
                (INPUTS, Group::Interactive), (RESUME, Group::Interactive),
                (ACCEPT_SUGGESTION, Group::Interactive), (CONFIRM_PLAN, Group::Interactive),
            ] {
                let route = r.routes.iter().find(|x| x.path == path).unwrap();
                assert!(route.turn_control.is_some() && route.sql.is_none() && route.async_entry.is_none());
                assert_eq!((route.methods, route.plugin, route.extension, route.body),
                           ("POST", "workspace", false, 2 * 1024 * 1024));
                assert_eq!(route.group, group);
            }
        }
        let mut r = Registry::builtin().unwrap();
        r.plugins.remove("turn_control");
        let before = r.report(true);
        let entries = Box::leak(Box::new([
            ("POST", "/api/fixture/turn-command", ENTRIES[0].2), ENTRIES[1],
        ]));
        assert!(r.install(&TurnControlDomain { entries }).is_err());
        assert!(!r.installed("turn_control"));
        assert!(!r.keys.contains(&("POST", "/api/fixture/turn-command")));
        assert_eq!(r.report(true), before);
    }

    #[test]
    fn workflow_gate_has_one_required_typed_post_without_changing_its_public_contract() {
        assert!(Registry::default().install(&WorkflowGateDomain).is_err());
        let r = Registry::builtin().unwrap();
        assert!(r.installed("workflow_gate"));
        let routes: Vec<_> = r.routes.iter().filter(|x| matches!(x.workflow_command, Some(WorkflowCommand::Gate(_)))).collect();
        assert_eq!(routes.len(), 1);
        let route = routes[0];
        assert_eq!(route.path, crate::workflow_gate::ROUTE);
        assert_eq!((route.methods, route.plugin, route.extension, route.body),
                   ("POST", "workspace", false, 2 * 1024 * 1024));
        assert_eq!(route.group, Group::Interactive);
        assert!(route.sql.is_none() && route.async_entry.is_none() && route.turn_control.is_none());
    }

    #[test]
    fn workflow_resume_has_a_required_post_with_no_change_to_public_contract() {
        assert!(Registry::default().install(&WorkflowResumeDomain).is_err());
        let r = Registry::builtin().unwrap();
        assert!(r.installed("workflow_resume"));
        let routes: Vec<_> = r.routes.iter().filter(|x| matches!(x.workflow_command, Some(WorkflowCommand::Resume(_)))).collect();
        assert_eq!(routes.len(), 1);
        let route = routes[0];
        assert_eq!(route.path, crate::workflow_resume::ROUTE);
        assert_eq!((route.methods, route.plugin, route.extension, route.body),
                   ("POST", "workspace", false, 2 * 1024 * 1024));
        assert_eq!(route.group, Group::Interactive);
        assert!(route.sql.is_none() && route.async_entry.is_none() && route.turn_control.is_none());
    }

    #[test]
    fn duplicate_and_dependency_errors_deny_boot() {
        let mut r = Registry::default();
        let demo = Domain {
            id: "test",
            requires: &["core"],
            routes: &[("GET", "/api/health")],
            extension: false,
        };
        assert!(r.install(&demo).is_err());
        r.add(Route::new("a", "GET PUT", "/api/data", false))
            .unwrap();
        assert!(r.add(Route::new("b", "PUT", "/api/data", false)).is_err());
        assert!(r.add(Route::new("c", "ALL", "/api/data", false)).is_err());
    }
    #[test]
    fn failed_install_does_not_leak_partial_routes_or_methods() {
        let mut r = Registry::builtin().unwrap();
        let before = r.report(true);
        let mixed = ReadDomain { id: "invalid-report", routes: &[
            ("GET","/api/fixture/report"), ("POST","/api/fixture/write")],
            handle: usage_query };
        assert!(r.install(&mixed).is_err());
        assert_eq!(r.report(true), before);
        let valid = ReadDomain { routes: &[("GET","/api/fixture/report")], ..mixed };
        assert!(r.install(&valid).is_ok());
    }
    #[test]
    fn disabled_reports_remove_only_the_owned_endpoints() {
        let enabled = Registry::builtin().unwrap();
        let disabled = Registry::with_domains(false, true).unwrap();
        assert!(!disabled.plugins.contains("usage"));
        let missing = enabled.keys.difference(&disabled.keys).cloned().collect::<BTreeSet<_>>();
        assert_eq!(missing, crate::usage_plugin::PLUGIN.routes.iter().copied().collect());
        assert!(disabled.keys.contains(&("GET","/api/turns/sessions/{session_id}/usage")));
    }
    #[test]
    fn policy_staged_install_is_atomic_across_legacy_and_extension() {
        let mut r=Registry::default();
        r.install(&Domain { id:"workspace", requires:&[], routes:&[], extension:false }).unwrap();
        let (method,path)=crate::exec_policy_meta::EXTENSIONS[0];
        r.add(Route::new("fixture",method,path,true)).unwrap();
        let before=r.report(true);
        assert!(r.install(&crate::exec_policy_meta_store::PLUGIN).is_err());
        assert_eq!(r.report(true),before);
        assert!(!r.plugins.contains("policy"));
        assert!(!r.keys.contains(&("GET","/api/exec-policy")));
    }
    #[test]
    fn policy_methods_retain_extension_bit_limits_and_aliases() {
        let r=Registry::builtin().unwrap();
        let rows=r.routes.iter().filter(|route|route.plugin=="policy").collect::<Vec<_>>();
        assert_eq!(rows.iter().flat_map(|r|r.methods.split_ascii_whitespace()).count(),5);
        assert!(rows.iter().all(|r|r.group==Group::Interactive && r.body==2*1024*1024 && r.read_deadline_ms().is_none()));
        let extension=rows.iter().filter(|r|r.extension).collect::<Vec<_>>();
        assert_eq!(extension.len(),1);
        assert_eq!((extension[0].methods,extension[0].path),crate::exec_policy_meta::EXTENSIONS[0]);
        assert!(rows.iter().all(|r|{
            let sql=r.sql.unwrap();
            let methods=r.methods.split_ascii_whitespace();
            sql.read.is_some()==methods.clone().any(|m|m=="GET") && sql.write.is_some()==methods.clone().any(|m|m!="GET")
        }));
        for method in ["PATCH","DELETE"] {
            let b=crate::route_bindings::bindings(&r).into_iter().find(|b|b.actual=="/api/exec-policy/tools" && b.route.methods==method).unwrap();
            assert_eq!(b.extra,Some(("rule_id","tools")));
            assert_eq!(b.route.plugin,"policy");
            assert_eq!(b.route.extension,method=="PATCH");
        }
    }

    #[test]
    fn manual_memory_slots_own_only_five_methods_and_preserve_static_aliases() {
        let on = Registry::builtin().unwrap();
        let off = Registry::with_domain_options(true, true, true, false).unwrap();
        let routes: BTreeSet<_> = crate::memory_metadata::ROUTES.iter()
            .flat_map(|&(methods, path)| methods.split_ascii_whitespace().map(move |m| (m, path)))
            .collect();
        let actual: BTreeSet<_> = on.keys.difference(&off.keys).copied().collect();
        assert_eq!(routes.len(), 5);
        assert_eq!(actual, routes);
        assert!(!off.installed(crate::memory_metadata::ID));
        for route in on.routes.iter().filter(|r| r.plugin == crate::memory_metadata::ID) {
            assert_eq!(route.group, Group::Interactive);
            assert_eq!(route.body, 2 * 1024 * 1024);
            assert!(route.read_deadline_ms().is_none() && !route.extension && route.async_entry.is_none());
            let slot = route.sql.unwrap();
            assert_eq!(slot.read.is_some(), route.methods == "GET");
            assert_eq!(slot.write.is_some(), route.methods != "GET");
        }
        let on_bindings = crate::route_bindings::bindings(&on);
        let off_bindings = crate::route_bindings::bindings(&off);
        for (actual, word) in [("/api/memories/counts","counts"),("/api/memories/consolidate","consolidate")] {
            for method in ["PATCH","DELETE"] {
                let old = on_bindings.iter().find(|b| b.actual == actual && b.route.methods == method).unwrap();
                assert_eq!(old.extra, Some(("memory_id",word)));
                assert_eq!(old.route.path, "/api/memories/{memory_id}");
                assert!(old.route.sql.is_some());
                assert!(!off_bindings.iter().any(|b| b.actual == actual && b.route.methods == method));
            }
        }
        for bindings in [&on_bindings, &off_bindings] {
            let export = bindings.iter().find(|b| b.actual == "/api/memories/consolidate"
                && b.route.methods == "POST").unwrap();
            assert_eq!(export.route.plugin, "addons");
            assert!(export.route.sql.is_none() && export.route.async_entry.is_none() && export.extra.is_none());
        }
    }

    #[test]
    fn contracts_match_runtime() {
        let r = Registry::builtin().unwrap();
        let detail = r.report(true);
        let live = detail["routes"].as_array().unwrap();
        assert_eq!(
            live.len() + detail["missing"].as_array().unwrap().len(),
            406
        );
        assert!(
            live.iter()
                .all(|row| !row["path"].as_str().unwrap().starts_with("/api/debug/"))
        );
        assert_eq!(live.iter().filter(|v| v["method"] == "WS").count(), 4);
        assert_eq!(r.report(false)["routes"], detail["routes"]);
        assert!(r.routes.iter().any(|r| r.plugin == "monitor"
            && r.path == "/api/health"
            && r.group == Group::Control));
    }
}
