use super::*;
use crate::ordinary_job_admission_default_test::catalog;
use crate::store::{Connection, V, json, rows, fail};

const A: Scope=Scope {project:5,session:11,turn:42};
const B: Scope=Scope {project:6,session:12,turn:43};

fn blank() -> (tempfile::TempDir, Approval) {
    let d=tempfile::Builder::new().prefix("s11-isolated-approval-").tempdir().unwrap();
    let db=Db::start_scoped(d.path().join("synthetic.sqlite3"),true,true,false,true).unwrap();
    assert!(db.session_book().tracked());
    assert!(db.writable());
    (d, Approval(Arc::new(Local { db,slots:Mutex::new(BTreeMap::new()) })))
}

async fn seed(a:&Approval) {
    a.0.db.run_sessions(true,|c,_,delta| {
        c.execute_batch("INSERT INTO main.projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
            VALUES(5,'synthetic A','d:/s11-a',0,0,0,0),(6,'synthetic B','d:/s11-b',0,0,0,0);
            INSERT INTO main.sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
            VALUES(11,5,'synth A','active',0,'default',0,'none',0),(12,6,'synth B','active',0,'default',0,'none',0);
            INSERT INTO main.turns(id,session_id,status,token_usage,inherited)
            VALUES(42,11,'running',0,0),(43,12,'running',0,0);")?;
        for id in [11,12] { delta.born(crate::session_life::EntityKey::Session(id)); }
        Ok(())
    }).await.unwrap()
}

async fn configured() -> (tempfile::TempDir, Approval, Owner) {
    let (d,p)=blank();
    p.install_new_copy().await.unwrap();
    seed(&p).await;
    let o=p.claim(0).await.unwrap();
    (d,p,o)
}

async fn business(db:&Db)->V {
    db.run(false,|c|Ok(json!({
        "projects":rows(c,"SELECT * FROM main.projects ORDER BY id",[])?,
        "sessions":rows(c,"SELECT * FROM main.sessions ORDER BY id",[])?,
        "turns":rows(c,"SELECT * FROM main.turns ORDER BY id",[])?,
        "audit":rows(c,"SELECT * FROM main.audit_logs ORDER BY id",[])?
    }))).await.unwrap()
}

async fn ledger_state(db:&Db)->V {
    db.run(false,|c|Ok(json!({
        "root":rows(c,"SELECT * FROM main.cc_oj_v1_state",[])?,
        "entities":rows(c,"SELECT * FROM main.cc_oj_v1_entity ORDER BY domain,eid",[])?,
        "heads":rows(c,"SELECT * FROM main.cc_oj_v1_head ORDER BY session,turn",[])?,
        "attempts":rows(c,"SELECT * FROM main.cc_oj_v1_attempt ORDER BY attempt",[])?
    }))).await.unwrap()
}

#[tokio::test]
async fn optional_install_is_transactional_fresh_copy_only_and_does_not_arm_on_reopen() {
    let (d,p)=blank(); let db=&p.0.db;
    let base=business(db).await;
    let rolled=db.run(true,|c| {
        ledger::install(c)?;
        Err::<(),_>(fail(409,"synthetic rollback after DDL"))
    }).await;
    assert!(rolled.is_err());
    assert_eq!((db.write_epoch(),catalog(db).await,business(db).await),(0,json!([]),base.clone()));
    assert!(p.claim(0).await.is_err(), "not installed; no implicit migration");
    p.install_new_copy().await.unwrap();
    let after=ledger_state(db).await;
    assert_eq!(after["root"],json!([{"singleton":1,"version":1,"serial":0,"owner":0}]));
    assert_eq!(catalog(db).await.as_array().unwrap().len(),13);
    assert_eq!(business(db).await,base);
    assert!(p.install_new_copy().await.is_err());
    let disk=Db::start_scoped(d.path().join("synthetic.sqlite3"),false,false,false,false).unwrap();
    assert_eq!(ledger_state(&disk).await,after);
    assert_eq!(disk.write_epoch(),0);
    assert_eq!(descriptor()["whole_session_stop"],false);
    let (_other,p)=blank();
    seed(&p).await;
    let reads=business(&p.0.db).await;
    assert!(p.install_new_copy().await.is_err());
    assert_eq!((catalog(&p.0.db).await,business(&p.0.db).await),(json!([]),reads));
    println!("S11_INSTALL ddl+triggers rollback empty; explicit fresh only; reopened separately read-only, owner=0, startup unarmed");
}

#[tokio::test]
async fn reserve_attach_finish_require_exact_ordinary_identity_and_keep_neighbor() {
    let (_d,p,o)=configured().await; let db=&p.0.db;
    let base=business(db).await;
    let left=o.reserve_ordinary(A).await.unwrap();
    let right=o.reserve_ordinary(B).await.unwrap();
    assert!(o.reserve_ordinary(A).await.is_err(), "same owner/scope active");
    assert!(o.reserve_ordinary(Scope{project:6,..A}).await.is_err());
    assert_eq!(o.observe(&left).await.unwrap(),Observation::Reserved);
    let holder=o.attach_local(&left).await.unwrap();
    let _other=o.attach_local(&right).await.unwrap();
    assert_eq!(o.observe(&left).await.unwrap(),Observation::ExactLocalAdvisory);
    let epoch=db.write_epoch();
    assert_eq!(o.attach_local(&left).await.err().unwrap().progress,Progress::NoAttemptedWrite);
    assert_eq!(db.write_epoch(),epoch);
    o.record_finish(&holder).await.unwrap();
    assert_eq!(o.observe(&left).await.unwrap(),Observation::FinishedRecorded);
    assert_eq!(o.observe(&right).await.unwrap(),Observation::ExactLocalAdvisory);
    let after=ledger_state(db).await;
    let end=db.write_epoch();
    assert_eq!(o.record_finish(&holder).await.err().unwrap().progress,Progress::NoAttemptedWrite);
    assert_eq!((ledger_state(db).await,db.write_epoch(),business(db).await),(after,end,base));
    println!("S11_EXACT confirmed exact opaque local holder; neighbor preserved; read+replay zero edits; ledger finish alone");
}

#[tokio::test]
async fn owner_cas_cross_database_and_old_same_number_finish_fail_closed() {
    let (_d,p,a)=configured().await;
    let old=a.reserve_ordinary(A).await.unwrap();
    let holder=a.attach_local(&old).await.unwrap();
    assert!(p.claim(0).await.is_err());
    let b=p.claim(a.generation).await.unwrap();
    assert!(p.claim(a.generation).await.is_err());
    let new=b.reserve_ordinary(A).await.unwrap();
    assert!(new.attempt>old.attempt && new.owner.generation>old.owner.generation);
    let _new=b.attach_local(&new).await.unwrap();
    assert_eq!(a.observe(&old).await.unwrap(),Observation::NotCurrent);
    assert!(a.record_finish(&holder).await.is_err());
    assert!(b.record_finish(&holder).await.is_err());
    let (_other,_p,foreign)=configured().await;
    let foreign_same_numbers=foreign.reserve_ordinary(A).await.unwrap();
    assert_eq!((foreign_same_numbers.attempt,foreign.generation),(old.attempt,a.generation));
    assert_eq!(a.attach_local(&foreign_same_numbers).await.err().unwrap().progress,Progress::NoAttemptedWrite);
    assert_eq!(b.observe(&new).await.unwrap(),Observation::ExactLocalAdvisory);
    println!("S11_OWNER strict owner CAS; new same ID remains; foreign database identical numeric ids still denied");
}

#[tokio::test]
async fn external_wal_same_number_and_scope_a_b_a_invalidate_exact_advisory() {
    let (_d,p,o)=configured().await;
    let base=business(&p.0.db).await;
    let neighbor=o.reserve_ordinary(B).await.unwrap();
    let _neighbor=o.attach_local(&neighbor).await.unwrap();
    for sql in [
        "INSERT OR REPLACE INTO main.turns SELECT * FROM main.turns WHERE id=42",
        "INSERT OR REPLACE INTO main.sessions SELECT * FROM main.sessions WHERE id=11",
        "INSERT OR REPLACE INTO main.projects SELECT * FROM main.projects WHERE id=5",
        "BEGIN IMMEDIATE; UPDATE main.sessions SET workspace_root='temporary' WHERE id=11;
          UPDATE main.sessions SET workspace_root=NULL WHERE id=11; COMMIT",
        "BEGIN IMMEDIATE; UPDATE main.turns SET status='completed' WHERE id=42;
          UPDATE main.turns SET status='running' WHERE id=42; COMMIT",
    ] {
        let r=o.reserve_ordinary(A).await.unwrap();
        let h=o.attach_local(&r).await.unwrap();
        let path=p.0.db.path.clone();
        tokio::task::spawn_blocking(move||Connection::open(path).unwrap().execute_batch(sql).unwrap()).await.unwrap();
        assert_eq!(o.observe(&r).await.unwrap(),Observation::NotCurrent);
        assert_eq!(o.record_finish(&h).await.err().unwrap().progress,Progress::NoAttemptedWrite);
        assert_eq!(o.observe(&neighbor).await.unwrap(),Observation::ExactLocalAdvisory);
    }
    assert_eq!(business(&p.0.db).await,base);
    println!("S11_EXTERNAL separate SQLite WAL connection: same project/session/turn ID plus A→B→A, neighbor unchanged");
}

#[tokio::test]
async fn committed_unpaired_is_read_only_reconciliation_never_replayed() {
    let (_d,p,o)=configured().await;
    let r=o.reserve_ordinary(A).await.unwrap();
    let row=r.clone();
    // Deliberately stop the isolated producer immediately after durable commit.
    p.0.db.run(true,move|c|ledger::replace_phase(c,&row,Phase::Reserved,Phase::Attached)).await.unwrap();
    let before=ledger_state(&p.0.db).await; let epoch=p.0.db.write_epoch();
    assert_eq!(o.observe(&r).await.unwrap(),Observation::AttachedUnpaired);
    assert_eq!(o.attach_local(&r).await.err().unwrap().progress,Progress::NoAttemptedWrite);
    assert_eq!((ledger_state(&p.0.db).await,p.0.db.write_epoch()),(before,epoch));
    assert!(p.0.slots.lock().await.is_empty());
    assert_eq!(descriptor()["whole_session_stop"],false);
    println!("S11_UNPAIRED attached durable/no runtime identity is unknown to any future stop; lookup never replays");
}

#[tokio::test]
async fn actual_writer_wait_error_is_unknown_without_actions_and_recovers() {
    let (_d,p,o)=configured().await;
    let r=o.reserve_ordinary(A).await.unwrap();
    let prior=ledger_state(&p.0.db).await;
    let (started,notice)=tokio::sync::oneshot::channel();
    let (release,wait)=std::sync::mpsc::channel();
    let db=p.0.db.clone();
    let holding=tokio::spawn(async move{
        db.run(true,move|_| {
            started.send(()).unwrap();
            wait.recv_timeout(std::time::Duration::from_secs(4)).unwrap();
            Err::<(),_>(fail(409,"release pre-acquired synthetic writer without commit"))
        }).await
    });
    notice.await.unwrap();
    let epoch=p.0.db.write_epoch();
    let actual=o.observe(&r).await.unwrap_err();
    release.send(()).unwrap();
    assert!(holding.await.unwrap().is_err());
    assert_eq!(actual,Unknown{stage:Step::Observe,progress:Progress::NoAttemptedWrite,cause:Cause::Unavailable});
    assert_eq!(o.observe(&r).await.unwrap(),Observation::Reserved);
    assert_eq!((ledger_state(&p.0.db).await,p.0.db.write_epoch()),(prior,epoch));
    println!("S11_WAIT real Store writer blocked; structured unknown(no attempted write); follow-up read exact");
}


#[tokio::test]
async fn actual_external_wal_during_one_writer_snapshot_is_rejected() {
    let (_d,p,o)=configured().await;
    let r=o.reserve_ordinary(A).await.unwrap();
    let original=ledger_state(&p.0.db).await;
    let at=p.0.db.write_epoch();
    let (hit,reached)=tokio::sync::oneshot::channel();
    let (release,resume)=std::sync::mpsc::channel();
    let db=p.0.db.clone(); let copied=r.clone();
    let reading=tokio::spawn(async move{
        db.observe_ordinary_admission(None,move|c,_|{
            let initial=ledger::current(c,&copied)?;
            hit.send(()).unwrap();
            resume.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
            let again=ledger::current(c,&copied)?;
            assert_eq!(initial,again);
            Ok(initial)
        }).await.map_err(|e|lost(Step::Observe,Progress::NoAttemptedWrite,e))
    });
    reached.await.unwrap();
    let path=p.0.db.path.clone();
    tokio::task::spawn_blocking(move|| {
        Connection::open(path).unwrap().execute("UPDATE main.projects SET name='synthetic external WAL' WHERE id=6",[]).unwrap()
    }).await.unwrap();
    release.send(()).unwrap();
    assert_eq!(reading.await.unwrap().unwrap_err(),
        Unknown {stage:Step::Observe,progress:Progress::NoAttemptedWrite,cause:Cause::Stale});
    assert_eq!(o.observe(&r).await.unwrap(),Observation::Reserved);
    assert_eq!((ledger_state(&p.0.db).await,p.0.db.write_epoch()),(original,at));
    println!("S11_WAL separate writer committed inside identical writer read snapshot; structured stale/no attempted write");
}
