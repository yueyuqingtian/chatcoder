//! 纯 Rust，独立内存 SQLite；不读取任何账户、配置、历史库或外部工作区。
use super::*;

fn fixture() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;")
        .unwrap();
    c.execute_batch(include_str!("../sql/tables.sql")).unwrap();
    c.execute_batch(include_str!("../sql/indexes.sql")).unwrap();
    c.execute_batch(r#"
        INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
        VALUES(1,'idle',0,'default',0,'none',0),(2,'idle',0,'default',0,'none',0);
        INSERT INTO workflow_runs(id,session_id,parent_run_id,kind,package_key,title,goal,rationale,status,
            resume_count,rework_total,token_used,token_budget,workspace,isolation,graph_json,plan_rev,last_seq)
        VALUES(1,1,NULL,'program',NULL,'root','','','paused',0,0,0,709381,'','shared',
               '{"flows":[{"key":"a","nodes":[{"key":"two"},{"key":"one"}]}]}',1,512),
              (2,2,NULL,'program',NULL,'empty','','','draft',0,0,0,13,'','shared',NULL,1,0),
              (3,1,1,'flow','a','first','','','running',0,0,0,13,'','shared',NULL,1,0),
              (4,1,1,'flow','b','second','','','running',0,0,0,13,'','shared',NULL,1,0);
        INSERT INTO workflow_nodes(id,run_id,node_key,title,kind,task,status,attempt_no,rework_round,token_used,updated_seq)
        VALUES(1,3,'three','','review','','done',1,0,0,0),
              (2,4,'late','','review','','skipped',1,0,0,0),
              (3,3,'one','','check','','done',1,0,0,0),
              (4,3,'two','','check','','waiting_human',0,0,0,0),
              (5,3,'four','','check','','waiting_human',0,0,0,0),
              (6,4,'early','','execute','','running',0,0,0,0);
        INSERT INTO workflow_attempts(id,node_id,attempt_no,mode,status)
        VALUES(10,3,4,'manual','failed'),(11,3,1,'fresh','done');
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<512)
        INSERT INTO workflow_events(run_id,seq,type,payload_json,created_at)
        SELECT 1,n,'fixture',CASE WHEN n=2 THEN 'null' ELSE json_object('seq',n) END,'2026-12-16 12:01:01' FROM seq;
        UPDATE workflow_runs SET fingerprint_json=json_object('unused',hex(zeroblob(524288))) WHERE id=1;
    "#).unwrap();
    c
}

fn request(route: &'static str, id: i64) -> Input {
    Input {
        route,
        method: "GET".into(),
        ids: HashMap::from([
            ("program_id".into(), id.to_string()),
            ("flow_key".into(), "a".into()),
            ("node_key".into(), "one".into()),
        ]),
        query: HashMap::new(),
        body: V::Null,
    }
}

const ATTEMPTS: &str = "/api/workflows/{program_id}/nodes/{flow_key}/{node_key}/attempts";
const EVENT_PATH: &str = "/api/workflows/{program_id}/events";

#[test]
fn wrong_flow_owner_cannot_leak_through_summary_detail_or_attempts() {
    let c = fixture();
    c.execute("UPDATE workflow_runs SET session_id=2 WHERE id=3", []).unwrap();
    assert_eq!(snapshot(&c, 1).unwrap_err().0, 409);
    assert_eq!(handle(&c, &request(ATTEMPTS, 1)).unwrap_err().0, 409);
    assert_eq!(list(&c, 1).unwrap()[0]["progress"], json!({"done":1,"total":2}));
    assert_eq!(snapshot(&c, 2).unwrap()["flows"], json!([]));
}

#[test]
fn public_graph_and_ordered_nodes() {
    let c = fixture();
    let snapshot1 = snapshot(&c, 1).unwrap();
    let root = &snapshot1["run"];
    assert_eq!(root["graph"]["flows"][0]["key"], "a");
    assert!(root.get("fingerprint_json").is_none());
    assert_eq!(root["token_budget"], budget());
    assert_eq!(snapshot1["flows"][0]["run"]["token_budget"], 0);
    for (index, keys) in [vec!["two", "one", "three", "four"], vec!["late", "early"]]
        .iter()
        .enumerate()
    {
        let nodes = snapshot1["flows"][index]["nodes"].as_array().unwrap();
        assert_eq!(
            &nodes
                .iter()
                .map(|n| n["key"].as_str().unwrap())
                .collect::<Vec<_>>(),
            keys
        );
    }
    assert_eq!(snapshot(&c, 2).unwrap()["flows"], json!([]));
    assert_eq!(snapshot(&c, 3).unwrap_err().0, 404);
    assert_eq!(
        list(&c, 1).unwrap()[0]["progress"],
        json!({"done":3,"total":6})
    );
    assert_eq!(
        list(&c, 2).unwrap()[0]["progress"],
        json!({"done":0,"total":0})
    );
}

#[test]
fn events_distinguish_unknown_from_caught_up() {
    let c = fixture();
    let mut cursor = request(EVENT_PATH, 1);
    let body = handle(&c, &cursor).unwrap();
    assert_eq!(body.as_array().unwrap().len(), 200);
    assert_eq!(body[1]["payload"], json!({}));
    for (after, expected_last) in [(0, 200), (200, 400), (400, 512), (511, 512)] {
        cursor.query.insert("after_seq".into(), after.to_string());
        let result = handle(&c, &cursor).unwrap();
        let seq = result
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["seq"].as_i64().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(seq, (after + 1..=expected_last).collect::<Vec<_>>());
    }
    assert_eq!(page(&c, 1, 512).unwrap(), json!([]));
    assert_eq!(page(&c, 2, 0).unwrap(), json!([]));
    for id in [3, 999] {
        assert_eq!(page(&c, id, 0).unwrap_err().0, 404);
    }
}

#[test]
fn attempts_never_choose_an_ambiguous_flow() {
    let c = fixture();
    let mut input = request(ATTEMPTS, 1);
    let attempts = handle(&c, &input).unwrap();
    assert_eq!(attempts[0]["attempt_no"], 4);
    assert_eq!(attempts[1]["attempt_no"], 1);
    input.ids.insert("node_key".into(), "two".into());
    assert_eq!(handle(&c, &input).unwrap(), json!([]));
    assert_eq!(
        node_id(&c, 2, "absent", "none").unwrap_err().1["message"],
        "节点不存在"
    );
    assert_eq!(
        node_id(&c, 3, "a", "one").unwrap_err().1["message"],
        "工作流不存在"
    );
    c.execute("UPDATE workflow_runs SET package_key='a' WHERE id=4", [])
        .unwrap();
    assert_eq!(handle(&c, &input).unwrap_err().0, 409);
}

#[test]
fn event_and_node_reads_use_existing_indexes() {
    let c = fixture();
    for (sql, params, expected) in [
        (NODES, vec![1], "ix_workflow_nodes_run_id"),
        (EVENTS, vec![1, 201], "workflow_events"),
    ] {
        let mut q = c.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let rows = q
            .query_map(rusqlite::params_from_iter(params), |r| {
                r.get::<_, String>(3)
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert!(
            rows.iter()
                .any(|s| s.contains("SEARCH") && s.contains(expected)),
            "{rows:?}"
        );
        assert!(!rows.iter().any(|s| s.contains("TEMP B-TREE")), "{rows:?}");
        println!("EXPLAIN {rows:?}");
    }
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

#[test]
fn readonly_review_needs_the_exact_final_attempt_and_does_not_change_output() {
    let c=fixture();
    let program="/api/workflows/{program_id}";
    let detail=|| {
        let s=handle(&c,&request(program,1)).unwrap();
        s["flows"][0]["nodes"].as_array().unwrap().iter().find(|n|n["id"]==1).unwrap().clone()
    };
    let mut thread=request("/api/sessions/{session_id}/threads",1);
    thread.ids.insert("session_id".into(),"1".into());
    let brief=||crate::threads::list(&c,&thread).unwrap()[0]["workflow"].clone();
    assert!(detail().get("review_observation").is_none());
    c.execute_batch(r#"INSERT INTO agents(id,kind,name,session_id,workflow_node_id,subagent_mode,status)
        VALUES(7,'sub','review',1,1,'readonly','done');
        UPDATE workflow_nodes SET agent_id=7,output_json='{"summary":"unchanged"}' WHERE id=1;
        INSERT INTO workflow_attempts(id,node_id,attempt_no,mode,agent_id,status) VALUES(15,1,1,'fresh',7,'done');"#).unwrap();
    let text=r#"{"decision":"escalate","summary":"fixture"}"#;
    let mark=review::record([1,1,3,1,7,15,1,2],text);
    c.execute("INSERT INTO workflow_messages(attempt_id,seq,kind,payload_json) VALUES(15,2,'answer',?)",
        [json!({"content":text,"native_review_v1":mark})]).unwrap();
    let n=detail();let b=brief();
    assert_eq!(n["review_observation"]["decision"],"escalate");
    assert_eq!(b["review_observation"],n["review_observation"]);
    assert_eq!(n["output"],json!({"summary":"unchanged"}));
    assert!(n["verdict"].is_null());
    assert_eq!(b["verdict"],"");
    assert_eq!(n["status"],"done");
    c.execute_batch("UPDATE agents SET session_id=2 WHERE id=7;").unwrap();
    assert!(detail().get("review_observation").is_none());
    c.execute_batch("UPDATE agents SET session_id=1 WHERE id=7;
        INSERT INTO workflow_messages(attempt_id,seq,kind,payload_json) VALUES(15,3,'note','{}');").unwrap();
    assert!(brief().get("review_observation").is_none());
    c.execute_batch("DELETE FROM workflow_messages WHERE seq=3;
        INSERT INTO workflow_attempts(id,node_id,attempt_no,mode,agent_id,status) VALUES(16,1,2,'fresh',7,'failed');").unwrap();
    assert!(detail().get("review_observation").is_none());
    assert!(brief().get("review_observation").is_none());
}
