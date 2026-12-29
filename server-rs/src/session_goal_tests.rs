//! Synthetic writer/receipt cases. Nothing here uses a real profile, runtime, or model.
use super::*;
use std::time::Duration;

fn input(method:&str,text:&str)->Input{
    Input{route:PATH,method:method.into(),ids:[("session_id".into(),"17".into())].into(),
        query:Default::default(),body:json!({"text":text})}
}

async fn fixture() -> (tempfile::TempDir,Db,Hub,Arc<SessionLife>){
    let dir=tempfile::tempdir().unwrap();
    let db=Db::start(dir.path().join("goal-synthetic.db"),true,true,false).unwrap();
    db.run_sessions(true,|c,book,delta|{
        assert!(book.tracked());
        c.execute_batch("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
            VALUES(1,'test','/synthetic',0,0,0,0);
            INSERT INTO sessions(id,project_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
            VALUES(17,1,'active',0,'default',0,'none',0),(18,1,'active',0,'default',0,'none',0);")?;
        delta.born(EntityKey::Session(17));
        delta.born(EntityKey::Session(18));
        Ok(())
    }).await.unwrap();
    let book=db.session_book();
    let life=book.get(EntityKey::Session(17)).unwrap();
    let hub=Hub::with_sessions(book);
    (dir,db,hub,life)
}

async fn change(db:&Db,hub:&Hub,life:&Arc<SessionLife>,i:Input)->Result<V>{
    commit_bound(db,hub.clone(),17,life.clone(),move |c|write(c,&i,17)).await
}

#[tokio::test]
async fn confirmed_goal_writes_notify_but_get_and_noop_delete_do_not(){
    let (_dir,db,hub,life)=fixture().await;
    assert_eq!(db.run(false,|c|read(c,17)).await.unwrap()["status"],"none");
    change(&db,&hub,&life,input("DELETE","")).await.unwrap();
    assert_eq!(life.replay_high_water(),0);

    change(&db,&hub,&life,input("POST"," exact ")).await.unwrap();
    // Same-text POST is still an explicit restart; do not suppress its receipt.
    change(&db,&hub,&life,input("POST","exact")).await.unwrap();
    assert_eq!(life.replay_high_water(),2);
    let mut complete=input("DELETE","");
    complete.query.insert("complete".into(),"true".into());
    change(&db,&hub,&life,complete).await.unwrap();
    change(&db,&hub,&life,input("DELETE","")).await.unwrap();
    let out=db.run(false,|c|read(c,17)).await.unwrap();
    assert_eq!(out["status"],"completed");
    assert_eq!(out["text"],"exact");
    assert_eq!(life.replay_high_water(),3);
}

#[tokio::test]
async fn true_sql_commit_failure_and_wrong_life_produce_no_receipt(){
    let (_dir,db,hub,life)=fixture().await;
    let other=db.session_book().get(EntityKey::Session(18)).unwrap();
    let wrong=commit_bound(&db,hub.clone(),17,other,|_|panic!("wrong owner ran")).await;
    assert_eq!(wrong.err().unwrap().0,404);

    // The goal statement succeeds. A deferred foreign-key violation makes COMMIT fail.
    let result=commit_bound(&db,hub,17,life.clone(),|c|{
        c.execute_batch("CREATE TABLE qa_owner(id INTEGER PRIMARY KEY);
            CREATE TABLE qa_dependent(id INTEGER REFERENCES qa_owner(id) DEFERRABLE INITIALLY DEFERRED);
            INSERT INTO qa_dependent VALUES(4);")?;
        let output=write(c,&input("POST","rolled back"),17)?;
        assert!(output.1);
        Ok(output)
    }).await;
    assert!(result.is_err());
    assert_eq!(life.replay_high_water(),0);
    assert_eq!(db.run(false,|c|read(c,17)).await.unwrap()["status"],"none");
}

#[tokio::test]
async fn cancelling_http_waiter_after_write_does_not_discard_the_commit_receipt(){
    let (_dir,db,hub,life)=fixture().await;
    let writer=db.clone();
    let owner=life.clone();
    let (entered,writing)=tokio::sync::oneshot::channel();
    let (release,wait)=std::sync::mpsc::channel();
    let waiter=tokio::spawn(async move{
        commit_bound(&writer,hub,17,owner,move |c|{
            let out=write(c,&input("POST","synthetic"),17)?;
            entered.send(()).unwrap();
            wait.recv_timeout(Duration::from_secs(4)).unwrap();
            Ok(out)
        }).await
    });
    tokio::time::timeout(Duration::from_secs(4),writing).await.unwrap().unwrap();
    assert_eq!(life.replay_high_water(),0);
    waiter.abort();
    assert!(waiter.await.unwrap_err().is_cancelled());
    release.send(()).unwrap();
    // An independent writer cannot overtake the original write or its receipt.
    let out=db.run(true,|c|read(c,17)).await.unwrap();
    assert_eq!(out["status"],"active");
    assert_eq!(life.replay_high_water(),1);
}

#[tokio::test]
async fn goal_ticket_spends_only_in_the_accepted_turn_transaction(){
    let (_dir,db,_hub,life)=fixture().await;
    db.run(true,|c|{
        c.execute_batch("UPDATE sessions SET permission_mode='agent',goal_text='one',goal_status='active',
            goal_created_at='2020-01-01T00:00:00.000+00:00' WHERE id=17;
            INSERT INTO turns(id,session_id,status,inherited,token_usage,completed_at) VALUES(13,17,'completed',0,0,'2021-01-01T00:00:00.000+00:00');")?;
        Ok(())
    }).await.unwrap();
    let ticket=db.run(false,move |c|Ok(Arc::new(Continuation{sid:17,tid:13,cap:max_turns(),
        goal:eligible(c,17,13)?.unwrap(),life:Some(life)}))).await.unwrap();
    let attempting=ticket.clone();
    let rejected:Result<()>=db.run_sessions(true,move |c,book,_|{
        attempting.claim(c,book,17)?;
        Err(fail(409,"subsequent turn intake failed"))
    }).await;
    assert!(rejected.is_err());
    assert_eq!(db.run(false,|c|read(c,17)).await.unwrap()["turns_used"],0);

    let parked=ticket.clone();
    db.run_sessions(true,move |c,book,_|{
        c.execute("UPDATE sessions SET goal_status='cancelled' WHERE id=17",[])?;
        assert!(parked.claim(c,book,17).is_err());
        c.execute("UPDATE sessions SET goal_status='active' WHERE id=17",[])?;
        c.execute("INSERT INTO turns(id,session_id,status,inherited,token_usage) VALUES(14,17,'completed',0,0)",[])?;
        assert!(parked.claim(c,book,17).is_err());
        c.execute("DELETE FROM turns WHERE id=14 AND session_id=17",[])?;
        parked.claim(c,book,17)?;
        assert!(parked.claim(c,book,17).is_err());
        Ok(())
    }).await.unwrap();
    assert_eq!(db.run(false,|c|read(c,17)).await.unwrap()["turns_used"],1);
    db.run_sessions(true,move |c,book,_|{
        // Even an identical-text restart invalidates the old ticket.
        write(c,&input("POST","one"),17)?;
        assert!(ticket.claim(c,book,17).is_err());
        assert_eq!(read(c,17)?["turns_used"],0);
        Ok(())
    }).await.unwrap();
}
