//! Hidden Electron uses the actual authenticate/serve and App, not HTTP startup.
use super::*;
use std::io::{BufRead,Write};

#[tokio::test]
#[ignore="explicit S13 hidden Electron fixture; no product startup"]
async fn launch_concentrated_native() {
    assert_eq!(std::env::var("S13_QA_REAL_WORKBENCH").as_deref(),Ok("1"));
    let work=std::env::current_dir().unwrap();
    assert_eq!(std::env::var_os("S13_COPY_ROOT").map(std::path::PathBuf::from),Some(work.clone()));
    assert!(work.file_name().unwrap().to_str().unwrap().starts_with("s13-native-copy-"));
    assert_eq!(work.parent().unwrap().file_name().unwrap(),"dec21-stop-s13-concentrated");
    let db=Db::start_scoped(work.join("synthetic.sqlite3"),true,true,false,true).unwrap();
    let root=work.display().to_string();
    db.run_sessions(true,move|c,_,d|{
        c.execute("INSERT INTO main.projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
          VALUES(5,'合成项目',?,0,0,0,0)",[root])?;
        for (id,label) in [(11,"普通 A"),(12,"邻会话 B"),(13,"同号 C"),(14,"晚到 D"),(15,"运行池 E"),
            (16,"提交故障 F"),(17,"交付未知 G"),(18,"未登记 H"),(19,"待办步骤 I")] {
            c.execute("INSERT INTO main.sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
              VALUES(?,5,?,'active',0,'default',0,'none',0)",params![id,label])?;
            d.born(EntityKey::Session(id));
        }
        for (tid,sid) in [(41,11),(42,11),(43,12),(44,13),(45,14),(46,15),(47,16),(48,17),(49,18),(50,19)] {
            c.execute("INSERT INTO main.turns(id,session_id,status,inherited,token_usage) VALUES(?,?,'running',0,0)",
                params![tid,sid])?;
        }
        c.execute_batch("
            CREATE TABLE main.s13_fixture_parent(id INTEGER PRIMARY KEY);
            CREATE TABLE main.s13_fixture_deferred(id INTEGER PRIMARY KEY, parent INTEGER NOT NULL
              REFERENCES s13_fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TRIGGER main.s13_fixture_reject_final_commit AFTER INSERT ON audit_logs
              WHEN NEW.session_id=16 AND NEW.action='native.session.stop.intent' BEGIN
              INSERT INTO s13_fixture_deferred VALUES(1,999); END;
            INSERT INTO main.tasks(id,session_id,turn_id,kind,is_hidden,title,status,priority,token_usage)
              VALUES(190,19,50,'step',0,'未覆盖的合成步骤','queued',0,0);
        ")?;
        Ok(())
    }).await.unwrap();
    let mut a=crate::assemble(db.clone(),crate::config::Config::new(&db.path,true),
        crate::generation::Engine::init().unwrap(),true).unwrap();
    a.guarded_initial_provider_key=true;
    assert!(a.db.session_book().tracked());
    let mut receivers=Vec::new();
    for (sid,tid) in [(11,41),(11,42),(12,43),(13,44),(14,45),(15,46),(16,47),(17,48),(19,50)] {
        receivers.push((tid,a.jobs.begin(sid,tid)));
    }
    // Actual WorkflowPool entry with an ordinary mock watch receiver. No task
    // waits on it or invokes a model. Existing same-program stop is never used.
    let _pool=a.workflow.submit(crate::workflow_pool::Key{sid:15,pid:215,fid:315,nid:415,seq:1}).unwrap();
    assert!(a.workflow.when_no_session_holders(15,||()).is_none());
    let audit_path=work.join("rust-cases.json");
    let ready=listen(db.clone(),Some(Product{app:a.clone(),delivery:Publication::Capture(Default::default())})).await.unwrap();
    // Parent fixture consumes the single transport proof privately and never
    // persists this stdout line.
    println!("S13_NATIVE_READY {ready}");
    std::io::stdout().flush().unwrap();
    let (tx,mut rx)=mpsc::channel::<String>(4);
    std::thread::spawn(move||{
        for line in std::io::stdin().lock().lines().map_while(|x|x.ok()) {
            if tx.blocking_send(line).is_err(){break;}
        }
    });
    loop {
        let cmd=timeout(Duration::from_secs(45),rx.recv()).await.unwrap().unwrap();
        if cmd=="end"{break;}
        match cmd.as_str() {
            "same"=>{
                // The real managed SessionBook rejects same-number rebirth.
                // An independent SQLite connection emulates a physically
                // external committed replacement against this synthetic copy.
                let path=db.path.clone();
                tokio::task::spawn_blocking(move||{
                    let c=Connection::open(path).unwrap();
                    c.pragma_update(None,"foreign_keys",false).unwrap();
                    assert_eq!(c.execute("INSERT OR REPLACE INTO main.sessions SELECT * FROM main.sessions WHERE id=13",[]).unwrap(),1);
                }).await.unwrap();
            }
            "late"=>{db.run(true,|c|{
                c.execute("INSERT INTO main.turns(id,session_id,status,inherited,token_usage) VALUES(95,14,'running',0,0)",[])?;
                Ok(())
            }).await.unwrap();}
            _=>panic!("invalid private test command"),
        }
        println!("S13_MUTATION {cmd}");
        std::io::stdout().flush().unwrap();
    }
    let mut signals=Vec::new();
    for (id,r) in &mut receivers {
        if r.try_recv().is_ok(){signals.push(*id);}
    }
    let saved=db.run(false,|c|Ok(json!({
        "intents":rows(c,"SELECT session_id,detail FROM main.audit_logs WHERE action='native.session.stop.intent' ORDER BY id",[])?,
        "turns":rows(c,"SELECT id,session_id,status FROM main.turns ORDER BY id",[])?,
        "deferred":c.query_row("SELECT count(*) FROM main.s13_fixture_deferred",[],|r|r.get::<_,i64>(0))?,
        "step":c.query_row("SELECT status FROM main.tasks WHERE id=190",[],|r|r.get::<_,String>(0))?,
    }))).await.unwrap();
    assert_eq!(signals,[41,42,48]);
    assert!(a.workflow.when_no_session_holders(15,||()).is_none());
    assert_eq!(saved["deferred"],0);
    assert_eq!(saved["step"],"queued");
    assert_eq!(saved["intents"].as_array().unwrap().iter().map(|r|r["session_id"].as_i64().unwrap()).collect::<Vec<_>>(),[17,11]);
    std::fs::write(audit_path,serde_json::to_vec_pretty(&json!({"fake_runtime_signals":signals,"db":saved,
       "pool_still_active":true,"real_workers":0,"http_routes_started":0})).unwrap()).unwrap();
}
