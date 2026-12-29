//! plan-ui07-1 网络与预算暂停复用只读执行器的断点协议，不把失败响应当作已完成的步骤。
use super::*;
use std::time::Duration;

pub(crate) struct Checkpoint{
    snapshot:V,
    model:Model,
    attempt:i64,
    node:i64,
    #[cfg(feature="concentrated-session-stop-preview")]
    stop_marker:Option<crate::schedule::native_stop::Marker>,
}

impl Checkpoint{
    pub(crate) fn verify(&self,c:&Connection,snap:&V,wire:&Transport)->Result<()>{
        let root=&snap["run"];
        if !crate::global::limits().resume_network || root["status"]!="paused" ||
            root["pause_kind"]!="network" || snap!=&self.snapshot{return Err(stale());}
        let sid=root["session_id"].as_i64().ok_or_else(stale)?;
        #[cfg(feature="concentrated-session-stop-preview")]
        verify_stop_fence(c,sid,self.stop_marker.as_ref())?;
        let latest=model(c,sid,wire)?;
        if latest.id!=self.model.id || latest.name!=self.model.name || latest.provider!=self.model.provider ||
            latest.format!=self.model.format || latest.limit!=self.model.limit ||
            checkpoint_source(c,sid,self.node)?!=Some(self.attempt){return Err(stale());}
        c.execute("INSERT INTO audit_logs(session_id,action,detail) VALUES(?,'native.workflow.auto_resume',?)",
            params![sid,json!({"run_id":root["id"],"started_at":root["started_at"],"resume_count":root["resume_count"].as_i64().unwrap_or(0)+1})])?;
        Ok(())
    }
}

#[cfg(feature="concentrated-session-stop-preview")]
pub(crate) fn verify_stop_fence(c:&Connection,sid:i64,seen:Option<&crate::schedule::native_stop::Marker>)->Result<()>{
    if let Some(expected)=seen {
        if &crate::schedule::native_stop::marker(c,sid)?!=expected{return Err(stale());}
    }
    Ok(())
}

fn interrupt(c:&Connection,key:Key,owner:AttemptOwner,network:bool,wire:&Transport)->Result<(Events,Option<Checkpoint>)>{
    let snap=workflows::snapshot(c,key.pid)?;
    verify_now(c,&snap,key,"running")?;
    require_owner(c,key,owner)?;
    if !native(c,key.pid)?{return Err(stale());}
    let mut done=0;
    let mut total=0;
    let mut alone=true;
    for flow in list(&snap["flows"]){
        for node in list(&flow["nodes"]){
            total+=1;
            if matches!(text(&node["status"]),"done"|"skipped"){done+=1;}
            if id(node)!=key.nid && matches!(text(&node["status"]),"running"|"recovering"|"waiting_human"){alone=false;}
        }
    }
    let root=&snap["run"];
    let eligible=network && alone && crate::global::limits().resume_network && !c.query_row(
        "SELECT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=? AND action='native.workflow.auto_resume'
        AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.run_id')=?
        AND json_extract(detail,'$.started_at') IS ? AND json_extract(detail,'$.resume_count')=? ELSE 0 END)",
        params![key.sid,key.pid,root["started_at"],root["resume_count"].as_i64().unwrap_or(0)],|r|r.get::<_,bool>(0))?;
    let candidate=if eligible{
        let mid=c.query_row("SELECT model_id FROM agents WHERE id=? AND session_id=?",params![owner.aid,key.sid],|r|r.get::<_,Option<i64>>(0))?;
        model(c,key.sid,wire).ok().filter(|m|Some(m.id)==mid)
    }else{None};
    let reason=if !network{"工作流 token 预算已用完，请调高预算后继续"}
        else if candidate.is_some(){"未能连接本机模型，约一分钟后尝试一次断点续跑"}
        else{"未能连接本机模型，已保留进度，请检查后继续"};
    let kind=if network{"network"}else{"budget"};
    let now=now(c)?;
    cut(c,key.pid,"interrupted")?;
    c.execute("UPDATE workflow_runs SET status='paused',updated_at=? WHERE parent_run_id=? AND status IN ('running','waiting_human')",params![now,key.pid])?;
    one(c.execute("UPDATE workflow_runs SET status='paused',pause_kind=?,pause_reason=?,paused_at=?,updated_at=?
        WHERE id=? AND session_id=? AND status='running' AND kind='program' AND parent_run_id IS NULL",
        params![kind,reason,now,now,key.pid,key.sid])?)?;
    let mut events=Events::new(&snap);
    events.stop=true;
    events.send(c,"workflow.run.updated",None,json!({"session_id":key.sid,"status":"paused","pause_kind":kind,"progress":{"done":done,"total":total}}))?;
    events.log(c,reason,true)?;
    events.flush(c)?;
    let checkpoint=if let Some(model)=candidate{
        Some(Checkpoint{snapshot:workflows::snapshot(c,key.pid)?,model,attempt:owner.attempt,node:key.nid,
            #[cfg(feature="concentrated-session-stop-preview")]
            stop_marker: if crate::schedule::native_stop::configured(){
                Some(crate::schedule::native_stop::marker(c,key.sid)?)
            }else{None},
        })
    }else{None};
    Ok((events,checkpoint))
}

pub(super) async fn pause(app:&App,key:Key,owner:AttemptOwner,network:bool){
    let checkpoint={
        let _serial=app.workflow.serial.lock().await;
        let wire=app.engine.wire.clone();
        let paused=app.db.run(true,move|c|interrupt(c,key,owner,network,&wire)).await;
        match paused{
            Ok((events,checkpoint))=>{events.deliver(app);checkpoint}
            Err(error)=>{
                if let Ok(events)=app.db.run(true,move|c|fail_step(c,key,Some(owner),&error)).await{events.deliver(app);}
                return;
            }
        }
    };
    let Some(checkpoint)=checkpoint else{return;};
    let mut closing=app.supervisor.subscribe();
    tokio::select!{
        biased;
        _=closing.wait_for(|v|*v)=>return,
        _=tokio::time::sleep(Duration::from_secs(60))=>{}
    }
    if app.supervisor.is_closing(){return;}
    let _=crate::workflow_entry::resume_network(app,key.pid,checkpoint).await;
}
