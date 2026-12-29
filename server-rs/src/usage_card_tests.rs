//! Historical dates and model attribution; synthetic usage only.
use super::*;
fn fixture() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;")
        .unwrap();
    for source in [crate::store::BASE, crate::store::INDEXES, crate::store::HOT] {
        c.execute_batch(source).unwrap();
    }
    c.execute_batch(r#"
    INSERT INTO providers(id,name,api_format,is_active,proxy_mode,credential_strategy)
        VALUES(1,'catalog','offline',1,'none','single');
    INSERT INTO models(id,name,provider_id,intelligence_level,source_type,is_active,is_multimodal,api_format)
        VALUES(2,'stored-model',1,0,'offline',1,0,'offline');
    INSERT INTO usage_records(id,session_id,turn_id,agent_id,model_id,model_name,provider_name,prompt_tokens,completion_tokens,first_token_ms,gen_ms,created_at)
        VALUES(1,1,1,1,2,NULL,NULL,12,200,NULL,NULL,'2024-02-29 00:00:00.000000'),
              (2,2,1,1,10,'old','old',10,250,5,3000,'2024-02-29 00:00:00.000000'),
              (3,1,1,1,10,'new','new',10,300,6,3000,'2024-02-29 00:00:00.000000'),
              (4,1,1,1,NULL,'2','named',1,300,NULL,NULL,'2024-02-29 00:00:00.100000'),
              (5,1,2,1,NULL,NULL,NULL,NULL,50,NULL,NULL,'2024-02-29 00:00:00.999999'),
              (6,1,3,2,2,'x','offset',1,1,NULL,NULL,'2024-03-01T02:15:00+05:45'),
              (7,1,3,NULL,2,'y','offset',1,1,NULL,NULL,'2024-02-28T23:59:59.999999-03:30'),
              (8,1,NULL,NULL,2,'z','other',0,20,NULL,NULL,'2023-01-12 15:28:59'),
              (9,1,8,NULL,2,'bad','bad',1,1,NULL,NULL,'invalid stamp');
    "#).unwrap();
    c
}
const STATS: &str = "/api/usage/stats";
const RECORDS: &str = "/api/usage/records";
fn request(route: &'static str, pairs: &[(&str, &str)]) -> Input {
    let mut query = std::collections::HashMap::from([
        ("start".into(), "2024-02-25".into()),
        ("end".into(), "2024-03-04".into()),
    ]);
    query.extend(
        pairs
            .iter()
            .map(|&(k, v)| (String::from(k), String::from(v))),
    );
    Input {
        route,
        method: "GET".into(),
        body: V::Null,
        ids: Default::default(),
        query,
    }
}
#[test]
fn dates_checked_without_normalization() {
    for value in [
        "2024-02-29 23:59:59.999999",
        "2099-12-31 23:59:59",
        "1999-01-31 00:01:02.000001",
    ] {
        let dt = NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S%.f").unwrap();
        assert_eq!(stored_stamp(value.as_bytes()), Some(dt));
        for i in 0..value.len() {
            let mut s = value.as_bytes().to_vec();
            for bad in [b'/', b':', 0, 255, b'z'] {
                if value.as_bytes()[i] == bad {
                    continue;
                }
                s[i] = bad;
                assert!(stored_stamp(&s).is_none(), "{i} {bad}");
            }
        }
    }
    assert_eq!(stored_stamp(b"2023-02-29 23:59:59"), None);
    assert_eq!(stored_stamp(b"2024-02-29 23:59:60"), None);
    assert_eq!(
        stamp("2024-03-01T02:15:00+05:45"),
        stamp("2024-02-29 20:30:00")
    );
}
#[test]
fn identities_and_order_preserve_history() {
    let c = fixture();
    let v = handle(&c, &request(STATS, &[])).unwrap();
    assert_eq!(v["total"]["calls"], 7);
    let groups = v["by_model"].as_array().unwrap();
    assert_eq!(groups.len(), 4);
    assert_eq!(groups[0]["key"], "10");
    assert_eq!(groups[0]["model"], "new");
    assert_eq!(groups[0]["provider_name"], "new");
    assert_eq!(groups[0]["total"], 570);
    assert!(groups.iter().any(|g| g["key"] == "name::2"));
    assert!(groups.iter().any(|g| g["key"] == "2"));
    assert!(groups.iter().any(|g| g["key"] == "name::未知模型"));
    assert_eq!(v["daily_by_model"][0]["key"], "10");
    let s = handle(&c, &request(STATS, &[("provider", "catalog")])).unwrap();
    assert_eq!(s["total"]["calls"], 1);
    assert_eq!(s["by_model"][0]["model"], "stored-model");
    let r = handle(&c, &request(RECORDS, &[("provider", "catalog")])).unwrap();
    assert_eq!(r["total"], 1);
    assert_eq!(r["items"][0]["id"], 1);
    let t = handle(
        &c,
        &request(STATS, &[("start", "2024-02-29"), ("end", "2024-02-29")]),
    )
    .unwrap();
    assert_eq!(t["hourly"].as_array().unwrap().len(), 24);
    assert_eq!(t["daily_all"], v["daily_all"]);
}
