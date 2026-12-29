//! Existing App/Store and real pool watch/lease; no provider or actual worker.
use super::*;
use crate::workflow_model;
use crate::{schedule::native_stop as schedules,step_retry::native_stop as steps,workflow_pool::Key};
const TARGET:Key=Key{sid:11,pid:71,fid:81,nid:91,seq:5};
const WAIT:Key=Key{nid:92,seq:6,..TARGET};
const NEIGHBOR:Key=Key{sid:12,pid:72,fid:82,nid:93,seq:7};
const NEIGHBOR_NEXT:Key=Key{nid:94,seq:8,..NEIGHBOR};

async fn setup()->(App,Product){
    assert_eq!(std::env::var("CHATCODER_NATIVE_EXACT_STOP").as_deref(),Ok("1"));
    let db=verification::fixture().await;
    let mut a=crate::assemble(db.clone(),crate::config::Config::new(&db.path,true),
        crate::generation::Engine::init().unwrap(),true).unwrap();
    a.guarded_initial_provider_key=true;
    (a.clone(),Product{app:a,delivery:Publication::Capture(Default::default())})
}

fn seed_program(c:&Connection,key:Key,status:&str,kind:Option<&str>)->Result<()>{
    c.execute("INSERT INTO main.workflow_runs(id,session_id,kind,title,goal,rationale,status,pause_kind,
        resume_count,rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq,started_at)
        VALUES(?,?, 'program','synthetic workflow','synthetic verify','',?,?,0,0,0,0,'','shared',1,20,'s15-synthetic-start')",
        params![key.pid,key.sid,status,kind])?;
    c.execute("INSERT INTO main.workflow_runs(id,session_id,parent_run_id,kind,package_key,title,goal,rationale,status,
        resume_count,rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq)
        VALUES(?,?,?,'flow','fixture-lane','synthetic flow','synthetic verify','',?,0,0,0,0,'','shared',1,0)",
        params![key.fid,key.sid,key.pid,status])?;
    c.execute("INSERT INTO main.audit_logs(session_id,action,detail) VALUES(?,'native.workflow.start',?)",
        params![key.sid,json!({"run_id":key.pid,"started_at":"s15-synthetic-start"})])?;
    Ok(())
}
fn seed_node(c:&Connection,k:Key,state:&str)->Result<()>{
    c.execute("INSERT INTO main.workflow_nodes(id,run_id,node_key,title,kind,task,inputs_json,acceptance_json,
        write_scope_json,commands_json,status,attempt_no,rework_round,token_used,updated_seq)
        VALUES(?,?,?,'synthetic verify','verify','','[]','[]','[]','[]',?,0,0,0,?)",
        params![k.nid,k.fid,format!("verify-{}",k.nid),state,k.seq])?;
    Ok(())
}
async fn seed_leaf(a:&App,key:Key){
    a.db.run(true,move|c|{seed_program(c,key,"running",None)?;seed_node(c,key,"queued")}).await.unwrap();
}
async fn cmd(p:&Product,o:&SyncMutex<Owner>,shape:V)->Result<V>{
    let req=serde_json::from_value::<Call>(shape).unwrap();
    handle(&p.app.db,o,Some(p),req).await.1
}
async fn select(p:&Product,o:&SyncMutex<Owner>){
    let list=cmd(p,o,json!({"stop_native_list":{"request":1,"generation":1}})).await.unwrap();
    let idx=&list["choices"].as_array().unwrap().iter().find(|r|r["project"]=="真实合成项目").unwrap()["index"];
    assert_eq!(cmd(p,o,json!({"stop_native_choose":{"request":2,"generation":1,"index":idx}})).await.unwrap()["explicit_confirmation_required"],true);
}
async fn offer(p:&Product,o:&SyncMutex<Owner>)->Result<V>{
    cmd(p,o,json!({"stop_offer":{"request":3,"generation":1}})).await
}
async fn commit(p:&Product,o:&SyncMutex<Owner>,st:&V)->Result<V>{
    cmd(p,o,json!({"stop_commit":{"request":4,"generation":1,"offer":st["offer"]}})).await
}
async fn state(a:&App)->V{
    a.db.run(false,|c|Ok(json!({
       "roots":rows(c,"SELECT id,status,pause_kind FROM main.workflow_runs WHERE parent_run_id IS NULL ORDER BY id",[])?,
       "nodes":rows(c,"SELECT id,status FROM main.workflow_nodes ORDER BY id",[])?,
       "attempts":rows(c,"SELECT node_id,status FROM main.workflow_attempts ORDER BY id",[])?,
       "tasks":rows(c,"SELECT id,status FROM main.tasks ORDER BY id",[])?,
       "schedules":rows(c,"SELECT id,enabled,next_run_at FROM main.scheduled_tasks ORDER BY id",[])?,
       "intents":c.query_row("SELECT count(*) FROM main.audit_logs WHERE action=?",[schedules::ACTION],|r|r.get::<_,i64>(0))?,
    }))).await.unwrap()
}

#[tokio::test]
async fn real_mixed_cohort_pauses_running_and_waiting_without_granting_neighbor(){
    let (a,p)=setup().await;
    a.db.run(true,|c|{
        seed_program(c,TARGET,"running",None)?;seed_node(c,TARGET,"queued")?;seed_node(c,WAIT,"queued")?;
        c.execute_batch("INSERT INTO main.turns(id,session_id,status,inherited,token_usage) VALUES(11,11,'running',0,0);
          INSERT INTO main.agents(id,kind,name,session_id,turn_id,subagent_mode,status)
             VALUES(501,'sub','synthetic Step',11,11,'readonly','running');
          INSERT INTO main.tasks(id,session_id,turn_id,kind,is_hidden,title,agent_id,status,priority,token_usage)
             VALUES(601,11,11,'step',0,'synthetic Step',501,'running',0,0);
          INSERT INTO main.audit_logs(session_id,turn_id,action,detail)
             VALUES(11,11,'native.step.claim','{\"agent_id\":501,\"task_id\":601}');
          INSERT INTO main.scheduled_tasks(id,session_id,name,cron,prompt,enabled,next_run_at,missed_policy)
             VALUES(701,11,'synthetic cron','0 0 * * *','not sent',1,'2000-01-01T00:00:00Z','run_once'),
                    (702,12,'neighbor pending','0 0 * * *','not sent',1,'2000-01-01T00:00:00Z','run_once'),
                    (703,11,'future in same session','0 0 * * *','not sent',1,'2099-01-01T00:00:00Z','run_once');")?;
        Ok(())
    }).await.unwrap();
    let mut ordinary=a.jobs.begin(11,11);
    let (step,_lifecycle)=steps::synthetic_attach(&a.steps,&a.supervisor,11,11,601,501);
    let (mut run,lease)=a.workflow.submit_leased(TARGET).unwrap();
    assert!(a.workflow.ready(&mut run).await);
    workflow_model::fixture_begin_lease(&a,TARGET,lease.clone()).await.unwrap();
    let (_neighbor_running,neighbor_lease)=a.workflow.submit_leased(NEIGHBOR).unwrap();
    // plan-align23-1 用独立会话占满剩余额度，保留真实排队断言，不修改全进程配置。
    let limit=crate::global::limits().global;
    assert!((2..=32).contains(&limit));
    let mut background=Vec::new();
    for slot in 2..limit{
        let (running,lease)=a.workflow.submit_leased(Key{sid:100+slot,pid:200+slot,fid:300+slot,nid:400+slot,seq:1}).unwrap();
        assert!(*running.borrow());
        background.push((running,lease));
    }
    let (mut wait,_wait_lease)=a.workflow.submit_leased(WAIT).unwrap();
    let (neighbor,_next_lease)=a.workflow.submit_leased(NEIGHBOR_NEXT).unwrap();
    assert!(!*wait.borrow()&&!*neighbor.borrow());
    let before=state(&a).await;let epoch=a.db.write_epoch();
    let o=SyncMutex::new(Owner::default());select(&p,&o).await;
    let selected=offer(&p,&o).await.unwrap();
    assert_eq!(selected["eligible_turns"],1);assert_eq!(selected["eligible_steps"],1);
    assert_eq!(selected["pending_wakeups"],1);assert_eq!(selected["workflow_programs"],1);
    assert_eq!(selected["workflow_running"],1);assert_eq!(selected["workflow_waiting"],1);
    assert_eq!(state(&a).await,before);assert_eq!(a.db.write_epoch(),epoch);
    assert!(!*step.borrow() && !*neighbor.borrow());
    let answer=commit(&p,&o,&selected).await.unwrap();
    assert_eq!(answer["result"],"signal_requested");assert_eq!(answer["delivered"],1);
    assert_eq!(answer["step_committed"],1);assert_eq!(answer["step_signalled"],1);
    assert_eq!(answer["workflow_paused"],1);assert_eq!(answer["pool_holders_signalled"],2);
    assert_eq!(answer["pending_wakeups_cancelled"],1);assert!(answer["worker_exit"].is_null());
    assert!(ordinary.try_recv().is_ok()&&*step.borrow());
    assert!(run.changed().await.is_err());assert!(!a.workflow.ready(&mut wait).await);
    assert!(!*neighbor.borrow());
    assert!(!a.workflow.finish_leased(&lease)); // old Ticket::drop cannot grant
    assert!(!*neighbor.borrow());
    assert!(a.workflow.finish_leased(&neighbor_lease)); // independent normal finish grants
    assert!(*neighbor.borrow());
    let after=state(&a).await;
    assert_eq!(after["roots"],json!([{"id":71,"status":"paused","pause_kind":"native_session_stop"}]));
    assert_eq!(after["nodes"],json!([{"id":91,"status":"interrupted"},{"id":92,"status":"interrupted"}]));
    assert_eq!(after["attempts"],json!([{"node_id":91,"status":"interrupted"}]));
    assert_eq!(after["tasks"],json!([{"id":601,"status":"cancelled"}]));
    let schedule_rows=after["schedules"].as_array().unwrap();
    assert_eq!(schedule_rows[0]["enabled"],1);
    assert!(chrono::DateTime::parse_from_rfc3339(schedule_rows[0]["next_run_at"].as_str().unwrap())
        .unwrap().with_timezone(&chrono::Utc)>chrono::Utc::now());
    assert_eq!(schedule_rows[1],json!({"id":702,"enabled":1,"next_run_at":"2000-01-01T00:00:00Z"}));
    assert_eq!(schedule_rows[2],json!({"id":703,"enabled":1,"next_run_at":"2099-01-01T00:00:00Z"}));
    assert_eq!(after["intents"],1);
    let receipt=cmd(&p,&o,json!({"stop_receipt":{"request":5,"generation":1,"offer":selected["offer"]}})).await.unwrap();
    assert_eq!(receipt["result"],"accepted_delivery_unknown");assert_eq!(receipt["workflow_paused"],1);assert!(receipt["worker_exit"].is_null());
    assert!(commit(&p,&o,&selected).await.is_err());
    assert!(workflow_model::fixture_begin_lease(&a,TARGET,lease).await.is_err());
    assert_eq!(state(&a).await,after);
    println!("S15_MIXED actual begin plus waiting holder frozen; ordinary Step plan and program settle; exact removal closed original watches without grant; independent finish granted; no worker exit claim");
}

#[tokio::test]
async fn same_key_new_holder_and_unknown_durable_queue_are_not_admitted(){
    let (a,p)=setup().await;
    seed_leaf(&a,TARGET).await;
    let o=SyncMutex::new(Owner::default());select(&p,&o).await;
    assert!(offer(&p,&o).await.is_err(), "durable queued without original registered holder");
    let (_old,token)=a.workflow.submit_leased(TARGET).unwrap();
    let old=offer(&p,&o).await.unwrap();
    assert!(a.workflow.finish_leased(&token));
    let (current,new_token)=a.workflow.submit_leased(TARGET).unwrap();
    assert!(!a.workflow.finish_leased(&token));
    assert!(*current.borrow()&&a.workflow.before_leased_begin(&new_token));
    let db=state(&a).await;
    assert!(commit(&p,&o,&old).await.is_err());
    assert_eq!(state(&a).await,db);assert!(a.workflow.before_leased_begin(&new_token));
    println!("S15_SAME_KEYS old finish cannot remove replace, unregistered durable queue and old confirmation refuse before writes");
}

#[tokio::test]
async fn late_holder_after_offer_is_not_detached_and_real_sqlite_rollback_does_not_signal(){
    let (a,p)=setup().await;
    seed_leaf(&a,TARGET).await;
    let (target,token)=a.workflow.submit_leased(TARGET).unwrap();
    let o=SyncMutex::new(Owner::default());select(&p,&o).await;
    let old=offer(&p,&o).await.unwrap();
    a.db.run(true,|c|seed_node(c,WAIT,"queued")).await.unwrap();
    let (_late,late)=a.workflow.submit_leased(WAIT).unwrap();
    let snapshot=state(&a).await;
    assert!(commit(&p,&o,&old).await.is_err()); assert_eq!(state(&a).await,snapshot);
    assert!(a.workflow.before_leased_begin(&token)&&a.workflow.before_leased_begin(&late));
    a.db.run(true,|c| {
      c.execute_batch("CREATE TABLE main.qa_s15_parent(id INTEGER PRIMARY KEY);
          CREATE TABLE main.qa_s15_pending(id INTEGER PRIMARY KEY,parent INTEGER NOT NULL
            REFERENCES qa_s15_parent(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER main.qa_s15_fail AFTER INSERT ON audit_logs
            WHEN NEW.action='native.session.stop.intent'
            BEGIN INSERT INTO qa_s15_pending VALUES(1,999); END;")?;
      Ok(())
    }).await.unwrap();
    let o2=SyncMutex::new(Owner::default());select(&p,&o2).await;
    let ready=offer(&p,&o2).await.unwrap();
    let stable=state(&a).await;
    let r=commit(&p,&o2,&ready).await.unwrap();
    assert_eq!(r["result"],"not_confirmed");assert_eq!(r["dispatch_attempted"],false);
    assert_eq!(state(&a).await,stable);
    assert!(*target.borrow()&&a.workflow.before_leased_begin(&token)&&a.workflow.before_leased_begin(&late));
    println!("S15_LATE_RB late holder must be confirmed anew; true COMMIT failure rolled back pause and produced zero pool signals");
}

#[tokio::test]
async fn network_pause_is_sealed_against_automatic_resume_but_manual_pause_is_preserved(){
    let (a,p)=setup().await;
    let manual=Key{pid:73,fid:83,nid:95,seq:9,..TARGET};
    a.db.run(true,move|c|{
        seed_program(c,TARGET,"paused",Some("network"))?;seed_node(c,TARGET,"interrupted")?;
        seed_program(c,manual,"paused",Some("user"))?;seed_node(c,manual,"interrupted")?;
        Ok(())
    }).await.unwrap();
    let marker=a.db.run(false,|c|schedules::marker(c,11)).await.unwrap();
    assert!(marker.is_none());
    let o=SyncMutex::new(Owner::default());select(&p,&o).await;
    let st=offer(&p,&o).await.unwrap();
    assert_eq!(st["workflow_programs"],1);assert_eq!(st["workflow_running"],0);
    let answer=commit(&p,&o,&st).await.unwrap();
    assert_eq!(answer["workflow_paused"],1);assert_eq!(answer["pool_holders_signalled"],0);assert!(answer["worker_exit"].is_null());
    let s=state(&a).await;
    assert_eq!(s["roots"],json!([{"id":71,"status":"paused","pause_kind":"native_session_stop"},{"id":73,"status":"paused","pause_kind":"user"}]));
    a.db.run(false,move|c|{
        assert!(crate::workflow_model::recovery::verify_stop_fence(c,11,Some(&marker)).is_err());
        assert!(crate::workflow_model::recovery::verify_stop_fence(c,12,Some(&None)).is_ok());
        Ok(())
    }).await.unwrap();
    println!("S15_NETWORK real workflow marked native pause, old network checkpoint fails and manual pause preserved; no worker exit claim");
}

#[cfg(test)]
mod pending_wakeup_s16 {
    use super::*;
    use chrono::TimeZone;
    use crate::schedule::native_stop::capture;
    use chrono::Utc;

    #[tokio::test]
    async fn late_pending_or_bad_timestamp_is_not_silently_cancelled(){
        let db=verification::fixture().await;
        let before=Utc.with_ymd_and_hms(2026,12,20,12,0,20).unwrap();
        let late=Utc.with_ymd_and_hms(2026,12,20,12,1,20).unwrap();
        db.run(true,|c|{
            c.execute_batch("INSERT INTO main.scheduled_tasks
                (id,session_id,name,cron,prompt,enabled,next_run_at,missed_policy)
              VALUES
                (701,11,'first','* * * * *','fixture',1,'2026-12-20T12:00:00Z','run_once'),
                (702,11,'late','* * * * *','fixture',1,'2026-12-20T12:01:00Z','run_once'),
                (703,12,'nearby','* * * * *','fixture',1,'2026-12-20T12:00:00Z','run_once');")?;
            Ok(())
        }).await.unwrap();
        let frozen=db.run(false,move|c|capture(c,11,before)).await.unwrap();
        assert_eq!(frozen.count(),1);
        assert!(db.run(true,move|c|frozen.settle(c,11,late)).await.is_err());
        let unchanged=db.run(false,|c| {
            let read=|id|c.query_row("SELECT next_run_at FROM main.scheduled_tasks
              WHERE id=? AND enabled=1",[id],|r|r.get::<_,String>(0));
            Ok((read(701)?,read(702)?,read(703)?))
        }).await.unwrap();
        assert_eq!(unchanged,(String::from("2026-12-20T12:00:00Z"),String::from("2026-12-20T12:01:00Z"),String::from("2026-12-20T12:00:00Z")));
        db.run(true,|c|{
            c.execute("UPDATE main.scheduled_tasks SET next_run_at='unverified' WHERE id=701",[])?;
            Ok(())
        }).await.unwrap();
        assert!(db.run(false,move|c|capture(c,11,late)).await.is_err());
        println!("S16_CLOCK new due slot cannot join confirmed cohort, exact old rows untouched, malformed pending timestamp refused");
    }
}
