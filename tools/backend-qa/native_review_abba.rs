// 仅在 bench-native-workflow.ps1 的独立副本中运行。旧实现按固定 SHA 校验。
#[path = "review_before.rs"]
mod before;

#[test]
fn benchmark_review_abba() {
    use ring::digest::{SHA256, digest};
    use std::time::Instant;
    let c = fixture();
    c.execute_batch(r#"
      INSERT INTO turn_snapshots(session_id,turn_id,rolled_back) VALUES(1,7,0),(1,8,0);
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<96)
      INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content,call_key)
      SELECT 1,7,'fixture',CASE WHEN n=1 THEN 'a.rs' ELSE 'aux-'||n||'.rs' END,'modify',0,
        CASE WHEN n=1 THEN 'before' ELSE hex(zeroblob(32768)) END,
        CASE WHEN n=1 THEN 'after' ELSE hex(zeroblob(32768)) END,'edit-'||n FROM seq;
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<96)
      INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content,call_key)
      SELECT 1,8,'fixture','a.rs','modify',0,
        CASE WHEN n=1 THEN 'before' ELSE hex(zeroblob(32768)) END,
        CASE WHEN n=96 THEN 'after' ELSE hex(zeroblob(32768)) END,'edit-'||n FROM seq;
      INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content,call_key)
      SELECT 1,2,'fixture',path,op,binary,old_content,new_content,call_key FROM rollback_writes WHERE turn_id=7 AND path!='a.rs';
      PRAGMA query_only=ON;
    "#).unwrap();
    let mut data = Vec::new();
    for (name, i) in [
        ("small", request(1, "src/a.rs", &[])),
        ("small-list", request(1, "", &[])),
        ("unrelated-list", request(7, "", &[])),
        ("unrelated", request(7, "a.rs", &[])),
        ("repeated", request(8, "a.rs", &[])),
        ("repeated-list", request(8, "", &[])),
        (
            "continued",
            request(1, "src/a.rs", &[("turn_ids", "2,3,4")]),
        ),
    ] {
        let bytes = serde_json::to_vec(&before::projection(&c, &i).unwrap()).unwrap();
        let checksum = digest(&SHA256, &bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let mut timings = Vec::new();
        for side in ['A', 'B', 'B', 'A'] {
            let f = if side == 'A' {
                before::projection
            } else {
                projection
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
    println!("REVIEW_ABBA={}", json!(data));
}

#[test]
fn detail_projection_cross_product() {
    let c = fixture();
    c.execute_batch(r#"
      UPDATE rollback_writes SET binary=1,old_content=NULL,new_content=NULL,diff_before='x',diff_after='y'
        WHERE call_key='c2';
      INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content,diff_before,diff_after,call_key)
        VALUES(1,1,'fixture','子目录/🪲/文件.txt','modify',0,'甲','乙',NULL,NULL,'k'),
              (1,2,'fixture','子目录/🪲/文件.txt','modify',0,NULL,NULL,'乙','丙','k'),
              (1,2,'fixture','other/TEMP.txt','modify',0,NULL,NULL,'1','2',NULL),
              (1,2,'fixture','src/TEMP.txt','modify',0,NULL,NULL,'2','3',NULL),
              (1,1,'fixture','latest.yml','create',0,NULL,'release',NULL,NULL,'e'),
              (1,1,'fixture','dir/İi.txt','modify',0,'a','b',NULL,NULL,'turkish'),
              (1,1,'fixture','extra/b.rs','modify',1,NULL,NULL,NULL,NULL,'x');
      PRAGMA query_only=ON;
    "#).unwrap();
    let mut cases = 0;
    for name in [
        "",
        "src/a.rs",
        "project/src/a.rs",
        "a.rs",
        "./src//a.rs",
        "missing/a.rs",
        "src/b.rs",
        "c.rs",
        "missing.rs",
        "子目录\\🪲\\文件.txt",
        "文件.txt",
        "i\u{307}i.TXT",
        "latest.yml",
        "extra/b.rs",
        "b.rs",
        "temp.txt",
        "other/temp.txt",
    ] {
        for turn_ids in ["", "2", "3", "2,4,3,0,-1,2"] {
            for call_key in ["", "x", "missing", "k", "c1", "c2", "c3", "c4"] {
                let i = request(1, name, &[("turn_ids", turn_ids), ("call_key", call_key)]);
                let compare = |output: Result| match output {
                    Ok(value) => (200, serde_json::to_vec(&value).unwrap()),
                    Err(Fault(code, reason)) => {
                        (code.as_u16(), serde_json::to_vec(&reason).unwrap())
                    }
                };
                assert_eq!(
                    compare(projection(&c, &i)),
                    compare(before::projection(&c, &i)),
                    "path {name}, turns {turn_ids}, call {call_key}"
                );
                cases += 1;
            }
        }
    }
    println!("PARITY_CASES={cases}");
    assert_eq!(cases, 544);
}

#[test]
fn list_endpoint_combinations() {
    let c = fixture();
    c.execute_batch(r#"
      BEGIN;
      WITH ops(n,v) AS (VALUES(0,NULL),(1,'create'),(2,'modify'),(3,'delete')),
           flags(n) AS (VALUES(0),(1),(2),(3),(4),(5),(6),(7)),
           vals(n,v) AS (VALUES(0,NULL),(1,''),(2,'left')),
           slots(n) AS (VALUES(1),(2),(3)),
           windows(n) AS (VALUES(0),(1),(2),(3))
      INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content,diff_before,diff_after)
      SELECT 1,8+w.n,'probe',
         (CASE WHEN s.n=2 THEN './src//' ELSE 'src/' END)||printf('%d-%d-%d-%d-%d.rs',a.n,b.n,f.n,l.n,r.n),
         CASE s.n WHEN 1 THEN a.v WHEN 2 THEN 'modify' ELSE b.v END,
         (f.n>>(s.n-1))&1,
         CASE WHEN s.n=1 THEN l.v WHEN s.n=2 THEN 'omitted' WHEN l.n=1 THEN NULL ELSE '' END,
         CASE WHEN s.n=3 THEN r.v ELSE 'omitted' END,
         CASE WHEN s.n=1 AND w.n&1 THEN coalesce(l.v,'') ELSE NULL END,
         CASE WHEN s.n=3 AND w.n&2 THEN coalesce(r.v,'') ELSE NULL END
      FROM ops a,ops b,flags f,vals l,vals r,slots s,windows w ORDER BY s.n;
      COMMIT;
      PRAGMA query_only=ON;
    "#).unwrap();
    let mut cases = 0;
    for turn in 8..=11 {
        let i = request(turn, "", &[]);
        let shapes = collect(&c, &i, false).unwrap().changes.len();
        assert_eq!(shapes, 1152);
        let expected = serde_json::to_vec(&before::projection(&c, &i).unwrap()).unwrap();
        let latest = serde_json::to_vec(&projection(&c, &i).unwrap()).unwrap();
        assert!(latest == expected, "turn {turn}");
        cases += shapes;
    }
    println!("LIST_PARITY_SHAPES={cases}");
}
