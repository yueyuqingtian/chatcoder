//! 纯 Rust 本地内存库，用排序同值、缺索引、大项目和组合筛选证明读兼容。
use super::*;
use std::collections::HashMap;

fn fixture() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;")
        .unwrap();
    c.execute_batch(include_str!("../sql/tables.sql")).unwrap();
    c.execute_batch(include_str!("../sql/indexes.sql")).unwrap();
    c.execute_batch(r#"
       CREATE INDEX idx_rs_memory_rank ON memory_entries(usage_count DESC,generated_at DESC);
       WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<32)
       INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
       SELECT i,'idle',0,'default',0,'none',0 FROM n;
       WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<16384)
       INSERT INTO memory_entries(id,session_id,kind,usage_count,text,generated_at,scope,project_id,candidate)
       SELECT i,1+(i*11)%32,'fact',(i*79)%23,
           CASE WHEN i%5=0 THEN '蓝色' ELSE '红色' END||hex(zeroblob(128)),
           '2026-11-'||printf('%02d',1+i%7), CASE WHEN i%4=0 THEN 'session' ELSE 'project' END,
           CASE WHEN i<=8192 THEN 1 ELSE 2+i%23 END,i%3=0 FROM n;
    "#).unwrap();
    c
}

fn request(project: Option<i64>, session: Option<i64>) -> Input {
    let mut query = HashMap::new();
    if let Some(pid) = project {
        query.insert("project_id".into(), pid.to_string());
    }
    if let Some(sid) = session {
        query.insert("session_id".into(), sid.to_string());
    }
    Input {
        route: "/api/memories",
        method: "GET".into(),
        ids: HashMap::new(),
        query,
        body: V::Null,
    }
}

#[test]
fn dense_and_sparse_preserve_tie_order_and_limit() {
    let c = fixture();
    for (pid, sid) in [
        (None, None),
        (Some(1), None),
        (Some(9), None),
        (Some(1), Some(31)),
        (Some(65), None),
    ] {
        let i = request(pid, sid);
        let expected = rows(
            &c,
            LIST,
            params![true, sid, None::<String>, pid, None::<String>],
        )
        .unwrap();
        let result = memory(&c, &i).unwrap();
        assert!(result == V::Array(expected));
        if pid == Some(1) && sid.is_none() {
            assert_eq!(result.as_array().unwrap().len(), 500);
            assert_eq!(plan(&c, pid, sid).unwrap(), LIST);
        }
    }
    let mut i = request(Some(9), Some(31));
    i.query.extend([
        ("include_candidate".into(), "false".into()),
        ("q".into(), " 蓝色 ".into()),
        ("scope".into(), "project".into()),
    ]);
    let expected = rows(&c, LIST, params![false, 31, "project", 9, "蓝色"]).unwrap();
    assert!(memory(&c, &i).unwrap() == V::Array(expected));
}

#[test]
fn seek_with_index_and_fallback_without_ddl() {
    let c = fixture();
    for (session, sql) in [(None, PROJECT_LIST), (Some(31), PROJECT_SESSION_LIST)] {
        assert_eq!(plan(&c, Some(9), session).unwrap(), sql);
        let mut stmt = c.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let plans = stmt
            .query_map(
                params![true, session, None::<String>, 9, None::<String>],
                |r| r.get::<_, String>(3),
            )
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        println!("MEMORY_PLAN={plans:?}");
        assert!(
            plans
                .iter()
                .any(|s| s.contains("SEARCH memory_entries USING INDEX ix_memory_entries_project"))
        );
    }
    let before = memory(&c, &request(Some(9), None)).unwrap();
    for definition in [
        "ON memory_entries(session_id, project_id)",
        "ON memory_entries(project_id)",
        "ON memory_entries(project_id, session_id COLLATE NOCASE)",
        "ON memory_entries(project_id, session_id) WHERE project_id=9",
    ] {
        c.execute_batch(&format!("DROP INDEX ix_memory_entries_project; CREATE INDEX ix_memory_entries_project {definition};")).unwrap();
        assert_eq!(plan(&c, Some(9), Some(31)).unwrap(), LIST);
    }
    c.execute_batch("DROP INDEX ix_memory_entries_project; PRAGMA query_only=ON;")
        .unwrap();
    assert_eq!(plan(&c, Some(9), None).unwrap(), LIST);
    assert!(before == memory(&c, &request(Some(9), None)).unwrap());
    assert_eq!(
        c.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert_eq!(
        c.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| r
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        0
    );
}
