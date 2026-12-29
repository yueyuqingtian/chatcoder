//! Reuse an exact aggregate only while reading the same snapshot.
use super::*;

fn fixture(n: i64) -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;")
        .unwrap();
    for ddl in [crate::store::BASE, crate::store::INDEXES, crate::store::HOT] {
        c.execute_batch(ddl).unwrap();
    }
    c.execute_batch("INSERT INTO providers(id,name,api_format,is_active,proxy_mode,credential_strategy)
       VALUES(1,'fallback','offline',1,'none','single');
       INSERT INTO models(id,name,provider_id,intelligence_level,source_type,is_active,is_multimodal,api_format)
       VALUES(1,'first',1,0,'offline',1,0,'offline');").unwrap();
    c.execute("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<?)
        INSERT INTO usage_records(id,session_id,turn_id,agent_id,model_id,provider_name,prompt_tokens,completion_tokens,first_token_ms,gen_ms,created_at)
        SELECT n,1,1+n/7,n%2,1,CASE WHEN n%5=0 THEN NULL ELSE 'store' END,
               18,125,20,500,'2024-02-29 12:00:00.000000' FROM seq",[n]).unwrap();
    c.execute_batch("PRAGMA query_only=ON;").unwrap();
    c
}

fn ask(page: i64, size: i64, filter: &str) -> Input {
    Input {
        route: "/api/usage/records",
        method: "GET".into(),
        ids: Default::default(),
        body: V::Null,
        query: std::collections::HashMap::from([
            ("page".into(), page.to_string()),
            ("page_size".into(), size.to_string()),
            ("start".into(), "2024-02-25".into()),
            ("end".into(), "2024-03-04".into()),
            ("provider".into(), filter.to_owned()),
        ]),
    }
}
#[test]
fn exact_end_and_latest_tie_preserve_order_and_summary() {
    let c = fixture(100);
    let db = c.unchecked_transaction().unwrap();
    let all = handle(&*db, &ask(1, 100, "")).unwrap();
    let last = handle(&*db, &ask(5, 20, "")).unwrap();
    assert_eq!(last["items"][0]["id"], 20);
    assert_eq!(last["items"][19]["id"], 1);
    assert_eq!(all["summary"]["speed_calls"], 100);
    let empty = handle(&*db, &ask(6, 20, "")).unwrap();
    assert_eq!(empty["summary"], all["summary"]);
    assert_eq!(empty["page"], 6);
    assert_eq!(empty["pages"], 5);
    assert_eq!(empty["total"], 100);
    assert_eq!(empty["items"], json!([]));
}
#[test]
fn filtered_page_clamps_empty_and_large_offsets() {
    let c = fixture(101);
    let db = c.unchecked_transaction().unwrap();
    {
        let conn = &*db;
        let first = handle(conn, &ask(-1, 0, " fallback ")).unwrap();
        assert_eq!(first["page_size"], 20);
        assert_eq!(first["page"], 1);
        assert_eq!(first["items"][0]["id"], 100);
        let too_large = handle(conn, &ask(i64::MAX, 200, "fallback")).unwrap();
        assert_eq!(too_large["total"], 20);
        assert_eq!(too_large["page_size"], 100);
        assert_eq!(too_large["page"], i64::MAX);
        assert_eq!(too_large["items"], json!([]));
        assert_eq!(too_large["summary"], first["summary"]);
        let missing = handle(conn, &ask(1, -7, "not-present")).unwrap();
        assert_eq!(missing["pages"], 1);
        assert_eq!(missing["page_size"], 1);
        assert_eq!(missing["total"], 0);
        assert_eq!(missing["summary"]["avg_speed"], V::Null);
        assert_eq!(missing["items"], json!([]));
        let edge = handle(conn, &ask(5, 20, "store")).unwrap();
        assert_eq!(edge["items"].as_array().unwrap().len(), 1);
        assert_eq!(edge["items"][0]["id"], 1);
    }
}
