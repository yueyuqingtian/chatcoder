//! 本地内存历史、游标与工具窗口；不以真实项目或资料作为测试输入。
use super::*;
const PAGE: &str = "/api/turns/sessions/{session_id}/messages/page";
const SEARCH: &str = "/api/turns/sessions/{session_id}/messages/search";
const OUTLINE: &str = "/api/turns/sessions/{session_id}/outline";
fn request(route: &'static str, pairs: &[(&str, &str)]) -> Input {
    Input {
        route,
        method: "GET".into(),
        body: V::Null,
        ids: std::collections::HashMap::from([("session_id".into(), "1".into())]),
        query: pairs.iter().map(|&(k, v)| (k.into(), v.into())).collect(),
    }
}
fn fixture() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;")
        .unwrap();
    for source in [crate::store::BASE, crate::store::INDEXES, crate::store::HOT] {
        c.execute_batch(source).unwrap()
    }
    c.execute_batch(r#"
    INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,message_revision)
        VALUES(1,'idle',0,'default',0,'none',0,19),(2,'idle',0,'default',0,'none',0,31);
    INSERT INTO turns(id,session_id,status,user_message_id,token_usage)
        VALUES(1,1,'cancelled',2,0),(2,1,'complete',10,0);
    INSERT INTO messages(id,session_id,thread_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
     VALUES(1,1,NULL,1,'system','text','{"text":"marker"}',0,0),
           (2,1,NULL,1,'user','text','{"text":"引用文件：a\n取消后的文本","refs":[{"kind":"file","value":"a","project_label":"demo"}]}',0,0),
           (3,1,NULL,1,'agent','tool_call','{"call_key":"t1","text":"tool"}',0,0),
           (4,2,NULL,NULL,'user','text','{"text":"hidden-session"}',0,0),
           (5,1,88,1,'user','text','{"text":"thread"}',0,0),
           (6,1,NULL,1,'agent','text','{"text":"deleted"}',0,1),
           (7,1,NULL,1,'agent','tool_result','{"call_key":"t1","output":"file %_ok"}',0,0),
           (10,1,NULL,2,'user','text','{"text":"引用文件：literal\n保留","attachments":[{"filename":"x","size":"12","abs_path":"synthetic/x","path":"x"}]}',0,0),
           (11,1,NULL,2,'user','text','{"text":"hidden","workflow_wakeup":true}',0,0),
           (12,1,NULL,2,'user','text','{"text":"hidden","subagent_wakeup":true}',0,0),
           (13,1,NULL,2,'user','text','{"text":"hidden","goal_continuation":true}',0,0),
           (14,1,NULL,2,'agent','text','{"text":"file XXok"}',0,0);
    "#).unwrap();
    c
}
fn ids(values: &V) -> Vec<i64> {
    values
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_i64().unwrap())
        .collect()
}
#[test]
fn gaps_filters_boundaries_and_context() {
    let c = fixture();
    let db = c.unchecked_transaction().unwrap();
    let r = handle(&db, &request(PAGE, &[("after_id", "3"), ("limit", "2")])).unwrap();
    assert_eq!(ids(&r["items"]), [7, 10]);
    assert_eq!(ids(&r["context"]), [3, 1]);
    assert_eq!(r["boundary_turn_ids"], json!([1, 2]));
    assert_eq!(r["revision"], 19);
    assert_eq!(r["has_before"], true);
    assert_eq!(r["has_after"], true);
    assert_eq!(
        r["items"][1]["content"]["attachments"][0]["abs_path"],
        "synthetic/x"
    );
    let r = handle(&db, &request(PAGE, &[("around_id", "5"), ("limit", "4")])).unwrap();
    assert_eq!(ids(&r["items"]), [2, 3, 7, 10]);
    assert_eq!(ids(&r["context"]), [1]);
    let r = handle(&db, &request(PAGE, &[("thread_id", "88")])).unwrap();
    assert_eq!(ids(&r["items"]), [5]);
    assert_eq!(r["has_after"], false);
    assert_eq!(r["has_before"], false);
    let r = handle(&db, &request(PAGE, &[("after_id", "99")])).unwrap();
    assert_eq!(r["after_id"], 99);
    assert!(r["before_id"].is_null());
    assert_eq!(r["has_before"], false);
    assert_eq!(r["has_after"], false);
    assert_eq!(
        handle(&db, &request(PAGE, &[("turn_id", "2"), ("before_id", "2")]))
            .unwrap_err()
            .0,
        400
    );
    assert_eq!(
        handle(&db, &request(PAGE, &[("turn_id", "99")]))
            .unwrap_err()
            .0,
        404
    );
}
#[test]
fn outline_search_and_utf8_limits() {
    let c = fixture();
    let r = history_outline(&c, &request(OUTLINE, &[])).unwrap();
    assert_eq!(r["revision"], 19);
    assert_eq!(r["items"].as_array().unwrap().len(), 2);
    assert_eq!(r["items"][0]["text"], "取消后的文本");
    assert_eq!(r["items"][0]["refs"][0]["project_label"], "demo");
    assert_eq!(r["items"][1]["text"], "引用文件：literal\n保留");
    assert_eq!(r["items"][1]["attachments"][0]["size"], 12);
    for (q, want) in [
        ("%_ok", vec![7]),
        ("file", vec![14, 7]),
        ("hidden-session", vec![]),
    ] {
        assert_eq!(
            ids(&handle(&c, &request(SEARCH, &[("q", q)])).unwrap()["items"]),
            want
        );
    }
    let r = handle(&c, &request(SEARCH, &[("q", "file"), ("before_id", "14")])).unwrap();
    assert_eq!(ids(&r["items"]), [7]);
    assert_eq!(r["before_id"], 7);
    let large = "中".repeat(360_000);
    c.execute(
        "UPDATE messages SET content=json_object('text',?1) WHERE id=10",
        [&large],
    )
    .unwrap();
    let r = handle(&c, &request(PAGE, &[("after_id", "7")])).unwrap();
    assert_eq!(ids(&r["items"]), [10]);
    assert_eq!(r["items"][0]["content"]["text"], large);
    let r = handle(&c, &request(PAGE, &[("after_id", "3")])).unwrap();
    assert_eq!(ids(&r["items"]), [7]);
    let r = history_outline(&c, &request(OUTLINE, &[])).unwrap();
    assert_eq!(r["items"][1]["text"], "中".repeat(200) + "…");
}
