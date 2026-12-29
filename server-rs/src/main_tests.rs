#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn registry_is_a_subset() {
        use std::collections::BTreeSet;

        fn route_keys(rows: &V) -> BTreeSet<(&str, &str)> {
            let rows = rows.as_array().unwrap();
            let keys = rows.iter().map(|row| {
                (row["method"].as_str().unwrap(), row["path"].as_str().unwrap())
            }).collect::<BTreeSet<_>>();
            assert_eq!(keys.len(), rows.len(), "duplicate reported route");
            keys
        }

        let reference = include_str!("../contracts.tsv")
            .lines()
            .skip(1)
            .map(|line| {
                let (method, rest) = line.split_once('\t').unwrap();
                let (path, _) = rest.split_once('\t').unwrap();
                (method, path)
            })
            .collect::<BTreeSet<_>>();
        assert_eq!(reference.len(), 406);
        let (retired, expected_old): (BTreeSet<_>, BTreeSet<_>) = reference.iter().copied()
            .partition(|(_, path)| path.starts_with("/api/debug/"));
        assert_eq!(retired.len(), 34);
        assert_eq!(expected_old.iter().filter(|(method, _)| *method != "WS").count(), 368);
        assert_eq!(expected_old.iter().filter(|(method, _)| *method == "WS").count(), 4);

        // Use the same real assembled registry and report as the packaging gate.
        let registry = kernel::Registry::builtin().unwrap();
        let report = registry.report(true);
        assert_eq!(report["engine"], "rust");
        assert_eq!(report["reference"], reference.len());
        assert_eq!(report["registered"], expected_old.len());
        assert_eq!(route_keys(&report["routes"]), expected_old);
        assert_eq!(route_keys(&report["missing"]), retired);
        assert!(report["missing"].as_array().unwrap().iter().all(|row| row["retired"] == true));

        let expected_extensions = BTreeSet::from([
            ("PUT", "/api/settings/collaboration-cli"),
            ("GET", "/api/collaboration/capabilities"),
            ("GET", "/api/collaboration/teams"),
            ("POST", "/api/collaboration/teams"),
            ("GET", "/api/collaboration/teams/{team_id}"),
            ("PATCH", "/api/collaboration/teams/{team_id}"),
            ("DELETE", "/api/collaboration/teams/{team_id}"),
            ("GET", "/api/collaboration/rooms/{room_id}/events"),
            ("POST", "/api/collaboration/rooms/{room_id}/handoff/preview"),
            ("POST", "/api/collaboration/rooms/{room_id}/rounds/{round_id}/continue"),

            ("PATCH", "/api/exec-policy/{rule_id}"),
            ("POST", "/api/projects/worktrees/{worktree_project_id}/merge/file-readonly"),
            ("GET", "/api/turns/{turn_id}/changes/saved-call"),
            ("GET", crate::messages::subsession_history::ROUTE),
            ("POST", "/api/sessions/{session_id}/compact"),
            ("POST", "/api/batch"),
            ("GET", "/api/audio/stt-status"),
            ("POST", "/api/audio/transcribe"),
            ("POST", "/api/audio/refine"),
            ("POST", "/api/audio/models/download"),
            ("POST", "/api/audio/models/cancel"),
            ("POST", "/api/audio/models/select"),
            ("DELETE", "/api/audio/models/{tier}"),
            ("WS", "/ws/audio/stream"),
            ("GET", "/api/desktop/models/status"),
            ("POST", "/api/desktop/models/download"),
            ("POST", "/api/desktop/models/cancel"),
            ("POST", "/api/desktop/models/select"),
            ("POST", "/api/desktop/models/stop"),
            ("DELETE", "/api/desktop/models/{tier}"),
        ]);
        assert!(reference.is_disjoint(&expected_extensions));
        assert_eq!(route_keys(&report["extensions"]), expected_extensions);
        for &(method, path, body, read_deadline) in &[
            ("POST", worktree_file_read::ROUTE, worktree_file_read::BODY_LIMIT, None),
            ("GET", reviews_saved_call::ROUTE, 2 * 1024 * 1024, Some(5_000)),
        ] {
            let route = registry.routes.iter().find(|r| r.methods == method && r.path == path).unwrap();
            assert_eq!(route.plugin, "workspace");
            assert_eq!((route.extension, route.group, route.body, route.read_deadline_ms()),
                (true, kernel::Group::Interactive, body, read_deadline));
            assert!(route.sql.is_none() && route.async_entry.is_none()
                && route.turn_control.is_none() && route.workflow_command.is_none());
        }
    }
}
