// Only the test lane contains the pinned baseline.
#[path = "usage_before.rs"]
mod before;
#[test]
fn parity_windows() {
    let c = fixture();
    let mut count = 0;
    for route in [STATS, RECORDS] {
        for provider in ["", "catalog", "named", "new", "offset", "none"] {
            for (start, end) in [
                ("2024-02-29", "2024-02-29"),
                ("2024-03-05", "2024-02-28"),
                ("2025-01-03", "2023-01-01"),
                ("2027-01-01", "2027-01-02"),
                ("2024-02-30", "2025-01-01"),
            ] {
                for (page, view) in [("1", "summary"), ("2", "activity"), ("900", "summary")] {
                    let i = request(
                        route,
                        &[
                            ("provider", provider),
                            ("start", start),
                            ("end", end),
                            ("view", view),
                            ("page", page),
                            ("page_size", "2"),
                        ],
                    );
                    let bytes = |r: Result| match r {
                        Ok(v) => (200, serde_json::to_vec(&v).unwrap()),
                        Err(f) => (f.0.as_u16(), serde_json::to_vec(&f.1).unwrap()),
                    };
                    assert_eq!(
                        bytes(before::handle(&c, &i)),
                        bytes(handle(&c, &i)),
                        "{route} {start} {provider}"
                    );
                    count += 1;
                }
            }
        }
    }
    println!("PARITY_SCOPES={count}");
}
#[test]
fn benchmark_usage_abba() {
    use ring::digest::{SHA256, digest};
    use std::time::Instant;
    let c = fixture();
    c.execute_batch(r#"
    WITH RECURSIVE seq(n) AS (VALUES(100) UNION ALL SELECT n+1 FROM seq WHERE n<8291)
    INSERT INTO usage_records(id,session_id,turn_id,agent_id,model_id,model_name,provider_name,prompt_tokens,
         completion_tokens,reasoning_tokens,cached_tokens,first_token_ms,gen_ms,created_at)
      SELECT n,1,1+n/10,n%2,n%19,'model-'||n%19,CASE WHEN n%5=0 THEN 'five' ELSE 'other' END,
         n%1000,n%300,10,20,CASE WHEN n%9=0 THEN NULL ELSE 4 END,830,
         strftime('%Y-%m-%d %H:%M:%S','2024-02-01','+'||(n*330)||' seconds')||printf('.%06d',n) FROM seq;
    PRAGMA query_only=ON;"#).unwrap();
    let db = c.unchecked_transaction().unwrap();
    let all = [("start", "2024-02-01"), ("end", "2024-03-05")];
    let plan=rows(&db,&format!("EXPLAIN QUERY PLAN SELECT u.id FROM usage_records u {PERIOD} ORDER BY u.created_at DESC,u.id DESC LIMIT ?3 OFFSET ?4"),
        params!["2024-02-01","2024-03-06",100,200]).unwrap();
    println!("EXPLAIN PAGE {}", json!(plan));
    let mut cases = vec![];
    for (name, i) in [
        ("month", request(STATS, &all)),
        (
            "day",
            request(STATS, &[("start", "2024-02-27"), ("end", "2024-02-27")]),
        ),
        ("activity", request(STATS, &[("view", "activity")])),
        (
            "page",
            request(RECORDS, &[("page", "3"), ("page_size", "100")]),
        ),
        (
            "filtered",
            request(RECORDS, &[("provider", "five"), ("page_size", "20")]),
        ),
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
    println!("USAGE_ABBA={}", json!(cases));
}
