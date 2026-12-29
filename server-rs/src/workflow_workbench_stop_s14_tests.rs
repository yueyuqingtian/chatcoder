//! Real App/Stop handler, disposable Store, mock Step watches and ordinary receivers.
//! No HTTP/UI process/model/worker, and no fake job dispatcher.
use super::*;
use crate::{schedule::native_stop as schedules,step_retry::native_stop as steps};
const FEATURE:&str="CHATCODER_NATIVE_EXACT_STOP";

async fn setup()->(App,Product) {
    assert_eq!(std::env::var(FEATURE).as_deref(),Ok("1"));
    let db=verification::fixture().await;
    db.run(true,|c|{
        for (sid,tid,aid,task,schedule) in [(11,41,501,601,701),(12,42,502,602,702)]{
            c.execute("INSERT INTO main.turns(id,session_id,status,inherited,token_usage) VALUES(?,?,'running',0,0)",
                params![tid,sid])?;
            c.execute("INSERT INTO main.agents(id,kind,name,session_id,turn_id,subagent_mode,status)
                VALUES(?,'sub','synthetic Step',?,?,'readonly','running')",params![aid,sid,tid])?;
            c.execute("INSERT INTO main.tasks(id,session_id,turn_id,kind,is_hidden,title,agent_id,status,priority,token_usage)
                VALUES(?,?,?,'step',0,'synthetic Step',?,'running',0,0)",params![task,sid,tid,aid])?;
            c.execute("INSERT INTO main.audit_logs(session_id,turn_id,action,detail)
                VALUES(?,?,'native.step.claim',?)",params![sid,tid,json!({"agent_id":aid,"task_id":task})])?;
            c.execute("INSERT INTO main.scheduled_tasks(id,session_id,name,cron,prompt,enabled,next_run_at,missed_policy)
                VALUES(?,?,'synthetic schedule','0 0 * * *','not evaluated',1,'2000-01-01T00:00:00Z','run_once')",
                params![schedule,sid])?;
        }
        Ok(())
    }).await.unwrap();
    let mut a=crate::assemble(db.clone(),crate::config::Config::new(&db.path,true),
        crate::generation::Engine::init().unwrap(),true).unwrap();
    a.guarded_initial_provider_key=true;
    (a.clone(),Product{app:a,delivery:Publication::Capture(Default::default())})
}
async fn command(p:&Product,o:&SyncMutex<Owner>,shape:V)->Result<V> {
    let c=serde_json::from_value::<Call>(shape).unwrap();
    handle(&p.app.db,o,Some(p),c).await.1
}
async fn select(p:&Product,o:&SyncMutex<Owner>){
    let list=command(p,o,json!({"stop_native_list":{"request":1,"generation":1}})).await.unwrap();
    // R06 fixture only; use native menu ordinals, not user/renderer IDs.
    let name=list["choices"].as_array().unwrap().iter().find(|r|r["project"]=="真实合成项目").unwrap();
    let bound=command(p,o,json!({"stop_native_choose":{"request":2,"generation":1,"index":name["index"]}})).await.unwrap();
    assert_eq!(bound["explicit_confirmation_required"],true);
}
async fn staged(p:&Product,o:&SyncMutex<Owner>)->V {
    command(p,o,json!({"stop_offer":{"request":3,"generation":1}})).await.unwrap()
}
async fn commit(p:&Product,o:&SyncMutex<Owner>,offer:&V)->Result<V>{
    command(p,o,json!({"stop_commit":{"request":4,"generation":1,"offer":offer["offer"]}})).await
}
async fn snapshot(a:&App)->V{
    a.db.run(false,|c|Ok(json!({
        "tasks":rows(c,"SELECT id,status FROM main.tasks ORDER BY id",[])?,
        "agents":rows(c,"SELECT id,status FROM main.agents ORDER BY id",[])?,
        "schedules":rows(c,"SELECT id,enabled FROM main.scheduled_tasks ORDER BY id",[])?,
        "intents":c.query_row("SELECT count(*) FROM main.audit_logs WHERE action=?",[schedules::ACTION],|r|r.get::<_,i64>(0))?,
    }))).await.unwrap()
}

#[tokio::test]
async fn registered_ordinary_step_and_schedule_separate_accept_request_and_wait() {
    let (a,p)=setup().await;
    let mut ordinary=a.jobs.begin(11,41);
    let mut other=a.jobs.begin(12,42);
    let (one,_life)=steps::synthetic_attach(&a.steps,&a.supervisor,11,41,601,501);
    let (two,_life2)=steps::synthetic_attach(&a.steps,&a.supervisor,12,42,602,502);
    let before=snapshot(&a).await;
    let epoch=a.db.write_epoch();
    let o=SyncMutex::new(Owner::default()); select(&p,&o).await;
    let offer=staged(&p,&o).await;
    assert_eq!(offer["eligible_turns"],1);
    assert_eq!(offer["eligible_steps"],1);
    assert_eq!(offer["pending_wakeups"],1);
    assert_eq!(snapshot(&a).await,before);
    assert_eq!(a.db.write_epoch(),epoch);
    assert!(!*one.borrow());
    assert!(matches!(ordinary.try_recv(),Err(tokio::sync::oneshot::error::TryRecvError::Empty)));
    let result=commit(&p,&o,&offer).await.unwrap();
    assert_eq!((result["result"].as_str(),result["delivered"].as_u64()),(Some("signal_requested"),Some(1)));
    assert_eq!(result["step_committed"],1);
    assert_eq!(result["step_signalled"],1);
    assert_eq!(result["pending_wakeups_cancelled"],1);
    assert!(result["worker_exit"].is_null());
    assert!(ordinary.try_recv().is_ok());
    assert!(matches!(other.try_recv(),Err(tokio::sync::oneshot::error::TryRecvError::Empty)));
    assert!(*one.borrow()&&!*two.borrow());
    let after=snapshot(&a).await;
    assert_eq!(after["tasks"],json!([{"id":601,"status":"cancelled"},{"id":602,"status":"running"}]));
    assert_eq!(after["agents"],json!([{"id":501,"status":"terminated"},{"id":502,"status":"running"}]));
    assert_eq!(after["schedules"],json!([{"id":701,"enabled":1},{"id":702,"enabled":1}]));
    assert_eq!(after["intents"],1);
    let reviewed=command(&p,&o,json!({"stop_receipt":{"request":5,"generation":1,"offer":offer["offer"]}})).await.unwrap();
    assert_eq!(reviewed["step_committed"],1);assert_eq!(reviewed["pending_wakeups_cancelled"],1);
    assert_eq!(reviewed["result"],"accepted_delivery_unknown");assert!(reviewed["worker_exit"].is_null());
    assert!(commit(&p,&o,&offer).await.is_err());
    assert_eq!(snapshot(&a).await,after);
    println!("S14_MAIN selection zero writes; then real intent, exact ordinary/Step, advanced only one due trigger; terminal process unknown");
}

#[tokio::test]
async fn old_schedule_claim_and_network_checkpoint_cannot_reopen_after_committed_stop(){
    let (a,p)=setup().await;
    let _ordinary=a.jobs.begin(11,41);
    let (_step,_life)=steps::synthetic_attach(&a.steps,&a.supervisor,11,41,601,501);
    let start=a.db.run(false,|c|schedules::marker(c,11)).await.unwrap();
    assert_eq!(start,None);
    let o=Arc::new(SyncMutex::new(Owner::default()));select(&p,&o).await;
    let offer=staged(&p,&o).await;
    let claimed_gate=schedules::hold(&a).await.unwrap();
    let before=a.db.write_epoch();
    let other=o.clone();let p2=p.clone();
    let ongoing=tokio::spawn(async move{commit(&p2,&other,&offer).await});
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(!ongoing.is_finished());
    assert_eq!(a.db.write_epoch(),before);
    drop(claimed_gate);
    assert_eq!(ongoing.await.unwrap().unwrap()["pending_wakeups_cancelled"],1);
    // 新连接重开合成 WAL 文件，只有 SQLite 耐久状态；没有重启 writer 或派发任务。
    let reopened=Connection::open_with_flags(&a.db.path,rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let still_enabled:String=reopened.query_row("SELECT next_run_at FROM main.scheduled_tasks
        WHERE id=701 AND session_id=11 AND enabled=1 AND last_run_at IS NULL",[],|r|r.get(0)).unwrap();
    assert!(chrono::DateTime::parse_from_rfc3339(&still_enabled).unwrap().with_timezone(&chrono::Utc)>chrono::Utc::now());
    assert!(schedules::marker(&reopened,11).unwrap().is_some());
    assert!(schedules::verify_dispatch(&reopened,701,11,Some(&still_enabled),&start).is_err());
    drop(reopened);
    a.db.run(true,move|c|{
        // No real scheduler or model: these are its actual production writer predicates.
        let date="2000-01-01T00:00:00Z"; let proposed="2099-01-01T01:00:00Z";
        assert!(!schedules::claim_due(c,701,11,date,Some(proposed),&start)?);
        let current:String=c.query_row("SELECT next_run_at FROM main.scheduled_tasks
          WHERE enabled=1 AND id=701 AND session_id=11",[],|r|r.get(0))?;
        assert_ne!(current,date);
        // Even if a stale callback sees its old successor after Stop, the old marker denies it.
        assert!(schedules::verify_dispatch(c,701,11,Some(&current),&start).is_err());
        assert!(crate::workflow_model::recovery::verify_stop_fence(c,11,Some(&start)).is_err());
        assert!(crate::workflow_model::recovery::verify_stop_fence(c,12,Some(&None)).is_ok());
        let new=schedules::marker(c,11)?;
        assert!(new.is_some()&&schedules::claim_due(c,701,11,&current,Some(proposed),&new)?);
        assert!(!schedules::claim_due(c,701,11,&current,Some(proposed),&new)?);
        assert!(schedules::verify_dispatch(c,701,11,Some(proposed),&start).is_err());
        schedules::verify_dispatch(c,701,11,Some(proposed),&new)?;
        Ok(())
    }).await.unwrap();
    println!("S14_WAKE ruled actual old claim out while enabled; later genuine claim still allowed; old automatic checkpoint blocked; neighbor and new claim allowed");
}

#[tokio::test]
async fn replaced_step_attempt_same_ids_is_not_cancelled_and_no_prior_business_writes(){
    let (a,p)=setup().await;
    let mut ordinary=a.jobs.begin(11,41);
    let (old,_life)=steps::synthetic_attach(&a.steps,&a.supervisor,11,41,601,501);
    let before=snapshot(&a).await;
    let o=SyncMutex::new(Owner::default());select(&p,&o).await;
    let offer=staged(&p,&o).await;
    let (new,_life2)=steps::synthetic_attach(&a.steps,&a.supervisor,11,41,601,501);
    assert!(commit(&p,&o,&offer).await.is_err());
    assert_eq!(snapshot(&a).await,before);
    assert!(!*old.borrow()&& !*new.borrow());
    assert!(matches!(ordinary.try_recv(),Err(tokio::sync::oneshot::error::TryRecvError::Empty)));
    println!("S14_STEP exact runtime Attempt refuses same-number replacement before any writes");
}

#[tokio::test]
async fn real_sqlite_commit_failure_rolls_back_step_schedule_and_ordinary_intent_together(){
    let (a,p)=setup().await;
    let mut ordinary=a.jobs.begin(11,41);
    let (step,_life)=steps::synthetic_attach(&a.steps,&a.supervisor,11,41,601,501);
    a.db.run(true,|c|{
      c.execute_batch("CREATE TABLE main.qa_s14_parent(id INTEGER PRIMARY KEY);
        CREATE TABLE main.qa_s14_pending(id INTEGER PRIMARY KEY, parent INTEGER NOT NULL
          REFERENCES qa_s14_parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER main.qa_s14_fail AFTER INSERT ON audit_logs
          WHEN NEW.action='native.session.stop.intent'
          BEGIN INSERT INTO qa_s14_pending VALUES(1,999); END;")?;
      Ok(())
    }).await.unwrap();
    let before=snapshot(&a).await;
    let o=SyncMutex::new(Owner::default());select(&p,&o).await;
    let offer=staged(&p,&o).await;
    assert_eq!(commit(&p,&o,&offer).await.unwrap()["result"],"not_confirmed");
    assert_eq!(snapshot(&a).await,before);
    assert!(!*step.borrow());
    assert!(matches!(ordinary.try_recv(),Err(tokio::sync::oneshot::error::TryRecvError::Empty)));
    println!("S14_ROLLBACK deferred FK at COMMIT; no Step, schedule, ordinary write or signal survived");
}

#[tokio::test]
async fn unsupported_pool_and_unpaired_step_deny_whole_scope_before_confirmation(){
    let (a,p)=setup().await;
    let mut ordinary=a.jobs.begin(11,41);
    let _pool=a.workflow.submit(crate::workflow_pool::Key{sid:11,pid:9,fid:8,nid:7,seq:1}).unwrap();
    let (_step,_life)=steps::synthetic_attach(&a.steps,&a.supervisor,12,42,602,502);
    let data=snapshot(&a).await;
    let o=SyncMutex::new(Owner::default());select(&p,&o).await;
    assert!(command(&p,&o,json!({"stop_offer":{"request":3,"generation":1}})).await.is_err());
    assert_eq!(snapshot(&a).await,data);
    assert!(a.workflow.when_no_session_holders(11,||()).is_none());
    assert!(matches!(ordinary.try_recv(),Err(tokio::sync::oneshot::error::TryRecvError::Empty)));
    println!("S14_REFUSE real Pool holder and unregistered Step were not touched or granted");
}
