// Only the test lane contains the pinned baseline.
#[path = "message_before.rs"]
mod before;
#[test]
fn parity_sparse_pages() {
    let c = fixture();
    let db = c.unchecked_transaction().unwrap();
    let mut count = 0;
    for thread in [None, Some("88"), Some("99")] {
        for key in ["before_id", "after_id", "around_id", "turn_id"] {
            for cursor in [
                "0",
                "1",
                "2",
                "5",
                "7",
                "9",
                "10",
                "15",
                "9223372036854775807",
            ] {
                for limit in ["1", "4", "200"] {
                    let mut i = request(PAGE, &[(key, cursor), ("limit", limit)]);
                    if let Some(t) = thread {
                        i.query.insert("thread_id".into(), t.into());
                    }
                    let bytes = |result: Result| match result {
                        Ok(v) => (200, serde_json::to_vec(&v).unwrap()),
                        Err(f) => (f.0.as_u16(), serde_json::to_vec(&f.1).unwrap()),
                    };
                    assert_eq!(
                        bytes(before::handle(&db, &i)),
                        bytes(handle(&db, &i)),
                        "{thread:?} {key} {cursor} {limit}"
                    );
                    count += 1;
                }
            }
        }
    }
    println!("PARITY_SCOPES={count}");
}
#[test]
fn benchmark_message_abba() {
    use ring::digest::{SHA256, digest};
    use std::time::Instant;
    let c = fixture();
    c.execute_batch(r#"
    WITH RECURSIVE seq(n) AS (VALUES(20) UNION ALL SELECT n+1 FROM seq WHERE n<8211)
    INSERT INTO messages(id,session_id,thread_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
      SELECT n,1,CASE WHEN n%31=0 THEN 88 ELSE NULL END,2,CASE n%8 WHEN 0 THEN 'user' ELSE 'agent' END,
            'text',json_object('text','needle '||n||' 中 '||hex(zeroblob(64))),0,n%17=0 FROM seq;
    PRAGMA query_only=ON;"#).unwrap();
    let db = c.unchecked_transaction().unwrap();
    let plan = rows(
        &db,
        &format!(
            "EXPLAIN QUERY PLAN SELECT {FIELDS} {SELECT} AND id BETWEEN ?3 AND ?4 ORDER BY id"
        ),
        params![1, Option::<i64>::None, 650, 950],
    )
    .unwrap();
    println!("EXPLAIN PAGE {}", json!(plan));
    let plan=rows(&db,&format!(r#"EXPLAIN QUERY PLAN SELECT id,turn_id,coalesce(json_extract(content,'$.text'),json_extract(content,'$.output'),'') AS text {SELECT}
        AND id<?3 AND coalesce(json_extract(content,'$.text'),json_extract(content,'$.output'),'') LIKE ?4 ESCAPE '\' ORDER BY id DESC LIMIT ?5"#),
       params![1,Option::<i64>::None,512,"%needle%",101]).unwrap();
    println!("EXPLAIN SEARCH {}", json!(plan));
    let mut cases = vec![];
    for (name, i) in [
        ("latest", request(PAGE, &[])),
        (
            "around",
            request(PAGE, &[("around_id", "4100"), ("limit", "200")]),
        ),
        (
            "side-after",
            request(
                PAGE,
                &[("thread_id", "88"), ("after_id", "4000"), ("limit", "20")],
            ),
        ),
        (
            "search-deep",
            request(SEARCH, &[("before_id", "512"), ("q", "needle")]),
        ),
        ("outline", request(OUTLINE, &[])),
    ] {
        let bytes = serde_json::to_vec(&before::handle(&db, &i).unwrap()).unwrap();
        let sha = digest(&SHA256, &bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let mut timings = vec![];
        for side in ['A', 'B', 'B', 'A'] {
            let run = || {
                serde_json::to_vec(
                    &(if side == 'A' {
                        before::handle(&db, &i)
                    } else {
                        handle(&db, &i)
                    })
                    .unwrap(),
                )
                .unwrap()
            };
            assert!(run() == bytes);
            let mut times = Vec::new();
            for _ in 0..30 {
                let started = Instant::now();
                let out = run();
                times.push(started.elapsed().as_micros());
                assert!(out == bytes);
            }
            times.sort_unstable();
            timings.push(json!({"version":side,"rounds":30,"samples_us":times,
                "p50_us":(times[14]+times[15]) as f64/2.0,"p95_us":times[28]}));
        }
        cases
            .push(json!({"case":name,"response_bytes":bytes.len(),"sha256":sha,"timings":timings}));
    }
    println!("MESSAGE_ABBA={}", json!(cases));
}
