//! In-memory SQLite only. No access to user files or rollback actions.
use super::*;

fn fixture() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;")
        .unwrap();
    c.execute_batch(include_str!("../sql/tables.sql")).unwrap();
    c.execute_batch(include_str!("../sql/indexes.sql")).unwrap();
    c.execute_batch(r#"
      INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,worktree_path)
        VALUES(1,'idle',0,'default',0,'none',0,'?invalid-test-only?'),
              (2,'idle',0,'default',0,'none',0,'?another-test-only?');
      INSERT INTO turn_snapshots(session_id,turn_id,rolled_back) VALUES(1,1,0),(1,2,0),(1,3,0),(1,4,0);
      INSERT INTO messages(id,session_id,sender_type,msg_type,content,token_usage,deleted)
        VALUES(101,1,'user','text','{"goal_continuation":true}',0,0),
              (102,1,'user','text','{"goal_continuation":1}',0,0),
              (103,2,'user','text','{"goal_continuation":true}',0,0);
      INSERT INTO turns(id,session_id,user_message_id,status,token_usage)
        VALUES(2,1,101,'done',0),(3,1,102,'done',0),(4,2,103,'done',0);
      INSERT INTO file_reviews(turn_id,path,reviewed) VALUES(2,'src/c.rs',1);
      INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content,call_key)
        VALUES(1,1,'fixture','./Src\A.rs','modify',0,'before-A','middle-1','c1'),
              (1,1,'fixture','./other/a.rs','modify',0,'before-B','after-B','c1'),
              (1,1,'fixture','src/b.rs','modify',0,'before-C','after-C',NULL),
              (1,1,'fixture','src/c.rs','modify',0,'before-D','after-D','x'),
              (1,2,'fixture','src/a.rs','modify',0,'middle-1','middle-2','c2'),
              (1,1,'fixture','src//a.rs','modify',0,'middle-2','middle-3','c3'),
              (1,2,'fixture','src/a.rs','modify',0,'middle-3','after-A','c4'),
              (1,3,'fixture','src/a.rs','modify',0,'before-X','bad-nonbool','x'),
              (2,4,'fixture','src/a.rs','modify',0,'before-Y','bad-wrong-parent','x'),
              (2,2,'fixture','src/a.rs','modify',0,'before-Z','bad-wrong-session','x');
    "#).unwrap();
    c
}
const DETAILS: &str = "/api/turns/{turn_id}/changes/diff";
const CHANGES: &str = "/api/turns/{turn_id}/changes";
fn request(turn: i64, path: &str, extras: &[(&str, &str)]) -> Input {
    let mut i = Input {
        route: if path.is_empty() { CHANGES } else { DETAILS },
        method: "GET".into(),
        ids: std::collections::HashMap::from([("turn_id".into(), turn.to_string())]),
        query: std::collections::HashMap::new(),
        body: V::Null,
    };
    if !path.is_empty() {
        i.query.insert("path".into(), path.into());
        i.query.insert("full_file".into(), "true".into());
    }
    for &(k, v) in extras {
        i.query.insert(k.into(), v.into());
    }
    i
}
fn projection(c: &Connection, i: &Input) -> Result {
    if i.route == DETAILS {
        detail(collect(c, i, true)?, i)
    } else {
        list(collect(c, i, false)?)
    }
}

#[test]
fn matches_aliases_calls_and_continuation_without_reordering() {
    let c = fixture();
    c.execute_batch("PRAGMA query_only=ON").unwrap();
    let paths = ["./src/a.rs", "SRC\\a.RS", "src//a.rs", "project/src/A.rs"];
    for path in paths {
        let query = request(1, path, &[("turn_ids", "2,3,4,1,88")]);
        let s = collect(&c, &query, true).unwrap();
        assert_eq!(s.records.len(), 5); // a.rs plus the alternate parent; b.rs and c.rs skipped
        let v = detail(s, &query).unwrap();
        assert_eq!(v["before"], "before-A");
        assert_eq!(v["after"], "after-A");
        assert_eq!(v["single_edit"], false);
    }
    let q = request(1, "src/a.rs", &[("turn_ids", "2"), ("call_key", "c2")]);
    let v = projection(&c, &q).unwrap();
    assert_eq!(v["before"], "middle-1");
    assert_eq!(v["after"], "middle-2");
    assert_eq!(v["single_edit"], true);
    assert_eq!(
        projection(&c, &request(1, "src/a.rs", &[("call_key", "none")]))
            .unwrap_err()
            .0,
        404
    );
    assert_eq!(
        projection(&c, &request(1, "unrelated/a.rs", &[]))
            .unwrap_err()
            .0,
        404
    );
    assert_eq!(
        projection(&c, &request(1, "unrelated/b.rs", &[("call_key", "none")])).unwrap()["after"],
        "after-C"
    );
    assert_eq!(
        projection(&c, &request(1, "c.rs", &[])).unwrap()["after"],
        "after-D"
    );
    assert_eq!(
        projection(&c, &request(1, "missing.rs", &[]))
            .unwrap_err()
            .0,
        404
    );
    let rows = projection(&c, &request(1, "", &[("turn_ids", "2,3,4")])).unwrap();
    assert_eq!(
        rows.as_array().unwrap().len(),
        if cfg!(windows) { 4 } else { 5 }
    );
    assert!(
        rows.as_array()
            .unwrap()
            .iter()
            .any(|r| r["path"] == "src/c.rs" && r["reviewed"] == true)
    );
}

#[test]
fn unrelated_records_still_count_against_the_full_turn_budget() {
    let c = fixture();
    c.execute_batch("INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content)
        VALUES(1,1,'fixture','unrelated.rs','modify',0,'X',hex(zeroblob(16777216))); PRAGMA query_only=ON;").unwrap();
    for path in ["src/a.rs", ""] {
        assert_eq!(projection(&c, &request(1, path, &[])).unwrap_err().0, 413);
    }
}
#[test]
fn malformed_text_on_excluded_paths_still_fails() {
    let c = fixture();
    c.execute_batch("UPDATE rollback_writes SET old_content=CAST(X'80' AS TEXT) WHERE path='src/b.rs';PRAGMA query_only=ON").unwrap();
    assert_eq!(
        projection(&c, &request(1, "src/c.rs", &[])).unwrap_err().0,
        500
    );
}

#[test]
fn rowid_plan_uses_original_indexes_and_no_body_sorter() {
    let c = fixture();
    c.execute_batch("PRAGMA query_only=ON").unwrap();
    for (sql, ids) in [(SINGLE, "1"), (MULTIPLE, "[1,2]")] {
        let mut q = c.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let plan = q
            .query_map(params![1, ids], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
            .join("; ");
        println!("EXPLAIN {ids} {plan}");
        assert!(plan.contains("ix_rollback_writes_session_turn"));
        assert!(!plan.contains("TEMP B-TREE"));
    }
}

#[test]
fn summary_keeps_boundaries_without_intermediate_edits() {
    let c = fixture();
    c.execute_batch(
        r#"
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<96)
      INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content)
      SELECT 1,7,'fixture',CASE WHEN n%2=0 THEN 'src//a.rs' ELSE './src/a.rs' END,
         'modify',n<>3,CASE WHEN n=1 THEN 'before' ELSE hex(zeroblob(32768)) END,
         CASE WHEN n=96 THEN 'after' ELSE hex(zeroblob(32768)) END FROM seq;
      PRAGMA query_only=ON;
    "#,
    )
    .unwrap();
    let s = collect(&c, &request(7, "", &[]), false).unwrap();
    assert!(s.records.is_empty());
    assert_eq!(s.changes.len(), 1);
    let edge = &s.changes["src/a.rs"];
    assert!(!edge.all_binary);
    assert!(edge.last_had_old);
    assert_eq!(edge.first["old_content"], "before");
    assert_eq!(edge.last["new_content"], "after");
    let V::String(last) = &edge.last["new_content"] else {
        panic!("text absent")
    };
    assert!(last.capacity() < 32768);
    assert!(edge.first["new_content"].is_null());
    assert!(edge.last["old_content"].is_null());
    let r = list(s).unwrap();
    assert_eq!(r[0]["action"], "modified");
    assert_eq!(r[0]["additions"], 1);
    assert_eq!(r[0]["deletions"], 1);
}

#[test]
fn malformed_middle_still_rejected() {
    let c = fixture();
    c.execute_batch("UPDATE rollback_writes SET new_content=CAST(X'80' AS TEXT) WHERE call_key='c3'; PRAGMA query_only=ON;").unwrap();
    let e = projection(&c, &request(1, "", &[("turn_ids", "2")])).unwrap_err();
    assert_eq!(e.0, 500);
}

#[test]
fn discarded_middle_of_one_path_still_uses_the_budget() {
    let c = fixture();
    c.execute_batch(
        r#"
      INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content)
        VALUES(1,8,'fixture','a.rs','modify',0,'first','visible'),
              (1,8,'fixture','a.rs','modify',0,'small',hex(zeroblob(16777216))),
              (1,8,'fixture','a.rs','modify',1,'visible','last');
      PRAGMA query_only=ON;
    "#,
    )
    .unwrap();
    for path in ["", "a.rs"] {
        assert_eq!(projection(&c, &request(8, path, &[])).unwrap_err().0, 413);
    }
}
