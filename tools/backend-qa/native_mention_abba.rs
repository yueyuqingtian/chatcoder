// 仅在 bench-native-workflow.ps1 的独立副本中运行。旧实现按固定 SHA 校验。
#[path = "mention_before.rs"]
mod before;

#[test]
fn benchmark_mention_abba() {
    use ring::digest::{SHA256, digest};
    use std::time::Instant;
    let c = fixture();
    for p in [None, Some("1"), Some("2"), Some("3"), Some("99")] {
        for all in ["false", "true"] {
            for archived in ["false", "true"] {
                for query in ["", "1", "2", "3", "child", "中文", "Z"] {
                    let mut i = request(&[
                        ("limit", "2"),
                        ("include_archived", archived),
                        ("all_projects", all),
                        ("query", query),
                    ]);
                    if let Some(project) = p {
                        i.query.insert("project_id".into(), project.into());
                    }
                    for _ in 0..5 {
                        let a = before::candidates(&c, &i).unwrap();
                        let b = candidates(&c, &i).unwrap();
                        assert!(serde_json::to_vec(&a).unwrap() == serde_json::to_vec(&b).unwrap());
                        if let Some(cursor) = a["next_cursor"].as_str() {
                            i.query.insert("cursor".into(), cursor.into());
                        } else {
                            break;
                        }
                    }
                }
            }
        }
    }
    println!("PARITY_SCOPES=140");
    c.execute_batch(r#"
       WITH RECURSIVE seq(n) AS (VALUES(10) UNION ALL SELECT n+1 FROM seq WHERE n<16393)
       INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,updated_at)
        SELECT n,CASE WHEN n%257=0 THEN 1 ELSE 3 END,'plan-'||n,CASE WHEN n%7=0 THEN 'archived' ELSE 'idle' END,0,'default',0,'none',0,'2026-01-01' FROM seq;
       INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted,created_at)
        SELECT id,'user','text',json_object('text',hex(zeroblob(512))),0,0,'2026-02-01' FROM sessions WHERE id>=10;
       PRAGMA query_only=ON;
    "#).unwrap();
    let mut data = Vec::new();
    for (name, i) in [
        ("active", request(&[("project_id", "1")])),
        (
            "needle",
            request(&[("project_id", "1"), ("query", "plan-14")]),
        ),
        ("empty", request(&[("project_id", "99999")])),
        ("dense", request(&[("project_id", "3")])),
        ("global", request(&[("all_projects", "true")])),
    ] {
        let bytes = serde_json::to_vec(&before::candidates(&c, &i).unwrap()).unwrap();
        let checksum = digest(&SHA256, &bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let mut timings = Vec::new();
        for side in ['A', 'B', 'B', 'A'] {
            let f = if side == 'A' {
                before::candidates
            } else {
                candidates
            };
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
    println!("MENTION_ABBA={}", json!(data));
}
