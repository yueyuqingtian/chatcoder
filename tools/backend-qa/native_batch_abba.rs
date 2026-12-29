// Test-only comparison with a pinned prior encoder.
#[path = "batch_before.rs"]
mod before;
#[test]
fn benchmark_batch_abba() {
    use ring::digest::{SHA256, digest};
    use std::time::Instant;
    let c = local();
    c.execute_batch(r#"
    INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
    VALUES(2,'idle',0,'default',0,'none',0),(3,'idle',0,'default',0,'none',0),
          (4,'idle',0,'default',0,'none',0),(5,'idle',0,'default',0,'none',0);
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<512)
    INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
      SELECT 1,'user','text',json_object('text',hex(zeroblob(256))),0,0 FROM seq;
    INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
      SELECT 2,'user','text',json_object('text',char(10)||hex(zeroblob(256))),0,0 FROM messages WHERE session_id=1;
    INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
      SELECT 3,'agent','text',json_object('text',hex(zeroblob(256)),'attachments',json_array(json_object('path','x.txt'))),0,0 FROM messages WHERE session_id=1;
    INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
      SELECT 4,'agent','text','{"text": "消息 '||id||'"}',0,0 FROM messages WHERE session_id=1;
    INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
      SELECT 5,'agent','tool_result',json_object('output',hex(zeroblob(256)),'id',id),0,0 FROM messages WHERE session_id=1;
    PRAGMA query_only=ON;"#).unwrap();
    let mut cases = vec![];
    for (sid, name) in [
        (1, "plain"),
        (2, "escaped"),
        (3, "attachments"),
        (4, "short"),
        (5, "tools"),
    ] {
        let bytes = before::bytes(&c, sid).unwrap();
        let sha = digest(&SHA256, &bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let mut timings = vec![];
        for side in ['A', 'B', 'B', 'A'] {
            let run = || {
                if side == 'A' {
                    before::bytes(&c, sid).unwrap()
                } else {
                    Batch::capture(&c, sid, None)
                        .unwrap()
                        .encode(Some(Path::new("fixture")))
                        .unwrap()
                }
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
    println!("BATCH_ABBA={}", json!(cases));
}
