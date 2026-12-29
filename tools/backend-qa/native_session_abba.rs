// 仅在 bench-native-workflow.ps1 的独立副本中运行。旧实现按固定 SHA 校验。
#[path = "session_before.rs"]
mod before;

#[test]
fn benchmark_session_abba() {
    use ring::digest::{SHA256, digest};
    use std::time::Instant;
    let c = fixture();
    for project in [None, Some("1"), Some("2"), Some("99")] {
        for route in [LIST, SUB, SIDE, ONE] {
            for archived in ["false", "true"] {
                for only in ["false", "true"] {
                    let mut i = request(
                        route,
                        &[("include_archived", archived), ("archived_only", only)],
                    );
                    if let Some(project) = project {
                        i.query.insert("project_id".into(), project.into());
                    }
                    let a = before::handle(&c, &i).unwrap();
                    let b = handle(&c, &i).unwrap();
                    assert!(
                        serde_json::to_vec(&a).unwrap() == serde_json::to_vec(&b).unwrap(),
                        "scope not equal"
                    );
                }
            }
        }
    }
    println!("PARITY_SCOPES=64");
    c.execute_batch(r#"
       WITH RECURSIVE seq(n) AS (VALUES(12) UNION ALL SELECT n+1 FROM seq WHERE n<16395)
       INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,updated_at)
       SELECT n,CASE WHEN n%257=0 THEN 1 ELSE 2 END,'title-'||n,CASE WHEN n%7=0 THEN 'archived' ELSE 'idle' END,0,'default',0,'none',0,'2026-05-12' FROM seq;
       INSERT INTO workflow_runs(session_id,parent_run_id,kind,title,goal,rationale,status,resume_count,rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq)
       SELECT 1,NULL,'program','fixture','','',CASE WHEN id%3=0 THEN 'draft' ELSE 'done' END,0,0,0,0,'','shared',1,0
       FROM sessions WHERE id<512;
       PRAGMA query_only=ON;
    "#).unwrap();
    let mut data = Vec::new();
    for (name, i) in [
        ("project", request(LIST, &[("project_id", "1")])),
        (
            "archived",
            request(LIST, &[("project_id", "1"), ("archived_only", "true")]),
        ),
        ("missing", request(LIST, &[("project_id", "99999")])),
        ("sub", request(SUB, &[("project_id", "1")])),
        ("detail", request(ONE, &[])),
    ] {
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
    println!("SESSION_ABBA={}", json!(data));
}
