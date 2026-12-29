// Run only in an isolated test lane with a pinned baseline. No filesystem snapshots are read.
#[path = "estimate_before.rs"]
mod before;
#[test]
fn parity_weights() {
    let mut n = 0;
    for value in [
        "",
        "A",
        "XX",
        "xyz",
        "latin",
        "한글㐀",
        "msg!🙂!",
        "a中文b字c",
        "＀￯",
        "abcdeé",
    ] {
        for kind in ["text", "tool_result", "tool_call"] {
            for body in [
                V::Null,
                json!(value),
                json!({"note":value}),
                json!({"tool":value,"args":{},"error":value}),
                json!({"tool":value,"args":{"x":1e18,"a":[value,true]},"output":value}),
                json!({"text":value,"thinking_blocks":[{"signature":value,"data":value,"thinking":"xx"}]}),
                json!({"skill_load_snapshots":[{"name":value,"status":"loaded","fingerprint":"a".repeat(64),"content":value}]}),
            ] {
                assert_eq!(before::estimate(kind, &body), estimate(kind, &body));
                n += 1;
            }
        }
    }
    println!("PARITY_SCOPES={n}");
}
#[test]
fn benchmark_estimate_abba() {
    use ring::digest::{SHA256, digest};
    use std::time::Instant;
    let c = crate::store::Connection::open_in_memory().unwrap();
    c.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;")
        .unwrap();
    for source in [crate::store::BASE, crate::store::INDEXES, crate::store::HOT] {
        c.execute_batch(source).unwrap()
    }
    c.execute_batch(r#"
    INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
        VALUES(1,'idle',0,'default',0,'none',0),(2,'idle',0,'default',0,'none',0),
        (3,'idle',0,'default',0,'none',0),(4,'idle',0,'default',0,'none',0),(5,'idle',0,'default',520,'none',0);
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<256)
    INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
        SELECT 1,'user','text',json_object('text',hex(zeroblob(512))),0,0 FROM seq;
    INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
        SELECT 2,'agent','text',json_object('text','已处理 '||hex(zeroblob(256))||' 条 🙂。'),0,0 FROM messages WHERE session_id=1;
    INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
        SELECT 3,'agent','tool_result',json_object('tool','offline','output',hex(zeroblob(512))),0,0 FROM messages WHERE session_id=1;
    INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
        SELECT 4,'agent','text',json_object('text','abc','skill_load_snapshots',json_array(
             json_object('name','task','status','loaded','fingerprint',hex(zeroblob(32)),'content',hex(zeroblob(4096))))),0,0
        FROM messages WHERE session_id=1 LIMIT 32;
    INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
        SELECT 5,'user','text',content,0,0 FROM messages WHERE session_id=1;
    PRAGMA query_only=ON;"#).unwrap();
    let db = c.unchecked_transaction().unwrap();
    let mut cases = vec![];
    for (name, id) in [
        ("plain", 1),
        ("mixed", 2),
        ("output", 3),
        ("snapshots", 4),
        ("known", 5),
    ] {
        let value = before::usage(&db, id).unwrap();
        assert_eq!(value["message_count"], if id == 4 { 32 } else { 256 });
        assert_eq!(value["source"], if id == 5 { "api_last" } else { "est" });
        let bytes = serde_json::to_vec(&value).unwrap();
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
                        before::usage(&db, id)
                    } else {
                        super::super::usage(&db, id)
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
    println!("ESTIMATE_ABBA={}", json!(cases));
}
