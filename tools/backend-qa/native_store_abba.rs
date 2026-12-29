// Warm in-process A/B/B/A. Same SQLite snapshot and same bind values.
#[path = "store_before.rs"]
mod before;

#[test]
fn benchmark_projection_abba() {
    use ring::digest::{SHA256, digest};
    use std::time::Instant;
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch(
        "CREATE TABLE body(id INTEGER PRIMARY KEY,title TEXT,doc TEXT);
        WITH RECURSIVE n(i) AS(VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<512)
        INSERT INTO body SELECT i,'路径-'||i,json_object('text',hex(zeroblob(24))) FROM n;
        PRAGMA query_only=ON",
    )
    .unwrap();
    let wide = r#"SELECT id,title,0 AS "checked#bool",1 AS "visible#bool",doc AS "data#json",id%3 AS kind,
      NULL AS note, id+3 AS position, id+7 AS sid, doc AS evidence, id AS sub, title AS description, id AS rid,
      NULL AS extra, 3.25 AS ratio, '2026-12-17' AS created_at, 'idle' AS status, title AS alias, 5 AS warnings,
      0 AS "closed#bool", NULL AS parent, id+1 AS flow, 'unknown' AS placeholder, id*123 AS run FROM body WHERE id<=?"#;
    let basic = "SELECT id,title FROM body WHERE id<=?";
    let nested = r#"SELECT id,doc AS "body#json",json_object('note',doc,'items',json_array(1,2,NULL)) AS "extra#json" FROM body WHERE id<=?"#;
    let mut cases = Vec::new();
    for (name, sql, limit) in [
        ("zero", wide, 0),
        ("one", wide, 1),
        ("wide", wide, 256),
        ("compact", basic, 512),
        ("nested", nested, 128),
    ] {
        let bytes = serde_json::to_vec(&before::rows(&c, sql, [limit]).unwrap()).unwrap();
        let sha = digest(&SHA256, &bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let mut timings = Vec::new();
        for side in ['A', 'B', 'B', 'A'] {
            let run = || {
                let output = if side == 'A' {
                    before::rows(&c, sql, [limit])
                } else {
                    rows(&c, sql, [limit])
                };
                serde_json::to_vec(&output.unwrap()).unwrap()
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
    println!("STORE_ABBA={}", json!(cases));
}
