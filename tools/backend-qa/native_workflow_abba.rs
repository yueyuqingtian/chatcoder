// 仅在 bench-native-workflow.ps1 的独立副本中运行。旧实现按固定 SHA 校验。
#[path = "workflow_before.rs"]
mod before;

#[test]
fn benchmark_workflow_abba() {
    use ring::digest::{SHA256, digest};
    use std::time::Instant;
    let c = fixture();
    c.execute_batch(r#"
        WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<250)
        INSERT INTO workflow_nodes(run_id,node_key,title,kind,task,status,attempt_no,rework_round,token_used,updated_seq)
        SELECT 3+n%2,'n-'||n,'测试节点','execute',hex(zeroblob(2048)),'done',1,0,0,1 FROM seq;
        PRAGMA query_only=ON;
    "#).unwrap();
    let mut data = Vec::new();
    for (name, path, id) in [
        ("paused", "/api/workflows/{program_id}", 1),
        ("empty", "/api/workflows/{program_id}", 2),
        ("events", EVENT_PATH, 1),
        ("caught", EVENT_PATH, 1),
        ("attempts", ATTEMPTS, 1),
    ] {
        let mut i = request(path, id);
        if name == "caught" {
            i.query.insert("after_seq".into(), "512".into());
        }
        let bytes = serde_json::to_vec(&before::handle(&c, &i).unwrap()).unwrap();
        let checksum = digest(&SHA256, &bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let mut timings = Vec::new();
        for side in ['A', 'B', 'B', 'A'] {
            let f = if side == 'A' { before::handle } else { handle };
            assert!(serde_json::to_vec(&f(&c, &i).unwrap()).unwrap() == bytes);
            let mut times = Vec::new();
            for _ in 0..30 {
                let start = Instant::now();
                let body = serde_json::to_vec(&f(&c, &i).unwrap()).unwrap();
                let elapsed = start.elapsed().as_micros();
                assert!(body == bytes);
                times.push(elapsed);
            }
            times.sort_unstable();
            timings.push(json!({"version":side, "rounds":times.len(), "p50_us":(times[14]+times[15]) as f64/2.,
                                "p95_us":times[28],"samples_us":times}));
        }
        data.push(
            json!({"case":name,"response_bytes":bytes.len(),"sha256":checksum,"timings":timings}),
        );
    }
    println!("WORKFLOW_ABBA={}", json!(data));
}
