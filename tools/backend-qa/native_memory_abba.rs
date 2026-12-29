// 仅在 bench-native-workflow.ps1 的独立副本中运行。旧实现按固定 SHA 校验。
#[path = "memory_before.rs"]
mod before;

#[test]
fn benchmark_memory_abba() {
    use ring::digest::{SHA256, digest};
    use std::time::Instant;
    let c = fixture();
    c.execute_batch("PRAGMA query_only=ON;").unwrap();
    let mut data = Vec::new();
    for (name, pid, sid) in [
        ("sparse", Some(9), None),
        ("combined", Some(1), Some(31)),
        ("miss", Some(65), None),
        ("dense", Some(1), None),
        ("default", None, None),
    ] {
        let i = request(pid, sid);
        let bytes = serde_json::to_vec(&before::memory(&c, &i).unwrap()).unwrap();
        let checksum = digest(&SHA256, &bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let mut timings = Vec::new();
        for side in ['A', 'B', 'B', 'A'] {
            let f = if side == 'A' { before::memory } else { memory };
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
    println!("MEMORY_ABBA={}", json!(data));
}
