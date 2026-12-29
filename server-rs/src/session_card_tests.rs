//! Session cards and status priority; synthetic, local SQLite only.
use super::*;
fn read_cards(c: &Connection, i: &Input) -> Result {
    // These fixtures only exercise GETs; they have no managed writer.
    assert_eq!(i.method, "GET");
    super::handle(c, i, &SessionBook::default(), &mut SessionDelta::new(false))
}
fn fixture() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF")
        .unwrap();
    for source in [crate::store::BASE, crate::store::INDEXES, crate::store::HOT] {
        c.execute_batch(source).unwrap();
    }
    c.execute_batch(r#"
    INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
       VALUES(1,'One','offline-1',0,0,0,0),(2,'Two','offline-2',0,0,0,0);
    INSERT INTO sessions(id,project_id,status,side_parent_id,side_kind,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,updated_at)
       VALUES(1,1,'idle',NULL,NULL,0,'default',0,'none',0,'2026-01-05'),
             (2,1,'archived',NULL,NULL,0,'default',0,'none',0,'2026-01-05'),
             (3,1,'idle',1,'sub',0,'default',0,'none',0,'2026-01-05'),
             (4,2,'idle',1,'sub',0,'default',0,'none',0,'2026-01-05'),
             (5,1,'idle',2,'sub',0,'default',0,'none',0,'2026-01-05'),
             (6,1,'idle',1,'side',0,'default',0,'none',0,'2026-01-05'),
             (7,1,'idle',NULL,NULL,1,'default',0,'none',0,'2026-01-01'),
             (8,1,'running',NULL,NULL,0,'default',0,'none',0,'2026-01-05'),
             (9,1,'idle',NULL,NULL,0,'default',0,'none',0,'2026-01-05'),
             (10,2,'idle',NULL,NULL,0,'default',0,'none',0,'2026-01-05'),
             (11,1,'idle',1,'bot',0,'default',0,'none',0,'2026-01-05');
    INSERT INTO workflow_runs(id,session_id,parent_run_id,kind,title,goal,rationale,status,resume_count,rework_total,
        token_used,token_budget,workspace,isolation,plan_rev,last_seq)
      SELECT id,1,NULL,'program','fixture','','',CASE id WHEN 1 THEN 'draft' WHEN 2 THEN 'paused'
        WHEN 3 THEN 'waiting_human' ELSE 'running' END,0,0,0,0,'','shared',1,0 FROM sessions WHERE id<5;
    INSERT INTO turns(session_id,status,token_usage) VALUES(1,'interrupted',0),(1,'awaiting_confirmation',0),(1,'running',0);
    "#).unwrap();
    c
}
const LIST: &str = "/api/sessions";
const SUB: &str = "/api/sessions/subsession-index";
const ONE: &str = "/api/sessions/{session_id}";
const SIDE: &str = "/api/sessions/{session_id}/side-sessions";
fn request(route: &'static str, params: &[(&str, &str)]) -> Input {
    Input {
        route,
        method: "GET".into(),
        body: V::Null,
        ids: std::collections::HashMap::from([("session_id".into(), "1".into())]),
        query: params.iter().map(|&(k, v)| (k.into(), v.into())).collect(),
    }
}
#[test]
fn main_status_priority_and_single_overlay() {
    let c = fixture();
    for (id, status) in [
        (3, json!("attention")),
        (2, json!("paused")),
        (4, json!("running")),
        (1, json!("draft")),
        (0, V::Null),
    ] {
        let main = read_cards(&c, &request(LIST, &[("project_id", "1")])).unwrap();
        let a = &main[1];
        assert_eq!(a["id"], 1);
        assert_eq!(a["workflow_state"], status);
        assert_eq!(a["has_interrupted_turn"], true);
        assert_eq!(a["plan_awaiting"], true);
        assert_eq!(a["plan_awaiting_turn_id"], 2);
        assert_eq!(a["has_running"], true);
        assert_eq!(a["workflow_running"], id > 1);
        let mut detail = read_cards(&c, &request(ONE, &[])).unwrap();
        assert!(detail.get("workflow_state").unwrap().is_null());
        detail["workflow_state"] = status;
        assert_eq!(&detail, a);
        c.execute("UPDATE workflow_runs SET status='done' WHERE id=?", [id])
            .unwrap();
    }
}
#[test]
fn running_turn_card_is_unique_current_and_scoped() {
    let c = fixture();
    let read = |sid: i64, running: bool, expected: V| {
        let list = read_cards(&c, &request(LIST, &[])).unwrap();
        let row = list.as_array().unwrap().iter().find(|r| r["id"] == sid).unwrap();
        assert_eq!(row.get("running_turn_id"), Some(&expected));
        assert_eq!(row["has_running"], running);
        assert_eq!(session(&c, sid).unwrap()["running_turn_id"], expected);
    };
    read(1, true, json!(3));
    read(7, false, V::Null);
    c.execute_batch("INSERT INTO turns(id,session_id,status,token_usage) VALUES
        (4,1,'running',0),(5,7,'running',0),(6,7,'completed',0),(9007199254740992,9,'running',0)").unwrap();
    read(1, true, V::Null);
    read(7, true, json!(5));
    read(9, true, V::Null);
    c.execute("UPDATE turns SET status='completed' WHERE id=3", []).unwrap();
    read(1, true, json!(4));
    c.execute("UPDATE turns SET status='completed' WHERE id=4", []).unwrap();
    read(1, false, V::Null);
    let sql = statement(MAIN_ALL, true);
    assert_eq!(sql.matches("t.status='running'").count(), 2);
    let plan = c.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap()
        .query_map([0,0], |r| r.get::<_,String>(3)).unwrap()
        .collect::<rusqlite::Result<Vec<_>>>().unwrap().join("; ");
    assert!(plan.contains("COVERING INDEX ix_turns_session_status"), "{plan}");
    assert!(!plan.contains("SCAN t "), "{plan}");
}

#[test]
fn stale_ambiguous_and_duplicate_pet_stops_leave_no_extra_receipts() {
    let c = fixture();
    c.execute_batch("INSERT INTO turns(id,session_id,status,token_usage) VALUES(4,7,'running',0),(5,1,'running',0)").unwrap();
    for (sid,tid) in [(1,3),(1,5),(1,4),(7,3)] {
        assert_eq!(reserve_pet_stop(&c,sid,tid).unwrap_err().0,409);
    }
    c.execute("UPDATE turns SET status='completed' WHERE id=3", []).unwrap();
    assert_eq!(reserve_pet_stop(&c,1,3).unwrap_err().0,409);
    reserve_pet_stop(&c,1,5).unwrap();
    assert_eq!(reserve_pet_stop(&c,1,5).unwrap_err().0,409);
    let rows = rows(&c, "SELECT session_id,turn_id,action,detail AS 'detail#json' FROM audit_logs", []).unwrap();
    assert_eq!(rows, vec![json!({"session_id":1,"turn_id":5,"action":"turn.cancel","detail":{"source":"pet"}})]);
}

#[test]
fn active_archived_pinned_ties_and_subsessions() {
    let c = fixture();
    c.execute_batch("PRAGMA query_only=ON").unwrap();
    for (req, expected) in [
        (request(LIST, &[("project_id", "1")]), vec![7, 1, 8, 9]),
        (
            request(LIST, &[("project_id", "1"), ("include_archived", "true")]),
            vec![7, 1, 2, 8, 9],
        ),
        (
            request(
                LIST,
                &[
                    ("project_id", "1"),
                    ("include_archived", "true"),
                    ("archived_only", "true"),
                ],
            ),
            vec![2],
        ),
        (request(LIST, &[]), vec![7, 1, 8, 9, 10]),
        (request(SUB, &[("project_id", "1")]), vec![3]),
        (request(SUB, &[]), vec![3, 4]),
        (request(SIDE, &[]), vec![6]),
    ] {
        let rows = read_cards(&c, &req).unwrap();
        assert_eq!(
            rows.as_array()
                .unwrap()
                .iter()
                .map(|v| v["id"].as_i64().unwrap())
                .collect::<Vec<_>>(),
            expected
        );
    }
}
#[test]
fn project_search_and_skipped_child_sort() {
    let c = fixture();
    for (clause, list) in [(MAIN_PROJECT, true), (CHILD_PROJECT, false),(ARCHIVED_PROJECT,true)] {
        let sql = statement(clause, list);
        let args = if clause==MAIN_PROJECT { vec![1, 0] } else { vec![1] };
        let mut q = c.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let plan = q
            .query_map(rusqlite::params_from_iter(args), |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
            .join("; ");
        println!("EXPLAIN {list} {plan}");
        assert!(plan.contains("ix_sessions_project_status"));
        assert!(plan.matches("USE TEMP B-TREE").count() <= 1);
        if !list {
            assert!(!sql.contains("parent_run_id"));
        }
    }
}
