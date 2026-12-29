//! Exact cohort stopping through the existing authenticated native owner.
//! No renderer/API, implicit activation, worker launch, or legacy coarse removal.
use super::*;
use crate::{schedule::native_stop as schedule,step_retry::native_stop as step,subagent_runtime::native as sub,
    workflow_session_stop_native as workflow,ws::StopTicket};
use std::collections::BTreeMap;

use schedule::ACTION;
const MAX_TARGETS:usize=64;
#[derive(Default)]
pub(super) struct State {
    choices:Option<Choices>,
    bound:bool,
    staged:Option<StagedStop>,
    receipt:Option<Receipt>,
}
struct Choices { stamp:Stamp, rows:Vec<(Scope,Arc<SessionLife>)> }
struct StagedStop {
    token:String, stamp:Stamp, scope:Scope, view:Arc<HostView>, issued:Instant,
    tickets:Vec<(i64,StopTicket)>,
    steps:Arc<step::Set>, schedules:Arc<schedule::Rows>,
    subagents:sub::Cohort,workflows:workflow::Snapshot, workflow_marks:BTreeMap<i64,V>,
}
#[derive(Clone)]
struct Receipt { token:String, version:i64, epoch:u64, scope:Scope, view:Arc<HostView> }

fn enabled(product:Option<&Product>)->Result<&App>{
    // A configuration switch is not authority. The already-authenticated native
    // workbench + separately selected current document still own every command.
    let p=product.ok_or_else(unavailable)?;
    if !p.app.isolated || !p.app.guarded_initial_provider_key || !p.app.db.writable() || p.app.supervisor.is_closing()
        || std::env::var("CHATCODER_NATIVE_EXACT_STOP").as_deref()!=Ok("1") {return Err(unavailable())}
    Ok(&p.app)
}
fn unsupported()->Fault { fail(409,"仍有未覆盖的工作、未登记任务或未知范围，未请求停止") }
fn owner_lock(owner:&SyncMutex<Owner>)->Result<std::sync::MutexGuard<'_,Owner>>{owner.lock().map_err(|_|unavailable())}
fn check(c:&Connection,b:&SessionBook,view:&HostView,scope:&Scope)->Result<()> {
    if !view.live(b){return Err(changed());}
    let (now,id)=current(c,b,scope.project,scope.session)?;
    if &now!=scope||!Arc::ptr_eq(&id,&view.life){return Err(changed())}
    if c.query_row("SELECT fork_info IS NOT NULL FROM main.sessions WHERE id=?", [view.session],|r|r.get::<_,bool>(0))?{
        return Err(unsupported());
    }
    Ok(())
}

pub(super) async fn native_list(p:Option<&Product>,owner:&SyncMutex<Owner>,generation:u64)->Result<V>{
    let a=enabled(p)?;
    {
        let mut state=owner_lock(owner)?;
        if generation<=state.edge {return Err(changed())}
        state.advance(generation)?;
    }
    let (rows,stamp)=a.db.observe_ordinary_admission(None,move|c,b|{
        let mut q=c.prepare("SELECT p.id,s.id FROM main.sessions s JOIN main.projects p ON p.id=s.project_id
            WHERE p.archived=0 AND p.is_worktree=0 AND p.parent_project_id IS NULL
              AND s.status='active' AND s.side_parent_id IS NULL AND s.side_kind IS NULL AND s.fork_parent_id IS NULL
              AND s.fork_info IS NULL AND s.fork_snapshot IS NULL AND s.fork_request_id IS NULL
              AND coalesce(s.worktree_path,'')='' AND coalesce(s.workspace_root,'')=''
            ORDER BY s.updated_at DESC,s.id DESC LIMIT 16")?;
        let keys=q.query_map([],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        keys.into_iter().map(|(p,s)|current(c,b,p,s)).collect::<Result<Vec<_>>>()
    }).await?;
    let views=rows.iter().enumerate().map(|(i,(r,_))|json!({"index":i,
        "project":label(&r.project_name),"session":label(&r.session_name)})).collect::<Vec<_>>();
    let mut state=owner_lock(owner)?;
    state.waiting(generation)?;
    state.stop.choices=Some(Choices{stamp:Stamp{epoch:stamp.epoch,version:stamp.version},rows});
    Ok(json!({"choices":views,"confirmation_required":true}))
}

pub(super) async fn native_choose(p:Option<&Product>,owner:&SyncMutex<Owner>,generation:u64,index:usize)->Result<V>{
    let a=enabled(p)?;
    let (scope,proof,stamp)={
        let mut s=owner_lock(owner)?;
        s.waiting(generation)?;
        let ch=s.stop.choices.take().ok_or_else(changed)?;
        let (scope,proof)=ch.rows.into_iter().nth(index).ok_or_else(changed)?;
        (scope,proof,ch.stamp)
    };
    let v=Arc::new(HostView{project:scope.project,session:scope.session,life:proof,
        retired:AtomicBool::new(false),gate:Arc::new(Mutex::new(()))});
    let scope2=scope.clone();let v2=v.clone();
    let (_,now)=a.db.observe_ordinary_admission(None,move|c,b|check(c,b,&v2,&scope2)).await?;
    if (now.epoch,now.version)!=(stamp.epoch,stamp.version){return Err(changed())}
    let mut s=owner_lock(owner)?;
    s.waiting(generation)?;
    if s.attached.is_some(){return Err(changed())}
    let note=json!({"project":label(&scope.project_name),"session":label(&scope.session_name),
        "whole_session_stop":false,"explicit_confirmation_required":true});
    s.attached=Some(Attached{scope,view:v,stamp,review:None,receipt:None});
    s.stop.bound=true;
    Ok(note)
}

fn sql_complete(c:&Connection,sid:i64,tickets:&[(i64,StopTicket)])->Result<()> {
    let other:bool=c.query_row("SELECT
        EXISTS(SELECT 1 FROM main.sessions WHERE side_parent_id=?1 AND status!='archived')
        OR EXISTS(SELECT 1 FROM main.sessions WHERE id=?1 AND goal_status='active')
        OR EXISTS(SELECT 1 FROM main.turns WHERE session_id=?1 AND (
          (inherited AND status='running') OR status NOT IN
          ('running','done','completed','failed','cancelled','skipped','archived','error','interrupted')))",
        [sid],|r|r.get(0))?;
    if other{return Err(unsupported());}
    let mut q=c.prepare_cached("SELECT id FROM main.turns WHERE session_id=? AND status='running' AND NOT inherited ORDER BY id LIMIT 65")?;
    let live=q.query_map([sid],|r|r.get::<_,i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    if live.len()>MAX_TARGETS||!live.iter().copied().eq(tickets.iter().map(|(id,_)|*id)){
        return Err(unsupported());
    }
    Ok(())
}

pub(super) async fn offer(p:Option<&Product>,owner:&SyncMutex<Owner>,generation:u64)->Result<V>{
    let a=enabled(p)?;
    let (scope,view,stamp)={
        let mut s=owner_lock(owner)?;
        s.waiting(generation)?;
        if !s.stop.bound||s.stop.receipt.is_some(){return Err(changed());}
        s.stop.staged=None;
        let att=s.attached.as_ref().ok_or_else(changed)?;
        (att.scope.clone(),att.view.clone(),att.stamp)
    };
    let steps=Arc::new(step::capture(&a.steps,view.session).await?);
    let subs=sub::capture(a,view.session).await?;
    let mut t=a.jobs.session_stop_tickets(view.session);
    t.sort_unstable_by_key(|(id,_)|*id);
    if t.len()>MAX_TARGETS{return Err(unsupported())}
    let t=Arc::new(t);
    let copied=t.clone();let v=view.clone();let s=scope.clone();let jobs=a.jobs.clone();let step_scope=steps.clone();
    let pool=a.workflow.clone();
    let ((schedules,workflows,subs),now)=a.db.observe_ordinary_admission(None,move|c,b|{
        check(c,b,&v,&s)?;
        sql_complete(c,v.session,&copied)?;
        subs.durable(c,b,false)?;
        step_scope.durable(c,subs.count())?;
        if !jobs.exact_session_current(v.session,&copied){return Err(unsupported());}
        Ok((schedule::capture(c,v.session,chrono::Utc::now())?,workflow::Snapshot::capture(c,v.session,&pool)?,subs))
    }).await?;
    if (now.epoch,now.version)!=(stamp.epoch,stamp.version){return Err(changed())}
    if t.is_empty()&&steps.count()==0&&schedules.count()==0&&workflows.count()==0&&subs.count()==0{
        return Err(unsupported());
    }
    let workflow_marks=workflows.marks().await?;
    let token=hex(&random()?);
    let data=json!({"offer":token,"project":label(&scope.project_name),"session":label(&scope.session_name),
        "eligible_turns":t.len(),"eligible_steps":steps.count(),"eligible_background_agents":subs.count(),"pending_wakeups":schedules.count(),
        "workflow_programs":workflows.count(),"workflow_running":workflows.active(),"workflow_waiting":workflows.staged(),
        "explicit_confirmation_required":true,"worker_exit":null});
    let tickets=Arc::try_unwrap(t).map_err(|_|unavailable())?;
    let mut o=owner_lock(owner)?;
    o.waiting(generation)?;
    if !o.attached.as_ref().is_some_and(|b|Arc::ptr_eq(&b.view,&view)){return Err(changed());}
    o.stop.staged=Some(StagedStop{token,stamp,issued:Instant::now(),scope,view,tickets,steps,schedules:Arc::new(schedules),
        subagents:subs,workflows,workflow_marks});
    Ok(data)
}
fn lookup(token:&str)->String{
    let raw=digest(&SHA256,token.as_bytes());
    let mut id=[0;32];id.copy_from_slice(raw.as_ref());hex(&id)
}

pub(super) async fn commit(p:Option<&Product>,owner:&SyncMutex<Owner>,generation:u64,token:&str)->Result<V>{
    let a=enabled(p)?;
    let pending={
        let mut s=owner_lock(owner)?;
        s.waiting(generation)?;
        if s.stop.receipt.is_some(){return Err(changed());}
        let st=s.stop.staged.take().filter(|x|x.token==token&&x.issued.elapsed()<OFFER_LIFE).ok_or_else(changed)?;
        s.stop.receipt=Some(Receipt{token:st.token.clone(),version:st.stamp.version,epoch:st.stamp.epoch,
            scope:st.scope.clone(),view:st.view.clone()});
        st
    };
    let sid=pending.view.session;
    // Keep scheduled claim through registration, workflow serial, actually
    // selected Step registry, then Store; no async wait inside the SQL writer.
    let schedule_lock=schedule::hold(a).await?;
    let serial=tokio::time::timeout(Duration::from_millis(750),a.workflow.serial.clone().lock_owned())
        .await.map_err(|_|unsupported())?;
    // 注册 / 结算和整个确认共享这一队列门；未成对的持久行仍拒绝。
    let sub_held=sub::hold(a,pending.subagents).await?;
    let sub_count=sub_held.count();
    let held=step::hold(&a.steps,pending.steps.clone()).await?;
    let pool_held=a.workflow.hold_native_cohort(pending.workflows.holders.clone())?;
    let workflows=pending.workflows;let marks=pending.workflow_marks;
    let program_count=workflows.count();
    let db=a.db.clone();
    let first=a.db.clone();let jobs=a.jobs.clone();
    let view=pending.view.clone();let pin_view=view.clone();let issued=pending.issued;
    let scope=pending.scope.clone();let stamp=pending.stamp;
    let targets=Arc::new(pending.tickets);let t1=targets.clone();let count=targets.len();
    let audit_key=lookup(token);
    let schedules=pending.schedules;
    let (step_count,schedule_count)=(pending.steps.count(),schedules.count());
    let durable=first.run_owned_write_pinned_then(move||pin_view.pin(issued),move|c,b,_|{
        if db.write_epoch()!=stamp.epoch||writer_data_version(c)?!=stamp.version{return Err(changed())}
        check(c,b,&view,&scope)?;
        sql_complete(c,sid,&t1)?;
        if !pool_held.still_exact()||!jobs.exact_session_current(sid,&t1){return Err(unsupported())}
        let changes=workflows.pause_in_tx(c,&marks)?;
        sub_held.settle(c,b)?;
        held.settle_confirmed(c,sub_count)?;
        let schedule_proof=schedules.settle(c,sid,chrono::Utc::now())?;
        c.execute("INSERT INTO main.audit_logs(session_id,action,detail) VALUES(?,?,?)",
            params![sid,ACTION,json!({"receipt":audit_key,"targets":count,"steps":step_count,
                "pending_wakeups_cancelled":schedule_count,"workflow_paused":program_count,"background_agents":sub_count,
                "dispatch":"not_confirmed","worker_exit":null})])?;
        Ok((schedule_lock,serial,held,0_usize,pool_held,None,changes,schedule_proof,sub_held,0_usize))
    }, |_|{}, |mut result|{
        result.3=result.2.after_commit();
        result.5=result.4.retire_exact_no_grant();
        result.9=result.8.after_commit();
        result
    }).await;
    let mut locks=match durable {
        Ok(guard)=>guard,
        Err(_)=>return Ok(json!({"result":"not_confirmed","dispatch_attempted":false,"worker_exit":null})),
    };
    locks.2.publish(&a.hub);
    let step_signalled=locks.3;
    let sub_signalled=locks.9;
    for change in std::mem::take(&mut locks.6){change.publish(&a.hub);}
    let Some(pool_retired)=locks.5 else{
        return Ok(json!({"result":"delivery_unknown","may_have_delivered":true,
            "step_committed":step_count,"step_signalled":step_signalled,
            "pending_wakeups_cancelled":schedule_count,"workflow_paused":program_count,
            "background_agents_committed":sub_count,"background_agents_signalled":sub_signalled,
            "pool_holders_signalled":null,"worker_exit":null}));
    };

    // The first transaction has committed durable intent. Keep an SQLite
    // writer lock while comparing the same snapshot and the original local
    // registrations immediately before bounded exact dispatch. No second audit.
    let view=pending.view;let pin_view=view.clone();
    let db=a.db.clone();let store=a.db.clone();let jobs=a.jobs.clone();let pool=a.workflow.clone();
    let scope=pending.scope;
    let delivered=store.run_owned_write_pinned_then(move||pin_view.pin(issued),move|c,b,_|{
        let _held=locks;
        if db.write_epoch()!=stamp.epoch.checked_add(1).ok_or_else(changed)?||
            writer_data_version(c)?!=stamp.version{return Err(changed())}
        check(c,b,&view,&scope)?;
        sql_complete(c,sid,&targets)?;
        _held.8.verify_committed(c,b)?;
        step::Set::verify_drained(sid,c,sub_count)?;
        _held.7.verify(c,sid)?;
        workflow::verify_no_active_pool_domain(c,sid,&pool)?;
        let n=pool.when_no_session_holders(sid,||jobs.exact_confirmed_delivery(sid,&targets))
            .flatten().ok_or_else(unsupported)?;
        #[cfg(test)]
        if sid==17 && std::env::var("S13_QA_REAL_WORKBENCH").as_deref()==Ok("1") {
            // Simulate a real SQLite COMMIT error after the ordinary mock
            // receivers were notified. The first intent transaction survives.
            c.execute("INSERT INTO main.s13_fixture_deferred VALUES(2,999)",[])?;
        }
        Ok(n)
    }, |_|{}, |r|r).await;
    match delivered {
        Ok(n)=>Ok(json!({"result":if n==count&&step_signalled==step_count&&sub_signalled==sub_count {"signal_requested"}else{"partial"},
            "delivered":n,"target_count":count,"step_committed":step_count,"step_signalled":step_signalled,
            "pending_wakeups_cancelled":schedule_count,"workflow_paused":program_count,
            "background_agents_committed":sub_count,"background_agents_signalled":sub_signalled,
            "pool_holders_signalled":pool_retired,"worker_exit":null})),
        Err(_)=>Ok(json!({"result":"delivery_unknown","may_have_delivered":true,
            "step_committed":step_count,"step_signalled":step_signalled,
            "pending_wakeups_cancelled":schedule_count,"workflow_paused":program_count,
            "background_agents_committed":sub_count,"background_agents_signalled":sub_signalled,
            "pool_holders_signalled":pool_retired,"worker_exit":null})),
    }
}

pub(super) async fn receipt(p:Option<&Product>,owner:&SyncMutex<Owner>,generation:u64,token:&str)->Result<V>{
    let a=enabled(p)?;
    let r={
        let s=owner_lock(owner)?;
        s.waiting(generation)?;
        s.stop.receipt.clone().filter(|r|r.token==token).ok_or_else(changed)?
    };
    let key=lookup(&r.token);let expected=r.version;let last=r.epoch.saturating_add(2);
    let (known,stamp)=a.db.observe_ordinary_admission(None,move|c,b|{
        check(c,b,&r.view,&r.scope)?;
        if writer_data_version(c)?!=expected{return Err(changed())}
        let seen=c.query_row("SELECT json_extract(detail,'$.steps'),json_extract(detail,'$.pending_wakeups_cancelled'),
            json_extract(detail,'$.workflow_paused'),json_extract(detail,'$.background_agents')
            FROM (SELECT detail FROM main.audit_logs WHERE session_id=? AND action=? ORDER BY id DESC LIMIT 64)
            WHERE json_extract(detail,'$.receipt')=?",
            params![r.view.session,ACTION,key],|r|Ok((r.get::<_,Option<i64>>(0)?.unwrap_or(0),
                                                     r.get::<_,Option<i64>>(1)?.unwrap_or(0),
                                                     r.get::<_,Option<i64>>(2)?.unwrap_or(0),r.get::<_,Option<i64>>(3)?.unwrap_or(0)))).optional()?;
        Ok(seen)
    }).await?;
    if stamp.epoch>last{return Err(changed())}
    owner_lock(owner)?.waiting(generation)?;
    let (steps,schedules,programs,sub_agents)=known.unwrap_or_default();
    if !(0..=64).contains(&steps)||!(0..=64).contains(&schedules)||!(0..=16).contains(&programs)||!(0..=64).contains(&sub_agents){
        return Err(changed());
    }
    Ok(json!({"result":if known.is_some() {"accepted_delivery_unknown"}else{"not_confirmed"},
        "step_committed":steps,"pending_wakeups_cancelled":schedules,"workflow_paused":programs,
        "background_agents_committed":sub_agents,"read_only":true,"worker_exit":null}))
}
