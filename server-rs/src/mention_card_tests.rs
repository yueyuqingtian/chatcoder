//! @ selector: preserve exact cursor scope and recency ordering, using only synthetic DBs.
use super::*;

fn fixture() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;")
        .unwrap();
    c.execute_batch(crate::store::BASE).unwrap();
    c.execute_batch(crate::store::INDEXES).unwrap();
    c.execute_batch(crate::store::HOT).unwrap();
    c.execute_batch(r#"
       INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
        VALUES (1,'One','offline-1',0,0,0,0),(2,'Archived','offline-2',0,0,1,0),(3,'Three','offline-3',0,0,0,0);
       INSERT INTO sessions(id,project_id,title,status,side_parent_id,side_kind,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,updated_at)
        VALUES (1,1,'Parent','idle',NULL,NULL,0,'default',0,'none',0,'2026-01-03'),
               (2,1,'Child','idle',1,'sub',0,'default',0,'none',0,'2026-01-02'),
               (3,1,'Bot','idle',1,'bot',0,'default',0,'none',0,'2026-01-09'),
               (4,2,'Other','idle',NULL,NULL,0,'default',0,'none',0,'2026-01-10'),
               (5,1,'Old','archived',NULL,NULL,0,'default',0,'none',0,'2026-01-11'),
               (6,NULL,'中文','idle',NULL,NULL,0,'default',0,'none',0,'2026-01-02'),
               (7,1,'Visible','idle',NULL,NULL,0,'default',0,'none',0,'2026-01-01'),
               (8,1,'Repeat','idle',NULL,NULL,0,'default',0,'none',0,'2026-01-03');
       INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted,created_at)
        VALUES (2,'user','text','"private body"',0,0,'2026-01-06'),
               (7,'user','text','"private body"',0,1,'2026-01-10');
    "#).unwrap();
    c
}
fn request(params: &[(&str, &str)]) -> Input {
    Input {
        route: "/api/sessions/mention-candidates",
        method: "GET".into(),
        ids: Default::default(),
        query: params.iter().map(|&(k, v)| (k.into(), v.into())).collect(),
        body: V::Null,
    }
}
fn ids(page: &V) -> Vec<i64> {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_i64().unwrap())
        .collect()
}

#[test]
fn active_archived_current_and_scope() {
    let c = fixture();
    c.execute_batch("PRAGMA query_only=ON").unwrap();
    for (params, expected) in [
        (vec![], vec![6]),
        (vec![("query", "中文")], vec![6]),
        (vec![("project_id", "1")], vec![2, 8, 1, 7]),
        (
            vec![("project_id", "1"), ("current_session_id", "2")],
            vec![8, 1, 7],
        ),
        (vec![("project_id", "1"), ("query", "paReNT")], vec![1]),
        (vec![("project_id", "1"), ("query", "2")], vec![2]),
        (
            vec![("project_id", "1"), ("include_archived", "true")],
            vec![5, 2, 8, 1, 7],
        ),
        (vec![("project_id", "2")], vec![]),
        (
            vec![("project_id", "1"), ("all_projects", "true")],
            vec![2, 8, 1, 6, 7],
        ),
        (
            vec![("all_projects", "true"), ("include_archived", "true")],
            vec![5, 4, 2, 8, 1, 6, 7],
        ),
    ] {
        let page = candidates(&c, &request(&params)).unwrap();
        assert_eq!(ids(&page), expected);
        assert_eq!(page["next_cursor"], V::Null);
        assert!(!page.to_string().contains("private body"));
    }
    let first = candidates(&c, &request(&[("project_id", "1"), ("limit", "2")])).unwrap();
    assert_eq!(ids(&first), vec![2, 8]);
    assert_eq!(first["items"][0]["parent_title"], "Parent");
    let cursor = first["next_cursor"].as_str().unwrap();
    let second = candidates(
        &c,
        &request(&[("project_id", "1"), ("limit", "2"), ("cursor", cursor)]),
    )
    .unwrap();
    assert_eq!(ids(&second), vec![1, 7]);
    assert!(second["next_cursor"].is_null());
    for params in [
        [("project_id", "2"), ("cursor", cursor)],
        [("all_projects", "true"), ("cursor", cursor)],
    ] {
        assert_eq!(candidates(&c, &request(&params)).unwrap_err().0, 400);
    }
}
#[test]
fn project_constrains_candidates_before_ranking() {
    let c = fixture();
    c.execute_batch("PRAGMA query_only=ON").unwrap();
    let mut q = c
        .prepare(&format!(
            "EXPLAIN QUERY PLAN {}",
            selector(&c, false, Some(1)).unwrap()
        ))
        .unwrap();
    let plan = q
        .query_map(params![0, false, 1, false, "", 0, 21, 0], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
        .join("; ");
    println!("EXPLAIN {plan}");
    assert!(plan.contains("ix_sessions_project_status"));
    assert!(plan.contains("idx_rs_sessions_activity"));
    assert!(!plan.contains("SCAN s;"));
}

#[test]
fn legacy_activity_index_fallback() {
    let c = fixture();
    let req = request(&[("project_id", "1")]);
    let baseline = candidates(&c, &req).unwrap();
    assert_eq!(selector(&c, false, Some(1)).unwrap(), PROJECT);
    for index in [
        "(session_id,created_at,deleted)",
        "(session_id,deleted)",
        "(session_id,deleted,created_at COLLATE NOCASE)",
        "(session_id,deleted,created_at) WHERE deleted IS 0",
    ] {
        c.execute_batch(&format!("DROP INDEX idx_rs_sessions_activity; CREATE INDEX idx_rs_sessions_activity ON messages{index};")).unwrap();
        assert_eq!(selector(&c, false, Some(1)).unwrap(), ORIGINAL);
        assert_eq!(candidates(&c, &req).unwrap(), baseline);
    }
    c.execute_batch("DROP INDEX idx_rs_sessions_activity; PRAGMA query_only=ON")
        .unwrap();
    assert_eq!(selector(&c, true, Some(1)).unwrap(), ORIGINAL);
    assert_eq!(candidates(&c, &req).unwrap(), baseline);
}

#[test]
fn selectors_bound_size_and_fallback() {
    let c = fixture();
    assert_eq!(selector(&c, true, Some(1)).unwrap(), ORIGINAL);
    assert_eq!(selector(&c, false, None).unwrap(), PROJECT);
    c.execute_batch("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1023)
        INSERT INTO sessions(project_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
        SELECT 3,'idle',0,'default',0,'none',0 FROM seq;").unwrap();
    assert_eq!(selector(&c, false, Some(3)).unwrap(), PROJECT);
    c.execute_batch("INSERT INTO sessions(project_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
        VALUES(3,'idle',0,'default',0,'none',0)").unwrap();
    assert_eq!(selector(&c, false, Some(3)).unwrap(), ORIGINAL);
    c.execute_batch("DROP INDEX ix_sessions_project_status; PRAGMA query_only=ON")
        .unwrap();
    assert_eq!(selector(&c, false, None).unwrap(), ORIGINAL);
}
