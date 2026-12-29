#[cfg(test)]
mod projection_tests {
    use super::*;
    #[tokio::test]
    async fn unopened_runtime_cannot_create_index_metadata_or_enqueue() {
        let isolated = tempfile::tempdir().unwrap();
        let ws = isolated.path().to_owned();
        let denied = start(ws.clone(), false, Hub::default(), tokio::runtime::Handle::current(), false, None)
            .unwrap_err();
        assert_eq!(denied.0.as_u16(), 503);
        assert!(!ws.join(".chatcoder").exists());
        assert!(!JOBS.lock().unwrap().contains_key(&ws));
    }

    #[test]
    fn unreadable_index_does_not_hide_neighboring_project_inventory() {
        let isolated = tempfile::tempdir().unwrap();
        let make_dir = |name| {
            let path = isolated.path().join(name);
            std::fs::create_dir(&path).unwrap();
            path
        };
        let bad = make_dir("unreadable");
        let broken = bad.join(".chatcoder/index_state.db");
        std::fs::create_dir(broken.parent().unwrap()).unwrap();
        let corrupt = b"not a SQLite database";
        std::fs::write(&broken, corrupt).unwrap();
        assert_eq!(state(&bad).unwrap_err().0.as_u16(), 500);

        let good = make_dir("ready");
        let db = worker::open(&good, true, true).unwrap().unwrap();
        db.execute_batch("INSERT INTO index_state VALUES ('enabled','1'),('status','ready'),('symbols','12')")
            .unwrap();
        drop(db);
        let fresh = make_dir("no-index");
        let missing = isolated.path().join("missing-directory");
        let named = |path: &Path, label: &str| (path.to_str().unwrap().to_owned(), label.to_owned());
        let broken_row = named(&bad, "broken");
        let valid = [
            named(&good, "searchable"),
            named(&fresh, ""),
            named(&missing, "missing"),
        ];
        for first in [true, false] {
            let mut projects = valid.to_vec();
            let insert = if first { 0 } else { projects.len() };
            projects.insert(insert, broken_row.clone());
            projects.extend([named(&good, "later duplicate"), broken_row.clone(), (String::new(), "empty".into())]);

            let response = list(&projects).unwrap();
            let entries = response["workspaces"].as_array().unwrap();
            assert_eq!(entries.len(), 3);
            assert_eq!(entries[0]["name"], "searchable");
            assert_eq!(entries[0]["enabled"], true);
            assert_eq!(entries[0]["symbols"], 12);
            assert_eq!(entries[1]["name"], "no-index");
            assert_eq!(entries[1]["status"], "off");
            assert_eq!(entries[1]["exists"], true);
            assert_eq!(entries[2]["name"], "missing");
            assert_eq!(entries[2]["exists"], false);
        }
        let failure = list(&[broken_row]).unwrap_err();
        assert_eq!(failure.0.as_u16(), 503);
        assert_eq!(failure.1["message"], "无法读取已登记项目的索引状态");
        assert_eq!(list(&[]).unwrap(), json!({"workspaces":[]}));
        assert_eq!(std::fs::read(&broken).unwrap().as_slice(), corrupt);
        assert!(!fresh.join(".chatcoder").exists());
        assert!(!missing.exists());
    }

    #[test]
    fn retained_filter_and_separator_rules() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE projects(path TEXT UNIQUE, name TEXT,archived INTEGER,pinned INTEGER,updated_at INTEGER)").unwrap();
        let base = std::env::temp_dir();
        for (n, archived, pinned, updated) in
            [("alpha", 0, 0, 2), ("beta", 0, 1, 1), ("hidden", 1, 1, 3)]
        {
            c.execute(
                "INSERT INTO projects VALUES (?,?,?,?,?)",
                params![base.join(n).to_string_lossy(), n, archived, pinned, updated],
            )
            .unwrap();
        }
        let all = ProjectScope::All.resolve(&c).unwrap();
        assert_eq!(all[0].1, "beta");
        assert_eq!(all.len(), 2);
        assert_eq!(ProjectScope::First.resolve(&c).unwrap()[0].0, all[0].0);
        for (path, n) in [
            (all[1].0.clone(), 1),
            (format!("{}/", all[0].0), 1),
            (base.join("hidden").to_string_lossy().to_string(), 0),
            (base.join("none").to_string_lossy().to_string(), 0),
        ] {
            assert_eq!(ProjectScope::Exact(path).resolve(&c).unwrap().len(), n);
        }
    }
}
