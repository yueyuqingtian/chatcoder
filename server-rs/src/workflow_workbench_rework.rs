//! 对已打开原生工作台的单次只读校验步骤返工。候选 ID 和文案都不来自 Vue。
use super::*;

pub(super) struct ReviewStage { pub(crate) id:String, pub(super) pending:Pending, pub(super) rows:Arc<WorkflowStopWatch> }
pub(super) struct ReviewReceipt { id:String, key:ReceiptOnly, rows:Arc<WorkflowStopWatch>, checked_handoff:bool }
#[derive(Clone)]
pub(super) struct QueueIdentity {
    pub(super) rows:Arc<WorkflowStopWatch>,
    born:String,
    revision:i64,
    flow:i64,
    source:i64,
    source_seq:i64,
    target:i64,
    target_key:String,
}
impl QueueIdentity {
    pub(super) fn new(rows:Arc<WorkflowStopWatch>,w:&Offer)->Self {
        Self{rows,born:w.program_born.clone(),revision:w.program_rev,flow:w.flow_id,
            source:w.source_id,source_seq:w.source_seq,target:w.target_id,target_key:w.target_key.clone()}
    }
    fn check(&self,c:&Connection,b:&SessionBook,scope:&Scope,receipt_key:&ReceiptOnly,
        version:i64,job:crate::workflow_pool::Key)->Result<()> {
        if !self.rows.current()||writer_data_version(c)?!=version||job.sid!=scope.session||
           job.pid!=receipt_key.program||job.fid!=self.flow||job.nid!=self.target {return Err(changed());}
        let (now,life)=current(c,b,scope.project,scope.session)?;
        if !now.same_entity(scope)||!Arc::ptr_eq(&life,&receipt_key.view.life){return Err(changed());}
        let s=workflows::snapshot(c,job.pid)?;
        if s["run"]["status"]!="running"||s["run"]["plan_rev"]!=self.revision||
           s["run"]["isolation"]!="shared"||!verify_only_graph(&s) {return Err(changed());}
        let exact=c.query_row(
           "SELECT EXISTS(SELECT 1 FROM main.workflow_runs r
            JOIN main.workflow_runs f ON f.parent_run_id=r.id AND f.session_id=r.session_id AND f.kind='flow'
            JOIN main.workflow_nodes n ON n.run_id=f.id AND n.kind='verify'
            JOIN main.workflow_nodes g ON g.run_id=f.id AND g.rework_to=n.node_key
            WHERE r.id=?1 AND r.session_id=?2 AND r.created_at=?3 AND f.id=?4
              AND r.kind='program' AND r.parent_run_id IS NULL
              AND n.id=?5 AND n.node_key=?6 AND n.status='queued' AND n.updated_seq=?7
              AND g.id=?8 AND g.status='pending' AND g.updated_seq=?9 AND r.plan_rev=?10)",
              params![job.pid,job.sid,self.born,job.fid,job.nid,self.target_key,job.seq,self.source,self.source_seq,self.revision],
              |r|r.get::<_,bool>(0))?;
        if !exact{return Err(changed());}
        Ok(())
    }
}

fn pure_target(c:&Connection,book:&SessionBook,view:&HostView)->Result<(Pick,Offer)> {
    if !view.live(book){return Err(unavailable());}
    let mut q=c.prepare(
      "SELECT r.id,f.package_key,n.node_key FROM main.workflow_runs r
       JOIN main.workflow_runs f ON f.parent_run_id=r.id AND f.session_id=r.session_id AND f.kind='flow'
       JOIN main.workflow_nodes n ON n.run_id=f.id AND n.kind IN ('gate','verify') AND n.status='waiting_human'
       JOIN main.workflow_nodes t ON t.run_id=f.id AND t.node_key=n.rework_to
         AND t.kind='verify' AND t.status='done'
       WHERE r.session_id=? AND r.kind='program' AND r.parent_run_id IS NULL
         AND r.isolation='shared' AND r.status IN ('running','waiting_human')
       ORDER BY r.id,f.id,n.id LIMIT 9")?;
    let picks=q.query_map([view.session],|r|Ok(Pick{program:r.get(0)?,flow:r.get(1)?,node:r.get(2)?}))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if picks.len()>8{return Err(changed());}
    let mut matched=None;
    for pick in picks {
        let (offer,s)=match inspect_lane(c,view,&pick,true) {
            Ok(x)=>x,
            Err(e) if matches!(e.0.as_u16(),403|404|409)=>continue,
            Err(e)=>return Err(e),
        };
        if local_preflight(c,&s,pick.program,view.session,false)? {return Err(changed());}
        if matched.is_some(){return Err(changed());}
        matched=Some((pick,offer));
    }
    matched.ok_or_else(unavailable)
}
pub(super) async fn preview(app:&App,owner:&SyncMutex<Owner>,generation:u64)->Result<V>{
    if !app.isolated || app.supervisor.is_closing(){return Err(unavailable());}
    let (view,scope,stamp)={
        let mut inner=owner.lock().map_err(|_|unavailable())?;
        inner.waiting(generation)?;
        let a=inner.attached.as_mut().filter(|a|a.receipt.is_none()).ok_or_else(changed)?;
        a.review=None;
        (a.view.clone(),a.scope.clone(),a.stamp)
    };
    let db=app.db.clone();
    let watches=db.workflow_stop_watches().ok_or_else(unavailable)?;
    let for_writer=view.clone();
    // 在同一真实 writer 上复核 R06 已开范围与 R05 目标，期间不另走 status。
    let (mut pending,rows)=app.db.run_owned_write_then(move|c,b,_|{
        if db.write_epoch()!=stamp.epoch || writer_data_version(c)?!=stamp.version {return Err(changed());}
        let (now,proof)=current(c,b,for_writer.project,for_writer.session)?;
        if now!=scope || !Arc::ptr_eq(&proof,&for_writer.life){return Err(changed());}
        let (pick,offer)=pure_target(c,b,&for_writer)?;
        let entropy=random()?;
        let mut lookup=[0;32];
        lookup.copy_from_slice(digest(&SHA256,&entropy).as_ref());
        if !crate::schema_copy::recognized_desktop_catalog(c).map_err(|_|unavailable())? {return Err(unavailable());}
        let rows=Arc::new(watches.attach_publication(scope.project,scope.session,pick.program,offer.flow_id,offer.source_id,offer.target_id)?);
        Ok((Pending{view:for_writer,pick,offer,issued:Instant::now(),writer_epoch:
            stamp.epoch.checked_add(1).ok_or_else(unavailable)?,data_version:stamp.version,lookup,verify_only:true},rows))
    }, |_|{}, |value|value).await?;
    pending.issued=Instant::now();
    let id=hex(&random()?);
    let display=pending.dialog();
    let mut inner=owner.lock().map_err(|_|unavailable())?;
    inner.waiting(generation)?;
    let a=inner.attached.as_mut().filter(|a|Arc::ptr_eq(&a.view,&view)&&a.receipt.is_none()).ok_or_else(changed)?;
    a.stamp=Stamp{epoch:pending.writer_epoch,version:pending.data_version};
    a.review=Some(ReviewStage{id:id.clone(),pending,rows});
    Ok(json!({"offer":id,"target":display}))
}
pub(super) fn discard(owner:&SyncMutex<Owner>,generation:u64,offer:&str)->Result<V>{
    let mut inner=owner.lock().map_err(|_|unavailable())?;
    inner.waiting(generation)?;
    let a=inner.attached.as_mut().ok_or_else(unavailable)?;
    if a.review.as_ref().is_some_and(|w|w.id==offer) {a.review=None;}
    Ok(json!({"discarded":true}))
}
pub(super) async fn commit(app:&App,owner:&SyncMutex<Owner>,generation:u64,offer:&str,
    publisher:Publication)->Result<V> {
    let (pending,view,scope,key,final_stamp,identity)={
        let mut inner=owner.lock().map_err(|_|unavailable())?;
        inner.waiting(generation)?;
        let a=inner.attached.as_mut().filter(|a|a.receipt.is_none()).ok_or_else(changed)?;
        if a.review.as_ref().is_none_or(|p|p.id!=offer){return Err(changed());}
        let p=a.review.take().ok_or_else(changed)?;
        let next=p.pending.writer_epoch.checked_add(1).ok_or_else(unavailable)?;
        let stamp=Stamp{epoch:next,version:p.pending.data_version};
        let key=p.pending.receipt_only();
        if !p.rows.current(){return Err(changed());}
        let id=QueueIdentity::new(p.rows.clone(),&p.pending.offer);
        a.receipt=Some(ReviewReceipt{id:p.id,key:key.clone(),rows:p.rows,checked_handoff:false});
        (p.pending,a.view.clone(),a.scope.clone(),key,stamp,id)
    };
    let db=app.db.clone();
    let host=app.supervisor.clone();
    let check=check_in_tx(identity.clone(),scope.clone(),key.clone(),final_stamp.version);
    let (seq,proved_stamp)=commit_after_native_confirmation(app,NativeAccepted{pending},publisher,check,
        move|seq,job|async move{
            let (next,claim)=prove_dispatch(&db,key,scope,final_stamp,identity,seq,job,host).await?;
            Ok(((seq,next),claim))
        }).await?;
    {
        let mut inner=owner.lock().map_err(|_|unavailable())?;
        inner.waiting(generation)?;
        let a=inner.attached.as_mut().filter(|a|Arc::ptr_eq(&a.view,&view)).ok_or_else(changed)?;
        let r=a.receipt.as_mut().filter(|r|r.id==offer).ok_or_else(changed)?;
        r.checked_handoff=true;
        a.stamp=proved_stamp;
    }
    Ok(json!({"accepted":true,"sequence":seq,"handoff":"checked"}))
}
pub(super) fn check_in_tx(id:QueueIdentity,scope:Scope,key:ReceiptOnly,version:i64)->BeforePublishCommit {
    Box::new(move |c,b,job,seq|{
        id.check(c,b,&scope,&key,version,job)?;
        if receipt(c,&key)?!=Some(seq){return Err(changed());}
        Ok(())
    })
}
async fn prove_receipt(db:&Db,key:ReceiptOnly,scope:Scope,stamp:Stamp,rows:Arc<WorkflowStopWatch>)->Result<(Option<i64>,Stamp)>{
    let owned=db.clone();
    // 只读业务字段但借同一 writer；外部 SQLite 同号更新不一定触发
    // SessionBook 的内存 retire，因此必须检查两套版本和原实体 Arc。
    db.run_owned_write_then(move|c,b,_|{
        if !rows.current()||writer_data_version(c)?!=stamp.version||!key.view.live(b){return Err(changed());}
        let (now,proof)=current(c,b,key.view.project,key.view.session)?;
        if !now.same_entity(&scope)||!Arc::ptr_eq(&proof,&key.view.life){return Err(changed());}
        Ok((receipt(c,&key)?, Stamp{epoch:owned.write_epoch().checked_add(1).ok_or_else(unavailable)?,version:stamp.version}))
    }, |_|{}, |x|x).await
}
// 使用耐久队列键，不用全库内部 epoch 判断 COMMIT 后的实体。不启第二笔业务写。
// 宿主仍在且仅 writer 繁忙时，按上限退避保持原任务待交付。实体漂移立刻拒绝；
// 退出保留耐久队列/审计，交给既有冷启暂停，绝不复活旧授权或自动重放。
pub(super) async fn prove_dispatch(db:&Db,key:ReceiptOnly,scope:Scope,stamp:Stamp,id:QueueIdentity,
    seq:i64,job:crate::workflow_pool::Key,host:crate::supervisor::Supervisor)
    ->Result<(Stamp,crate::workflow_model::WorkbenchClaim)>{
    let claim:crate::workflow_model::WorkbenchClaim=Arc::new(move|c,b|{
        id.check(c,b,&scope,&key,stamp.version,job)?;
        if receipt(c,&key)?!=Some(seq){return Err(changed());}
        Ok(())
    });
    let mut closing=host.subscribe();
    let mut delay=50;
    for attempt in 0..5 {
        if host.is_closing(){return Err(fail(503,"已保存返工队列，宿主正在退出；未重送"));}
        let reader=claim.clone();
        let own=db.clone();
        let result=db.run_owned_write_then(move |c,b,_| {
            reader(c,b)?;
            Ok(Stamp{epoch:own.write_epoch().checked_add(1).ok_or_else(unavailable)?,version:stamp.version})
        }, |_|{}, |x|x).await;
        match result {
            Ok(next)=>return Ok((next,claim)),
            Err(e) if attempt<4&&matches!(e.0.as_u16(),503|504)=>{
                tokio::select!{
                    _=closing.wait_for(|closed|*closed)=>return Err(fail(503,"已保存返工队列，宿主正在退出；未重送")),
                    _=tokio::time::sleep(Duration::from_millis(delay))=>{}
                }
                delay=(delay*2).min(800);
            }
            Err(e) if matches!(e.0.as_u16(),503|504)=>
                return Err(fail(503,"已保存返工队列，发布待核对；未重送")),
            Err(e)=>return Err(e),
        }
    }
    Err(fail(503,"已保存返工队列，发布待核对；未重送"))
}
pub(super) async fn reconcile(app:&App,owner:&SyncMutex<Owner>,generation:u64,offer:&str)->Result<V>{
    let (key,scope,stamp,rows)={
        let inner=owner.lock().map_err(|_|unavailable())?;
        inner.waiting(generation)?;
        let a=inner.attached.as_ref().ok_or_else(unavailable)?;
        let r=a.receipt.as_ref().filter(|r|r.id==offer).ok_or_else(unavailable)?;
        (r.key.clone(),a.scope.clone(),a.stamp,r.rows.clone())
    };
    let view=key.view.clone();
    let verified=prove_receipt(&app.db,key,scope,stamp,rows).await;
    let mut inner=owner.lock().map_err(|_|unavailable())?;
    inner.waiting(generation)?;
    let a=inner.attached.as_mut().filter(|a|Arc::ptr_eq(&a.view,&view)&&
        a.receipt.as_ref().is_some_and(|r|r.id==offer)).ok_or_else(changed)?;
    match verified {
        Ok((value,next))=>{
            a.stamp=next;
            let handoff=if a.receipt.as_ref().is_some_and(|r|r.checked_handoff) {"checked"} else {"pending_verification"};
            Ok(if let Some(seq)=value {json!({"accepted":true,"sequence":seq,"handoff":handoff})} else {json!({"accepted":false})})
        }
        Err(error)=>{inner.disarm();Err(error)}
    }
}
