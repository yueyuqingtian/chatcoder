// Only the isolated lane compiles this pinned reference.
#[path = "usageedge_before.rs"]
mod before;
#[test]
fn edges_match_baseline() {
    let c = fixture(101);
    let db = c.unchecked_transaction().unwrap();
    let mut n = 0;
    for page in [-1, 0, 1, 2, 3, 5, 6, 101, 102, i64::MAX] {
        for size in [-1, 0, 1, 20, 80, 100, 101, i64::MAX] {
            for f in ["", "store", "fallback", "unknown", " fallback "] {
                let i = ask(page, size, f);
                let bytes = |r: Result| serde_json::to_vec(&r.unwrap()).unwrap();
                let original = bytes(before::handle(&db, &i));
                assert_eq!(original, bytes(handle(&db, &i)));
                n += 1;
            }
        }
    }
    println!("USAGEEDGE_PARITY={n}");
}
#[test]
fn usageedge_abba() {
    use ring::digest::{SHA256, digest};
    use std::time::Instant;
    let c = fixture(8192);
    let db = c.unchecked_transaction().unwrap();
    let plan = rows(
        &db,
        &format!(
            "EXPLAIN QUERY PLAN SELECT u.id FROM usage_records u {PERIOD} {PROVIDER}
        ORDER BY u.created_at DESC,u.id DESC LIMIT ?4 OFFSET ?5"
        ),
        params!["2024-02-01", "2024-03-06", "fallback", 20, 9000],
    )
    .unwrap();
    println!("USAGEEDGE_SKIPPED_PLAN={}", json!(plan));
    let mut cases = vec![];
    for (name, i) in [
        ("empty_filter", ask(1, 20, "none")),
        ("out_of_range", ask(121, 100, "")),
        ("out_by_provider", ask(i64::MAX, 100, "fallback")),
        ("last_partial", ask(82, 100, "")),
        ("first", ask(1, 20, "")),
        ("provider", ask(2, 20, "fallback")),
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
    println!("USAGEEDGE_ABBA={}", json!(cases));
}
