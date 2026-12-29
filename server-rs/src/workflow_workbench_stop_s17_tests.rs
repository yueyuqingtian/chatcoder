//! Same production registration, Stop owner, SQLite and terminal callback; fake execution only.
use super::*;
use crate::subagent_runtime::native as sub;

async fn setup()->(App,Product){
    assert_eq!(std::env::var("CHATCODER_NATIVE_EXACT_STOP").as_deref(),Ok("1"));
    let db=verification::fixture().await;
    db.run(true,|c|{
        c.execute_batch("INSERT INTO main.turns(id,session_id,status,inherited,token_usage)
             VALUES(41,11,'running',0,0),(42,12,'running',0,0);")?;
        Ok(())
    }).await.unwrap();
    let mut a=crate::assemble(db.clone(),crate::config::Config::new(&db.path,true),
        crate::generation::Engine::init().unwrap(),true).unwrap();
    a.guarded_initial_provider_key=true;
    (a.clone(),Product{app:a,delivery:Publication::Capture(Default::default())})
}
async fn parents_done(a:&App){
    a.db.run(true,|c|{
        c.execute("UPDATE main.turns SET status='completed' WHERE id IN(41,42)",[])?;
        Ok(())
    }).await.unwrap();
}
async fn selected(p:&Product,o:&SyncMutex<Owner>){
    let list=command(p,o,json!({"stop_native_list":{"request":1,"generation":1}})).await.unwrap();
    let target=list["choices"].as_array().unwrap().iter().find(|r|r["project"]=="真实合成项目").unwrap();
    command(p,o,json!({"stop_native_choose":{"request":2,"generation":1,"index":target["index"]}})).await.unwrap();
}
async fn command(p:&Product,o:&SyncMutex<Owner>,shape:V)->Result<V>{
    let c=serde_json::from_value::<Call>(shape).unwrap();
    handle(&p.app.db,o,Some(p),c).await.1
}
async fn offer(p:&Product,o:&SyncMutex<Owner>)->Result<V>{
    command(p,o,json!({"stop_offer":{"request":3,"generation":1}})).await
}
async fn stop(p:&Product,o:&SyncMutex<Owner>,value:&V)->Result<V>{
    command(p,o,json!({"stop_commit":{"request":4,"generation":1,"offer":value["offer"]}})).await
}
async fn phase(a:&App,id:i64)->(String,i64){
    a.db.run(false,move|c|Ok(c.query_row("SELECT status,json_extract(checkpoint_json,'$.native_background_runtime.stop')
           FROM main.agents WHERE id=?", [id],|r|Ok((r.get(0)?,r.get(1)?)))?)).await.unwrap()
}

#[tokio::test]
async fn background_original_after_completed_parent_stop_receipt_precedes_real_terminal_callback(){
    let (a,p)=setup().await;
    let target=sub::test_start(&a,11,41).await.unwrap();
    let neighbor=sub::test_start(&a,12,42).await.unwrap();
    let target_aid=target.id();let neighbor_aid=neighbor.id();
    parents_done(&a).await;
    let o=SyncMutex::new(Owner::default());selected(&p,&o).await;
    let proposal=offer(&p,&o).await.unwrap();
    assert_eq!(proposal["eligible_background_agents"],1);assert_eq!(proposal["eligible_turns"],0);
    assert!(!target.signalled()&&!neighbor.signalled());
    assert_eq!(phase(&a,target_aid).await,(String::from("running"),0));
    let accepted=stop(&p,&o,&proposal).await.unwrap();
    assert_eq!(accepted["result"],"signal_requested");
    assert_eq!(accepted["background_agents_committed"],1);
    assert_eq!(accepted["background_agents_signalled"],1);
    assert!(accepted["worker_exit"].is_null());
    assert!(target.signalled()&&!neighbor.signalled());
    let receipt=command(&p,&o,json!({"stop_receipt":{"request":5,"generation":1,"offer":proposal["offer"]}})).await.unwrap();
    assert_eq!(receipt["result"],"accepted_delivery_unknown");
    assert_eq!(receipt["background_agents_committed"],1);
    assert!(receipt["read_only"]==true&&receipt["worker_exit"].is_null());
    assert_eq!(phase(&a,target_aid).await,(String::from("running"),1));
    assert!(stop(&p,&o,&proposal).await.is_err());

    let before=a.hub.qa_background_wakes(11);
    target.complete(&a).await.unwrap();
    assert_eq!(phase(&a,target_aid).await,(String::from("cancelled"),1));
    assert_eq!(a.hub.qa_background_wakes(11),before);
    assert_eq!(phase(&a,neighbor_aid).await,(String::from("running"),0));
    neighbor.complete(&a).await.unwrap();
    assert_eq!(phase(&a,neighbor_aid).await,(String::from("completed"),0));
    assert_eq!(a.hub.qa_background_wakes(12),1);
    println!("S17_END actual insertion and private confirmation; accepted/receipt/running then actual terminal callback; no stale wake, neighbor normally completes");
}

#[tokio::test]
async fn real_durable_insert_registration_gap_blocks_other_originals() {
    let (a,p)=setup().await;
    let original=sub::test_start(&a,11,41).await.unwrap();
    let unpaired=sub::test_unregistered(&a,11,41).await.unwrap();
    parents_done(&a).await;
    let o=SyncMutex::new(Owner::default());selected(&p,&o).await;
    let epoch=a.db.write_epoch();
    assert!(offer(&p,&o).await.is_err());
    assert_eq!(a.db.write_epoch(),epoch);
    assert_eq!(phase(&a,unpaired).await,(String::from("running"),0));
    assert!(!original.signalled());
    println!("S17_GAP actual insert before watch registration blocks whole cohort, no writes or dispatch");
}

#[tokio::test]
async fn same_agent_number_new_instance_rejects_old_confirmation_and_callback() {
    let (a,p)=setup().await;
    let old=sub::test_start(&a,11,41).await.unwrap();
    let aid=old.id();
    a.db.run(true,|c|Ok(c.execute("UPDATE main.turns SET status='completed' WHERE id=41",[])?)).await.unwrap();
    let o=SyncMutex::new(Owner::default());selected(&p,&o).await;
    let proposal=offer(&p,&o).await.unwrap();
    old.detach(&a);
    a.db.run(true,move|c|{
        assert_eq!(c.execute("DELETE FROM main.agents WHERE id=?", [aid])?,1);
        c.execute("UPDATE main.turns SET status='running' WHERE id=41",[])?;
        Ok(())
    }).await.unwrap();
    let replacement=sub::test_start(&a,11,41).await.unwrap();
    assert_eq!(replacement.id(),aid);
    parents_done(&a).await;
    let epoch=a.db.write_epoch();
    assert!(stop(&p,&o,&proposal).await.is_err());
    assert!(old.complete(&a).await.is_err());
    assert_eq!(a.db.write_epoch(),epoch);
    assert!(!replacement.signalled());
    assert_eq!(phase(&a,aid).await,(String::from("running"),0));
    assert_eq!(a.hub.qa_background_wakes(11),0);
    println!("S17_SAME exact Arc and durable agent attempt reject same-number replacement and the original late terminal callback");
}

#[tokio::test]
async fn deferred_sqlite_commit_error_leaves_real_background_target_and_signal_untouched(){
    let (a,p)=setup().await;
    let target=sub::test_start(&a,11,41).await.unwrap();
    parents_done(&a).await;
    a.db.run(true,|c|{
      c.execute_batch("CREATE TABLE main.qa_s17_parent(id INTEGER PRIMARY KEY);
        CREATE TABLE main.qa_s17_pending(id INTEGER PRIMARY KEY,p INTEGER NOT NULL
          REFERENCES qa_s17_parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER main.qa_s17_fail AFTER INSERT ON audit_logs
          WHEN NEW.action='native.session.stop.intent'
          BEGIN INSERT INTO qa_s17_pending VALUES(1,999); END;")?;
      Ok(())
    }).await.unwrap();
    let o=SyncMutex::new(Owner::default());selected(&p,&o).await;
    let proposal=offer(&p,&o).await.unwrap();
    let response=stop(&p,&o,&proposal).await.unwrap();
    assert_eq!(response["result"],"not_confirmed");
    assert!(response["dispatch_attempted"]==false);
    assert_eq!(phase(&a,target.id()).await,(String::from("running"),0));
    assert!(!target.signalled());
    println!("S17_COMMIT true deferred SQLite failure rolls back original background stop fact and emits no watch");
}

#[tokio::test]
async fn default_disabled_subagent_runtime_keeps_legacy_registry(){
    assert!(std::env::var("CHATCODER_NATIVE_EXACT_STOP").is_err());
    let d=verification::fixture().await;
    let mut a=crate::assemble(d.clone(),crate::config::Config::new(&d.path,true),
        crate::generation::Engine::init().unwrap(),true).unwrap();
    a.guarded_initial_provider_key=true;
    assert!(crate::subagent_runtime::qa_legacy_registry(&a));
    let p=Product{app:a,delivery:Publication::Capture(Default::default())};
    let o=SyncMutex::new(Owner::default());
    assert!(command(&p,&o,json!({"stop_native_list":{"request":1,"generation":1}})).await.is_err());
    println!("S17_OFF real guarded App compiled in but disabled uses pre-existing registry, native Stop unavailable");
}
