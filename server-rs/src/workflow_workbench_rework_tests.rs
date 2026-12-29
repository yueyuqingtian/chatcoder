//! 合成普通工作台，无模型、真实工作器、调度或外网。只捕获正式事务后的一个真实 Key。
use super::*;
use crate::workflow_pool::Key;

async fn seed_workflow(db:&Db, prefix:i64)->Result<()> {
    db.run(true,move|c|{
        c.execute("INSERT INTO workflow_runs(id,session_id,parent_run_id,kind,title,goal,rationale,
          status,resume_count,rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq,started_at)
          VALUES(?1,11,NULL,'program','本地资料审阅','','','waiting_human',0,0,0,0,'','shared',1,10,'fixture-start')",[prefix+21])?;
        c.execute("INSERT INTO workflow_runs(id,session_id,parent_run_id,kind,package_key,title,goal,rationale,status,resume_count,
           rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq)
           VALUES(?1,11,?2,'flow','review-lane','校验流程','','','waiting_human',0,0,0,0,'','shared',1,0)",
           params![prefix+22,prefix+21])?;
        c.execute("INSERT INTO workflow_nodes(id,run_id,node_key,title,kind,task,status,attempt_no,rework_round,token_used,updated_seq,
           question,rework_to,max_rework,inputs_json,conflict_json) VALUES(?1,?2,'confirm','人工核对','gate','','waiting_human',0,0,0,10,
           '请核对资料','verify',2,'[\"verify\"]','{\"kind\":\"gate\"}')",params![prefix+81,prefix+22])?;
        c.execute("INSERT INTO workflow_nodes(id,run_id,node_key,title,kind,task,status,attempt_no,rework_round,
           token_used,updated_seq) VALUES(?1,?2,'verify','校验清单','verify','','done',1,0,0,9)",params![prefix+82,prefix+22])?;
        c.execute("INSERT INTO audit_logs(session_id,action,detail) VALUES(11,'native.workflow.start',?)",
            [json!({"run_id":prefix+21,"started_at":"fixture-start"})])?;
        Ok(())
    }).await
}
async fn exact_app()->(Db,Product,Arc<SyncMutex<Vec<Key>>>) {
    assert_eq!(std::env::var("CHATCODER_LOCAL_WORKFLOWS").as_deref(),Ok("1"));
    let db=super::verification::fixture().await;
    seed_workflow(&db,0).await.unwrap();
    let config=crate::config::Config::new(&db.path,true);
    let app=crate::assemble(db.clone(),config,crate::generation::Engine::init().unwrap(),true).unwrap();
    let queue=Arc::new(SyncMutex::new(Vec::new()));
    (db,Product{app,delivery:Publication::Capture(queue.clone())},queue)
}
async fn open_workbench(socket:&mut BufReader<TcpStream>,generation:u64,base:u64) {
    use super::verification::call;
    let stage=call(socket,json!({"offer":{"request":base,"generation":generation,"project":5,"session":11}})).await;
    assert_eq!(stage["data"]["scope"]["session"],11);
    let bound=call(socket,json!({"confirm":{"request":base+1,"generation":generation,"offer":stage["data"]["offer"]}})).await;
    assert_eq!(bound["data"]["host_owned"],true);
}
async fn state(db:&Db)->(String,i64,i64,i64) {
    db.run(false,|c|Ok((
        c.query_row("SELECT status FROM workflow_nodes WHERE id=82",[],|r|r.get(0))?,
        c.query_row("SELECT last_seq FROM workflow_runs WHERE id=21",[],|r|r.get(0))?,
        c.query_row("SELECT count(*) FROM workflow_events",[],|r|r.get(0))?,
        c.query_row("SELECT count(*) FROM audit_logs WHERE action='native.workflow.rework.accepted'",[],|r|r.get(0))?
    ))).await.unwrap()
}
#[tokio::test]
async fn actual_native_transaction_single_queue_and_only_reads_to_reconcile_lost_reply() {
    use super::verification::{call,peer};
    let (db,app,queue)=exact_app().await;
    let ready=listen(db.clone(),Some(app)).await.unwrap();
    let mut socket=peer(&ready).await;
    open_workbench(&mut socket,1,1).await;
    let before=state(&db).await;
    let proposed=call(&mut socket,json!({"rework_offer":{"request":3,"generation":1}})).await;
    let t=&proposed["data"]["target"];
    assert_eq!((t["project_id"].as_i64(),t["session_id"].as_i64(),t["program_id"].as_i64(),
        t["source_id"].as_i64(),t["target_id"].as_i64()),(Some(5),Some(11),Some(21),Some(81),Some(82)));
    assert_eq!(t["target"],"校验清单");
    let old=proposed["data"]["offer"].clone();
    let cancel=call(&mut socket,json!({"rework_drop":{"request":4,"generation":1,"offer":old}})).await;
    assert_eq!(cancel["ok"],true);
    assert_eq!(call(&mut socket,json!({"rework_commit":{"request":5,"generation":1,"offer":old}})).await["ok"],false);
    assert_eq!(state(&db).await,before);
    let ready=call(&mut socket,json!({"rework_offer":{"request":6,"generation":1}})).await;
    let token=ready["data"]["offer"].clone();
    assert_ne!(token,old);
    let response=call(&mut socket,json!({"rework_commit":{"request":7,"generation":1,"offer":token}})).await;
    assert_eq!(response["ok"],true,"{response}");
    // 产品事务确已完成，此处模拟调用方丢掉回应，只有唯读回执被用来恢复。
    let proof=call(&mut socket,json!({"rework_receipt":{"request":8,"generation":1,"offer":token}})).await;
    assert_eq!(proof["data"],response["data"]);
    let actual=state(&db).await;
    assert_eq!(actual.0,"queued");
    assert_eq!(actual.3,1);
    assert!(actual.1>before.1&&actual.2>before.2);
    let jobs=queue.lock().unwrap().clone();
    assert_eq!(jobs.len(),1);
    assert_eq!((jobs[0].sid,jobs[0].pid,jobs[0].fid,jobs[0].nid),(11,21,22,82));
    assert_eq!(call(&mut socket,json!({"rework_commit":{"request":9,"generation":1,"offer":token}})).await["ok"],false);
    let same=call(&mut socket,json!({"rework_receipt":{"request":10,"generation":1,"offer":token}})).await;
    assert_eq!(same["data"],proof["data"]);
    assert_eq!(state(&db).await,actual);
    assert_eq!(*queue.lock().unwrap(),jobs);
}

#[tokio::test]
async fn navigation_stale_target_multiple_choices_and_commands_cannot_queue() {
    use super::verification::{call,peer};
    let (db,app,queue)=exact_app().await;
    let ready=listen(db.clone(),Some(app)).await.unwrap();
    let mut socket=peer(&ready).await;
    open_workbench(&mut socket,1,1).await;
    let before=state(&db).await;
    let p=call(&mut socket,json!({"rework_offer":{"request":3,"generation":1}})).await;
    let token=p["data"]["offer"].clone();
    assert!(token.is_string());
    send(&mut socket,&json!({"revoke":{"generation":2}})).await.unwrap();
    assert_eq!(call(&mut socket,json!({"rework_commit":{"request":4,"generation":1,"offer":token}})).await["ok"],false);
    open_workbench(&mut socket,3,5).await;
    let p=call(&mut socket,json!({"rework_offer":{"request":7,"generation":3}})).await;
    assert_eq!(p["ok"],true);
    assert_eq!(p["data"]["target"]["target_id"],82);
    db.run(true,|c|{
        c.execute("INSERT INTO workflow_nodes(id,run_id,node_key,title,kind,task,status,attempt_no,rework_round,
           token_used,updated_seq) VALUES(83,22,'new-target','新的实际目标','verify','','done',1,0,0,9)",[])?;
        c.execute("UPDATE workflow_nodes SET rework_to='new-target' WHERE id=81",[])?;
        Ok(())
    }).await.unwrap();
    assert_eq!(call(&mut socket,json!({"rework_commit":{"request":8,"generation":3,"offer":p["data"]["offer"]}})).await["ok"],false);
    db.run(true,|c|{
        c.execute("UPDATE workflow_nodes SET rework_to='verify' WHERE id=81",[])?;
        c.execute("DELETE FROM workflow_nodes WHERE id=83",[])?;
        Ok(())
    }).await.unwrap();
    db.run(true,|c|{c.execute("UPDATE workflow_nodes SET commands_json='[\"synthetic-command-never-run\"]' WHERE id=82",[])?;Ok(())}).await.unwrap();
    open_workbench(&mut socket,4,9).await;
    assert_eq!(call(&mut socket,json!({"rework_offer":{"request":11,"generation":4}})).await["ok"],false);
    db.run(true,|c|{
        c.execute("UPDATE workflow_nodes SET rework_to='verify' WHERE id=81",[])?;
        c.execute("DELETE FROM workflow_nodes WHERE id=83",[])?;
        Ok(())
    }).await.unwrap();
    db.run(true,|c|{c.execute("UPDATE workflow_nodes SET commands_json=NULL WHERE id=82",[])?;Ok(())}).await.unwrap();
    seed_workflow(&db,100).await.unwrap();
    open_workbench(&mut socket,5,12).await;
    assert_eq!(call(&mut socket,json!({"rework_offer":{"request":14,"generation":5}})).await["ok"],false);
    db.run(true,|c|{
        c.execute("UPDATE workflow_nodes SET inputs_json='[]' WHERE id=81",[])?;
        c.execute("UPDATE workflow_runs SET status='paused' WHERE id=121",[])?;
        Ok(())
    }).await.unwrap();
    open_workbench(&mut socket,6,15).await;
    // The configured gate can reopen immediately without depending on the
    // target. It must not leave a durable queued job that cannot be handed off.
    assert_eq!(call(&mut socket,json!({"rework_offer":{"request":17,"generation":6}})).await["ok"],false);
    assert_eq!(state(&db).await,before);
    assert!(queue.lock().unwrap().is_empty());
}

// QA 只借合成数据库与捕获器，实际托管、私链、工作台绑定和正式事务并未替换。
#[tokio::test]
#[ignore = "requires selected native synthetic process fixture"]
async fn launch_synthetic_rework_child() {
    assert_eq!(std::env::var("CHATCODER_QA_R07_BIND_ONLY").as_deref(),Ok("1"));
    let (db,app,queue)=exact_app().await;
    let ready=listen(db.clone(),Some(app)).await.unwrap();
    println!("\nR07-SYNTHETIC-READY {ready}");
    let wait=tokio::task::spawn_blocking(||{
        let mut l=String::new();let _=std::io::stdin().read_line(&mut l);
    });
    timeout(Duration::from_secs(50),wait).await.unwrap().unwrap();
    let state=state(&db).await;
    let jobs=queue.lock().unwrap();
    assert_eq!(jobs.len(),1);
    let job=jobs[0];
    assert_eq!((job.sid,job.pid,job.fid,job.nid),(11,21,22,82));
    assert_eq!(state.0,"queued");
    assert_eq!(state.3,1);
    println!("\nR07-QUEUE-PROOF {}",json!({"job":{"session":job.sid,"program":job.pid,
        "flow":job.fid,"target":job.nid,"sequence":job.seq},"status":state.0,
        "durable_receipts":state.3,"publication":"capture-no-worker"}));
}


#[tokio::test]
async fn obsolete_receipt_is_never_reported_for_external_same_id_replacement() {
    use super::verification::{call,peer};
    let (db,app,queue)=exact_app().await;
    let ready=listen(db.clone(),Some(app)).await.unwrap();
    let mut socket=peer(&ready).await;
    open_workbench(&mut socket,1,1).await;
    let p=call(&mut socket,json!({"rework_offer":{"request":3,"generation":1}})).await;
    let old=p["data"]["offer"].clone();
    let before_any_queue=state(&db).await;
    let replacement=Connection::open(&db.path).unwrap();
    replacement.execute_batch("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;
       CREATE TEMP TABLE saved_project AS SELECT * FROM main.projects WHERE id=5;
       DELETE FROM main.projects WHERE id=5; INSERT INTO main.projects SELECT * FROM saved_project;
       DROP TABLE saved_project; COMMIT;").unwrap();
    assert_eq!(call(&mut socket,json!({"rework_commit":{"request":4,"generation":1,"offer":old}})).await["ok"],false);
    assert_eq!(state(&db).await,before_any_queue);
    open_workbench(&mut socket,2,5).await;
    let p=call(&mut socket,json!({"rework_offer":{"request":7,"generation":2}})).await;
    let token=p["data"]["offer"].clone();
    assert_eq!(call(&mut socket,json!({"rework_commit":{"request":8,"generation":2,"offer":token}})).await["ok"],true);
    let before=state(&db).await;
    let replacement=Connection::open(&db.path).unwrap();
    replacement.execute_batch("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;
       CREATE TEMP TABLE saved AS SELECT * FROM main.sessions WHERE id=11;
       DELETE FROM main.sessions WHERE id=11; INSERT INTO main.sessions SELECT * FROM saved;
       DROP TABLE saved; COMMIT;").unwrap();
    assert_eq!(call(&mut socket,json!({"rework_receipt":{"request":9,"generation":2,"offer":token}})).await["ok"],false);
    assert_eq!(call(&mut socket,json!({"status":{"request":10,"generation":2}})).await["ok"],false);
    assert_eq!(state(&db).await,before);
    assert_eq!(queue.lock().unwrap().len(),1);
}


#[tokio::test]
async fn two_submissions_waiting_for_the_actual_sqlite_writer_accept_only_one() {
    use super::verification::{call,peer,receive};
    let (db,app,captured)=exact_app().await;
    let ready=listen(db.clone(),Some(app)).await.unwrap();
    let mut socket=peer(&ready).await;
    open_workbench(&mut socket,1,1).await;
    let p=call(&mut socket,json!({"rework_offer":{"request":3,"generation":1}})).await;
    assert_eq!(p["ok"],true);
    let token=p["data"]["offer"].clone();
    let hold=Connection::open(&db.path).unwrap();
    hold.execute_batch("BEGIN IMMEDIATE;").unwrap();
    send(&mut socket,&json!({"rework_commit":{"request":4,"generation":1,"offer":token}})).await.unwrap();
    send(&mut socket,&json!({"rework_commit":{"request":5,"generation":1,"offer":token}})).await.unwrap();
    // 两次请求都在同一条已认证的正式线路。验证第一份结果被真实 SQLite 写锁挡住。
    assert!(timeout(Duration::from_millis(80),line(&mut socket)).await.is_err());
    hold.execute_batch("ROLLBACK;").unwrap();
    let a=receive(&mut socket).await;
    let b=receive(&mut socket).await;
    assert_eq!(a["request"],4);
    assert_eq!(a["data"]["accepted"],true,"{a}");
    assert_eq!(b["request"],5);
    assert_eq!(b["ok"],false);
    let after=state(&db).await;
    assert_eq!(after.0,"queued");
    assert_eq!(after.3,1);
    assert_eq!(captured.lock().unwrap().len(),1);
}

#[tokio::test]
async fn revoke_while_commit_waits_for_the_real_writer_cannot_queue() {
    use super::verification::{call,peer,receive};
    let (db,app,captured)=exact_app().await;
    let ready=listen(db.clone(),Some(app)).await.unwrap();
    let mut socket=peer(&ready).await;
    open_workbench(&mut socket,1,1).await;
    let initial=state(&db).await;
    let p=call(&mut socket,json!({"rework_offer":{"request":3,"generation":1}})).await;
    assert_eq!(p["ok"],true);
    let hold=Connection::open(&db.path).unwrap();
    hold.execute_batch("BEGIN IMMEDIATE;").unwrap();
    send(&mut socket,&json!({"rework_commit":{"request":4,"generation":1,"offer":p["data"]["offer"]}})).await.unwrap();
    assert!(timeout(Duration::from_millis(75),line(&mut socket)).await.is_err());
    send(&mut socket,&json!({"revoke":{"generation":2}})).await.unwrap();
    // 独立 intake 不等 writer；给同机本地管道可观察的处理余量再放锁。
    assert!(timeout(Duration::from_millis(100),line(&mut socket)).await.is_err());
    hold.execute_batch("ROLLBACK;").unwrap();
    let answer=receive(&mut socket).await;
    assert_eq!(answer["request"],4);
    assert_eq!(answer["ok"],false);
    assert_eq!(state(&db).await,initial);
    assert!(captured.lock().unwrap().is_empty());
}

async fn prepared_for_dispatch(db:&Db,product:&Product)
    ->(Pending,Scope,ReceiptOnly,Stamp,rework::QueueIdentity) {
    let owner=SyncMutex::new(Owner::default());
    let (_,open)=handle(db,&owner,Some(product),Call::Offer{
        request:1,generation:1,project:5,session:11
    }).await;
    let open=open.unwrap();
    let (_,attached)=handle(db,&owner,Some(product),Call::Confirm{
        request:2,generation:1,offer:open["offer"].as_str().unwrap().into()
    }).await;
    assert_eq!(attached.unwrap()["host_owned"],true);
    let (_,prepare)=handle(db,&owner,Some(product),Call::ReworkOffer{request:3,generation:1}).await;
    assert!(prepare.is_ok());
    let mut inner=owner.lock().unwrap();
    let a=inner.attached.as_mut().unwrap();
    let p=a.review.take().unwrap();
    let stamp=Stamp{epoch:p.pending.writer_epoch+1,version:p.pending.data_version};
    let key=p.pending.receipt_only();
    let identity=rework::QueueIdentity::new(p.rows,&p.pending.offer);
    (p.pending,a.scope.clone(),key,stamp,identity)
}

#[tokio::test]
async fn external_entity_change_after_commit_prevents_direct_success_and_ambiguous_dispatch() {
    let (db,product,queue)=exact_app().await;
    let (pending,scope,key,stamp,identity)=prepared_for_dispatch(&db,&product).await;
    let watched=db.clone();
    let check=rework::check_in_tx(identity.clone(),scope.clone(),key.clone(),stamp.version);
    let result=commit_after_native_confirmation(&product.app,NativeAccepted{pending},product.delivery,check,
        move|seq,job|async move{
            let ch=Connection::open(&watched.path)?;
            ch.execute_batch("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;
               CREATE TEMP TABLE old_project AS SELECT * FROM main.projects WHERE id=5;
               DELETE FROM main.projects WHERE id=5; INSERT INTO main.projects SELECT * FROM old_project;
               DROP TABLE old_project; COMMIT;")?;
            assert!(seq>10);
            rework::prove_dispatch(&watched,key,scope,stamp,identity,seq,job,crate::supervisor::Supervisor::default()).await
        }).await;
    assert!(result.is_err());
    let actual=state(&db).await;
    assert_eq!(actual.0,"queued");
    assert_eq!(actual.3,1);
    assert!(queue.lock().unwrap().is_empty());
}

#[tokio::test]
async fn normal_unrelated_project_writes_after_commit_do_not_suppress_the_exact_job() {
    let (db,product,queue)=exact_app().await;
    let (pending,scope,key,stamp,identity)=prepared_for_dispatch(&db,&product).await;
    let own=db.clone();
    let check=rework::check_in_tx(identity.clone(),scope.clone(),key.clone(),stamp.version);
    let result=commit_after_native_confirmation(&product.app,NativeAccepted{pending},product.delivery,check,
        move|seq,job|async move{
            assert_eq!(state(&own).await.3,1);
            let writer=own.clone();
            let (ready,wait)=tokio::sync::oneshot::channel();
            let lock=tokio::spawn(async move {
                writer.run(true,move|c|{
                    c.execute("UPDATE projects SET name='另一个项目正在更新' WHERE id=6",[])?;
                    c.execute("UPDATE sessions SET title='另一个会话正在更新' WHERE id=12",[])?;
                    c.execute("UPDATE sessions SET title='同一原始会话的新标题' WHERE id=11",[])?;
                    let _=ready.send(());
                    std::thread::sleep(Duration::from_millis(1125));
                    Ok(())
                }).await
            });
            wait.await.map_err(|_|unavailable())?;
            let start=Instant::now();
            let published=rework::prove_dispatch(&own,key,scope,stamp,identity,seq,job,crate::supervisor::Supervisor::default()).await;
            lock.await.map_err(|_|unavailable())??;
            assert!(start.elapsed()>=Duration::from_millis(950));
            assert!(own.write_epoch()>stamp.epoch);
            published
        }).await;
    assert!(result.is_ok(),"{:?}",result.err());
    let post=state(&db).await;
    let jobs=queue.lock().unwrap();
    assert_eq!(jobs.len(),1);
    assert_eq!((jobs[0].sid,jobs[0].pid,jobs[0].fid,jobs[0].nid),(11,21,22,82));
    assert_eq!((post.0.as_str(),post.3),("queued",1));
    let diagnostic=db.run(false,|c|Ok(c.query_row(
        "SELECT json_extract(detail,'$.queued_job.seq') FROM audit_logs WHERE action='native.workflow.rework.accepted'",
        [],|r|r.get::<_,i64>(0))?)).await.unwrap();
    assert_eq!(diagnostic,jobs[0].seq);
}

#[tokio::test]
async fn guarded_real_claim_rejects_same_id_target_replacement_even_by_the_formal_writer() {
    let (db,product,queue)=exact_app().await;
    let (pending,scope,key,stamp,identity)=prepared_for_dispatch(&db,&product).await;
    let own=db.clone();
    let check=rework::check_in_tx(identity.clone(),scope.clone(),key.clone(),stamp.version);
    let result=commit_after_native_confirmation(&product.app,NativeAccepted{pending},product.delivery,check,
        move|seq,job|async move{
            let (_,claim)=rework::prove_dispatch(&own,key,scope,stamp,identity,seq,job,crate::supervisor::Supervisor::default()).await?;
            // In-process writer: data_version stays the same and all fields
            // (including updated_seq) are identical, so only the row watch can
            // ensure the former Key is never claimed by the replacement.
            own.run(true,|c|{
                c.execute_batch("CREATE TEMP TABLE saved_target AS SELECT * FROM main.workflow_nodes WHERE id=82;
                  DELETE FROM main.workflow_nodes WHERE id=82;
                  INSERT INTO main.workflow_nodes SELECT * FROM saved_target; DROP TABLE saved_target;")?;
                Ok(())
            }).await?;
            let denied=own.run_sessions(true,move|c,b,_|claim(c,b)).await;
            assert!(denied.is_err());
            Err::<(Stamp,crate::workflow_model::WorkbenchClaim),_>(changed())
        }).await;
    assert!(result.is_err());
    assert_eq!(state(&db).await.3,1);
    assert!(queue.lock().unwrap().is_empty());
}

#[tokio::test]
async fn receipt_history_remains_readable_when_the_approved_target_finishes_normally() {
    use super::verification::{call,peer};
    let (db,app,queue)=exact_app().await;
    let ready=listen(db.clone(),Some(app)).await.unwrap();
    let mut socket=peer(&ready).await;
    open_workbench(&mut socket,1,1).await;
    let p=call(&mut socket,json!({"rework_offer":{"request":3,"generation":1}})).await;
    let key=p["data"]["offer"].clone();
    let accepted=call(&mut socket,json!({"rework_commit":{"request":4,"generation":1,"offer":key}})).await;
    assert_eq!(accepted["data"]["accepted"],true);
    db.run(true,|c|{c.execute("UPDATE workflow_nodes SET status='done' WHERE id=82",[])?;Ok(())}).await.unwrap();
    let proof=call(&mut socket,json!({"rework_receipt":{"request":5,"generation":1,"offer":key}})).await;
    assert_eq!(proof["data"],accepted["data"]); // still history, not another dispatch
    assert_eq!(state(&db).await.3,1);
    assert_eq!(queue.lock().unwrap().len(),1);
}


#[tokio::test]
async fn host_shutdown_cancels_publication_checks_without_replaying_or_erasing_committed_job() {
    let (db,product,queue)=exact_app().await;
    let (mut pending,scope,key,stamp,identity)=prepared_for_dispatch(&db,&product).await;
    let watched=db.clone();
    let host=product.app.supervisor.clone();
    pending.issued=Instant::now();
    let check=rework::check_in_tx(identity.clone(),scope.clone(),key.clone(),stamp.version);
    let result=commit_after_native_confirmation(&product.app,NativeAccepted{pending},product.delivery,check,
        move|seq,job|async move{
            assert_eq!(state(&watched).await.3,1);
            host.close();
            rework::prove_dispatch(&watched,key,scope,stamp,identity,seq,job,host).await
        }).await;
    assert!(result.is_err());
    let pending=state(&db).await;
    assert_eq!((pending.0.as_str(),pending.3),("queued",1));
    assert!(queue.lock().unwrap().is_empty());
}
