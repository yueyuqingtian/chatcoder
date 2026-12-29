use super::*;
use rusqlite::TransactionBehavior;

fn view() -> Arc<HostView> {
    let db=Connection::open_in_memory().unwrap();
    seed_normal(&db);
    real_view(&db,5,11)
}
fn key(v:Arc<HostView>) -> ReceiptOnly {
    ReceiptOnly{view:v,program:21,source:81,target:82,lookup:[19;32]}
}
#[test]
fn read_receipt_after_rollback_and_commit_is_exact_and_non_mutating() {
    let mut c=Connection::open_in_memory().unwrap();
    c.execute_batch("CREATE TABLE audit_logs (id INTEGER PRIMARY KEY, session_id INTEGER, action TEXT, detail JSON);
        CREATE TABLE workflow_probe(value INTEGER); INSERT INTO workflow_probe VALUES(0);
        INSERT INTO audit_logs(session_id,action,detail)
        VALUES (11,'native.workflow.rework.accepted','{malformed');").unwrap();
    let k=key(view());
    assert_eq!(receipt(&c,&k).unwrap(),None);
    {
        let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
        tx.execute("UPDATE workflow_probe SET value=123",[]).unwrap();
        record(&tx,&k,101).unwrap();
    }
    assert_eq!(receipt(&c,&k).unwrap(),None);
    assert_eq!(c.query_row("SELECT value FROM workflow_probe",[],|r|r.get::<_,i64>(0)).unwrap(),0);
    {
        let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
        tx.execute("UPDATE workflow_probe SET value=123",[]).unwrap();
        record(&tx,&k,101).unwrap();
        tx.commit().unwrap();
    }
    let writes=c.total_changes();
    assert_eq!(receipt(&c,&k).unwrap(),Some(101));
    assert_eq!(receipt(&c,&k).unwrap(),Some(101));
    assert_eq!(receipt(&c,&ReceiptOnly{target:83,..k.clone()}).unwrap(),None);
    assert_eq!(receipt(&c,&ReceiptOnly{lookup:[20;32],..k.clone()}).unwrap(),None);
    assert_eq!(c.total_changes(),writes);
}

#[test]
fn retired_or_expired_view_never_admits_another_writer() {
    let v=view();
    let initial=v.pin(Instant::now()).unwrap();
    assert!(v.pin(Instant::now()).is_err());
    v.retire();
    drop(initial);
    assert!(v.pin(Instant::now()).is_err());
    let v=view();
    assert!(v.pin(Instant::now()-VALID_FOR).is_err());
    assert!(v.pin(Instant::now()).is_ok());
}
#[test]
fn dialog_labels_remove_invisible_direction_and_line_controls() {
    assert_eq!(label("正常\u{202e}abc\n第二行"),"正常�abc�第二行");
    assert_eq!(label(&"字".repeat(170)).chars().count(),160);
}


fn seed_normal(c:&Connection) {
    for sql in [BASE,INDEXES,HOT] {c.execute_batch(sql).unwrap();}
    c.execute_batch(r#"
      INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES
        (5,'普通测试项目','synthetic/project5',0,0,0,0),(6,'另一个测试项目','synthetic/project6',0,0,0,0);
      INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
        VALUES (11,5,'重复标题','active',0,'default',0,'none',0),(12,6,'重复标题','active',0,'default',0,'none',0);
      INSERT INTO workflow_runs(id,session_id,parent_run_id,kind,package_key,title,goal,rationale,status,resume_count,rework_total,
        token_used,token_budget,workspace,isolation,plan_rev,last_seq,started_at) VALUES
        (21,11,NULL,'program',NULL,'合成稿件','','','waiting_human',0,0,0,0,'','shared',1,10,'synthetic-start'),
        (22,11,21,'flow','plan','合成流程','','','waiting_human',0,0,0,0,'','shared',1,0,NULL);
      INSERT INTO workflow_nodes(id,run_id,node_key,title,kind,task,status,attempt_no,rework_round,token_used,updated_seq,
        rework_to,max_rework,conflict_json) VALUES
        (81,22,'review','审核','review','','waiting_human',0,0,0,10,'draft',2,'{"kind":"gate"}'),
        (82,22,'draft','起草','execute','','done',1,0,0,9,NULL,NULL,NULL);
      UPDATE workflow_nodes SET inputs_json='["draft"]' WHERE id=81;
    "#).unwrap();
}
fn real_view(c:&Connection, project:i64,session:i64) -> Arc<HostView> {
    let life=SessionBook::load(c).unwrap().get(EntityKey::Session(session)).unwrap();
    Arc::new(HostView{project,session,life,retired:AtomicBool::new(false),gate:Arc::new(Mutex::new(()))})
}
#[test]
fn persisted_project_session_and_actionable_target_are_required_for_scope() {
    let c=Connection::open_in_memory().unwrap();
    seed_normal(&c);
    let pick=Pick{program:21,flow:"plan".into(),node:"review".into()};
    let count=c.total_changes();
    let (offer,_)=inspect(&c,&real_view(&c,5,11),&pick).unwrap();
    assert_eq!(offer.dialog()["source"],"审核");
    assert_eq!(offer.dialog()["target_id"],82);
    assert_eq!(offer.target_seq,9);
    assert!(inspect(&c,&real_view(&c,6,12),&pick).is_err());
    assert!(inspect(&c,&real_view(&c,6,11),&pick).is_err());
    assert!(inspect(&c,&real_view(&c,5,11),&Pick{node:"draft".into(),..pick.clone()}).is_err());
    assert_eq!(c.total_changes(),count);
    c.execute("UPDATE workflow_nodes SET status='queued' WHERE id=82",[]).unwrap();
    assert!(inspect(&c,&real_view(&c,5,11),&pick).is_err());
    c.execute("UPDATE workflow_nodes SET status='done' WHERE id=82",[]).unwrap();
    c.execute("UPDATE projects SET is_worktree=1 WHERE id=5",[]).unwrap();
    assert!(inspect(&c,&real_view(&c,5,11),&pick).is_err());
}

#[test]
fn exactly_one_real_queue_key_and_receipt_commit_or_roll_back_together() {
    let mut c=Connection::open_in_memory().unwrap();
    seed_normal(&c);
    let k=key(real_view(&c,5,11));
    let pick=Pick{program:21,flow:"plan".into(),node:"review".into()};
    let status=|db:&Connection| db.query_row("SELECT status FROM workflow_nodes WHERE id=82",[],|r|r.get::<_,String>(0)).unwrap();
    for commit in [false,true] {
        let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
        let (witness,s)=inspect(&tx,&k.view,&pick).unwrap();
        let (f,n)=pair(&s,&pick.flow,&pick.node).unwrap();
        let target=list(&f["nodes"]).iter().find(|x|id(x)==witness.target_id).unwrap();
        let (sequence,effects)=enqueue_confirmed(&tx,&s,f,n,target,&witness,&k).unwrap();
        let job=effects.jobs[0];
        assert_eq!((job.sid,job.pid,job.fid,job.nid),(11,21,22,82));
        assert!(sequence>=job.seq && job.seq>10);
        assert_eq!(status(&tx),"queued");
        // 不交付给 Events::deliver：真实队列记录已形成，故意不启动执行器或模型。
        let event_count=tx.query_row("SELECT count(*) FROM workflow_events",[],|r|r.get::<_,i64>(0)).unwrap();
        assert!(event_count>3);
        if commit {tx.commit().unwrap();}
        else {tx.rollback().unwrap();}
        assert_eq!(status(&c),if commit {"queued"} else {"done"});
        assert_eq!(receipt(&c,&k).unwrap(),commit.then_some(sequence));
        if commit {
            assert!(inspect(&c,&k.view,&pick).is_err());
            let before=c.total_changes();
            assert_eq!(receipt(&c,&k).unwrap(),Some(sequence));
            assert_eq!(c.total_changes(),before);
        }
    }
}

#[test]
fn zero_or_multiple_queued_steps_roll_back_the_actual_attempt_and_receipt() {
    for blocked in [true,false] {
        let mut c=Connection::open_in_memory().unwrap();
        seed_normal(&c);
        // blocked: both wait on prerequisites; otherwise two ready nodes are
        // tentatively scheduled but the second is not the approved target.
        if blocked {c.execute("UPDATE workflow_nodes SET inputs_json='[\"not-ready\"]' WHERE id=82",[]).unwrap();}
        else {c.execute("UPDATE workflow_nodes SET inputs_json='[]' WHERE id=81",[]).unwrap();}
        let k=key(real_view(&c,5,11));
        let pick=Pick{program:21,flow:"plan".into(),node:"review".into()};
        let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
        let (w,s)=inspect(&tx,&k.view,&pick).unwrap();
        let (f,n)=pair(&s,"plan","review").unwrap();
        let target=list(&f["nodes"]).iter().find(|x|id(x)==82).unwrap();
        assert!(enqueue_confirmed(&tx,&s,f,n,target,&w,&k).is_err());
        let tentative=tx.query_row("SELECT count(*) FROM workflow_nodes WHERE status='queued'",[],|r|r.get::<_,i64>(0)).unwrap();
        assert_eq!(tentative,if blocked {0}else{2});
        tx.rollback().unwrap();
        assert_eq!(receipt(&c,&k).unwrap(),None);
        assert_eq!(c.query_row("SELECT last_seq FROM workflow_runs WHERE id=21",[],|r|r.get::<_,i64>(0)).unwrap(),10);
        assert_eq!(c.query_row("SELECT count(*) FROM workflow_events",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        assert_eq!(c.query_row("SELECT count(*) FROM workflow_nodes WHERE
            (id=81 AND status='waiting_human') OR (id=82 AND status='done')",[],|r|r.get::<_,i64>(0)).unwrap(),2);
    }
}