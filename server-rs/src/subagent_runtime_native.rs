//! 复用实际后台子代理生命周期。绑定实体、原 watch 与持久 agent 行，未知时拒绝。
use super::*;
use crate::session_life::{EntityKey,Phase,SessionBook,SessionLife};
use ring::rand::{SecureRandom,SystemRandom};
use std::time::Duration;

fn changed()->Fault{fail(409,"后台子代理执行实例或持久状态已经变化")}
const ROWS:&str="SELECT a.id,a.turn_id,a.status,
       CASE WHEN json_valid(a.checkpoint_json) THEN json_extract(a.checkpoint_json,'$.native_background_runtime.execution') END,
       CASE WHEN json_valid(a.checkpoint_json) THEN json_extract(a.checkpoint_json,'$.native_background_runtime.stop') END,
       t.session_id,t.inherited,EXISTS(SELECT 1 FROM main.tasks k WHERE k.agent_id=a.id)
    FROM main.agents a LEFT JOIN main.turns t ON t.id=a.turn_id
    WHERE a.session_id=?1 AND a.kind='sub' AND a.workflow_node_id IS NULL AND a.parent_agent_id IS NULL
      AND (a.id=?2 OR (?2 IS NULL AND a.status NOT IN ('done','completed','failed','cancelled','terminated','skipped','archived','error','interrupted')
       AND CASE WHEN json_valid(a.checkpoint_json) THEN json_type(a.checkpoint_json,'$.native_background_runtime') IS NOT NULL ELSE 0 END))
    ORDER BY a.id LIMIT 65";

#[derive(Clone)]
pub(super) struct Proof { sid:i64,tid:i64,aid:i64,identity:String,version:i64,life:Arc<SessionLife> }
type Row=(i64,Option<i64>,String,Option<String>,Option<i64>,Option<i64>,Option<bool>,bool);
fn decode(r:&rusqlite::Row<'_>)->rusqlite::Result<Row> {
    Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?,r.get(7)?))
}
fn version(c:&Connection)->Result<i64>{
    Ok(c.query_row("PRAGMA main.data_version",[],|r|r.get(0))?)
}
impl Proof {
    pub(super) fn live(&self)->bool{self.life.phase()==Phase::Live}
    fn current(&self,b:&SessionBook)->bool{
        self.life.phase()==Phase::Live&&b.get(EntityKey::Session(self.sid)).is_some_and(|l|Arc::ptr_eq(&l,&self.life))
    }
    fn row(&self,r:&Row,stopped:Option<bool>)->bool {
        r.0==self.aid && r.1==Some(self.tid) && r.2=="running" && r.3.as_deref()==Some(self.identity.as_str())
           && (match (r.4,stopped){(Some(n),Some(v))=>n==i64::from(v),(Some(0|1),None)=>true,_=>false})
           && r.5==Some(self.sid) && r.6==Some(false) && !r.7
    }
}

#[derive(Clone,Default)]
pub(crate) struct Runtime{
    gate:Arc<tokio::sync::Mutex<()>>,
    pub(super) entries:Arc<Mutex<HashMap<i64,Arc<Mutex<SubHandle>>>>>,
}
impl Runtime {
    pub(super) async fn hold(&self)->Result<tokio::sync::OwnedMutexGuard<()>>{
        tokio::time::timeout(Duration::from_millis(750),self.gate.clone().lock_owned()).await.map_err(|_|changed())
    }
    fn exact(&self,aid:i64,handle:&Arc<Mutex<SubHandle>>)->Result<bool>{
        Ok(self.entries.lock().map_err(|_|changed())?.get(&aid).is_some_and(|h|Arc::ptr_eq(h,handle)))
    }
}

async fn insert(app:&App,sid:i64,tid:i64,name:String,role:String,mode:String)->Result<(Option<i64>,Proof)>{
    let mut nonce=[0u8;24];
    SystemRandom::new().fill(&mut nonce).map_err(|_|changed())?;
    let identity=nonce.iter().map(|x|format!("{x:02x}")).collect::<String>();
    let cap=crate::global::limits().cap;
    app.db.run_sessions(true,move|c,b,_|{
        let life=b.get(EntityKey::Session(sid)).filter(|l|l.phase()==Phase::Live).ok_or_else(changed)?;
        let active_subs:i64=c.query_row(
            "SELECT COUNT(*) FROM main.agents WHERE session_id=?1 AND kind='sub' AND status='running'",
            [sid],|r|r.get(0))?;
        if active_subs>=cap{
            return Err(fail(429,&format!("已达到并行子代理上限（最多 {cap} 个运行中），请等待现有子代理完成后再派发")));
        }
        let mid=c.query_row("SELECT coalesce((SELECT model_id FROM main.agents WHERE turn_id=t.id AND session_id=s.id AND kind='main' AND status='running'),s.model_id)
            FROM main.sessions s JOIN main.turns t ON t.session_id=s.id
            WHERE s.id=? AND s.status='active' AND t.id=? AND NOT t.inherited AND t.status='running'",
            params![sid,tid],|r|r.get::<_,Option<i64>>(0)).optional()?.ok_or_else(changed)?;
        let version=version(c)?;
        // 该类子代理从不携带 Step/Workflow checkpoint；使用本行命名空间的独立执行代次。
        c.execute("INSERT INTO main.agents(kind,name,model_id,session_id,turn_id,status,subagent_mode,subagent_role,checkpoint_json)
            VALUES('sub',?1,?2,?3,?4,'running',?5,?6,?7)",
            params![name,mid,sid,tid,mode,role,json!({"native_background_runtime":{"execution":identity,"stop":0}})])?;
        Ok((mid,Proof{sid,tid,aid:c.last_insert_rowid(),identity,version,life}))
    }).await
}

pub(super) async fn start(app:&App,sid:i64,tid:i64,name:String,role:String,mode:String)->Result<Prepared>{
    let _gate=app.native_subagent_runs.hold().await?;
    let (mid,proof)=insert(app,sid,tid,name.clone(),role.clone(),mode).await?;
    let ready=Prepared::new(sid,proof.aid,mid,name,role);
    ready.handle.lock().map_err(|_|changed())?.native=Some(proof);
    let mut entries=app.native_subagent_runs.entries.lock().map_err(|_|changed())?;
    // 所有后台工具只读已注册的原 handle，禁止覆盖仍在运行的同号占位。
    if entries.get(&ready.aid).is_some_and(|h|h.lock().map_or(true,|h|h.status=="running")){
        return Err(changed())
    }
    entries.insert(ready.aid,ready.handle.clone());
    Ok(ready)
}

pub(super) async fn pending(app:&App,handle:&Arc<Mutex<SubHandle>>,payload:V)->Result<()>{
    let _guard=app.native_subagent_runs.hold().await?;
    let (p,cancelled)={
        let d=handle.lock().map_err(|_|changed())?;
        let p=d.native.clone().ok_or_else(changed)?;
        let cancelled=*d.cancel.borrow();
        (p,cancelled)
    };
    if !cancelled && p.live() && app.native_subagent_runs.exact(p.aid,handle)?{
        app.hub.publish_bound(p.sid,&p.life,"subagent.pending",payload);
    }
    Ok(())
}

// 真执行器消费 watch 后才走此结算；提交了 stop 不等于真实退出。
pub(super) async fn finish(app:&App,handle:Arc<Mutex<SubHandle>>,proof:Proof,
             status:&'static str,out:String,error:Option<String>)->Result<()> {
    let _gate=app.native_subagent_runs.gate.lock().await;
    if !app.native_subagent_runs.exact(proof.aid,&handle)?{return Err(changed())}
    let exact=proof.clone();
    let (terminal,stopped)=app.db.run_sessions(true,move|c,b,_|{
        if !exact.current(b)||version(c)?!=exact.version{return Err(changed())}
        let row=c.query_row(ROWS,params![exact.sid,exact.aid],decode).optional()?.ok_or_else(changed)?;
        if !exact.row(&row,None){return Err(changed())}
        let stopped=row.4==Some(1);
        let terminal=if stopped{"cancelled"}else{status};
        if c.execute("UPDATE main.agents SET status=? WHERE id=? AND session_id=? AND turn_id=?",
            params![terminal,exact.aid,exact.sid,exact.tid])?!=1{return Err(changed())}
        Ok((terminal,stopped))
    }).await?;
    {
        let mut h=handle.lock().map_err(|_|changed())?;
        h.status=terminal.into();
        h.result=if stopped{String::new()}else{out.clone()};
        h.error=if stopped{None}else{error.clone()};
    }
    if !stopped && proof.life.phase()==Phase::Live {
        app.hub.publish_bound(proof.sid,&proof.life,"subagent.wakeup",json!({
            "session_id":proof.sid,"turn_id":proof.tid,"agent_id":proof.aid,"status":terminal,
            "summary":out.chars().take(240).collect::<String>(),"error":error
        }));
    }
    Ok(())
}

#[derive(Clone)]
struct Target(Proof,Arc<Mutex<SubHandle>>);
pub(crate) struct Cohort{sid:i64,targets:Vec<Target>}
impl Cohort{
    pub(crate) fn count(&self)->usize{self.targets.len()}
    fn get(runtime:&Runtime,sid:i64)->Result<Self>{
        let entries=runtime.entries.lock().map_err(|_|changed())?;
        let mut items=Vec::new();
        for h in entries.values() {
            let d=h.lock().map_err(|_|changed())?;
            if d.session_id!=sid||d.status!="running"{continue}
            let proof=d.native.as_ref().ok_or_else(changed)?;
            if d.cancel.receiver_count()==0||*d.cancel.borrow()||items.len()>=64{return Err(changed())}
            items.push(Target(proof.clone(),h.clone()));
        }
        items.sort_unstable_by_key(|v|v.0.aid);
        Ok(Self{sid,targets:items})
    }
    fn same(&self,runtime:&Runtime)->Result<bool>{
        let now=Self::get(runtime,self.sid)?;
        Ok(now.count()==self.count() && self.targets.iter().zip(&now.targets)
            .all(|(Target(a,x),Target(b,y))|a.identity==b.identity&&Arc::ptr_eq(x,y)))
    }
    pub(crate) fn durable(&self,c:&Connection,b:&SessionBook,stopped:bool)->Result<()>{
        let observed=version(c)?;
        let mut q=c.prepare_cached(ROWS)?;
        let rows=q.query_map(params![self.sid,Option::<i64>::None],decode)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if rows.len()!=self.count()||!self.targets.iter().zip(rows).all(|(Target(p,_),row)|
            p.current(b)&&p.version==observed&&p.row(&row,Some(stopped))) {
            return Err(changed())
        }
        Ok(())
    }
}
pub(crate) async fn capture(app:&App,sid:i64)->Result<Cohort>{
    let _gate=app.native_subagent_runs.hold().await?;
    Cohort::get(&app.native_subagent_runs,sid)
}
pub(crate) struct Held{
    _gate:tokio::sync::OwnedMutexGuard<()>,
    scope:Cohort,
}
pub(crate) async fn hold(app:&App,scope:Cohort)->Result<Held>{
    let gate=app.native_subagent_runs.hold().await?;
    if !scope.same(&app.native_subagent_runs)?{return Err(changed())}
    Ok(Held{_gate:gate,scope})
}
impl Held{
    pub(crate) fn count(&self)->usize{self.scope.count()}
    pub(crate) fn settle(&self,c:&Connection,b:&SessionBook)->Result<()>{
        self.scope.durable(c,b,false)?;
        for Target(p,_) in &self.scope.targets{
            if c.execute("UPDATE main.agents SET checkpoint_json=json_set(checkpoint_json,'$.native_background_runtime.stop',1)
                WHERE id=? AND session_id=? AND turn_id=? AND status='running'",params![p.aid,p.sid,p.tid])?!=1{
                return Err(changed())
            }
        }
        Ok(())
    }
    pub(crate) fn after_commit(&self)->usize{
        self.scope.targets.iter().filter(|Target(_,h)|h.lock().ok()
            .is_some_and(|d|{
                let already=*d.cancel.borrow(); // 释放 watch 读锁之后再 send。
                !already && d.cancel.send(true).is_ok()
            })).count()
    }
    pub(crate) fn verify_committed(&self,c:&Connection,b:&SessionBook)->Result<()>{
        self.scope.durable(c,b,true)
    }
}

#[cfg(test)]
pub(crate) struct TestRun(Prepared);
#[cfg(test)]
impl TestRun {
    pub(crate) fn id(&self)->i64{self.0.aid}
    pub(crate) fn signalled(&self)->bool{*self.0.rx.borrow()}
    pub(crate) fn detach(&self,app:&App){
        let removed=app.native_subagent_runs.entries.lock().unwrap().remove(&self.0.aid).unwrap();
        assert!(Arc::ptr_eq(&removed,&self.0.handle));
    }
    pub(crate) async fn complete(self,app:&App)->Result<()>{
        // 模拟执行体返回，但使用产品工作体的收尾函数和真实注册的原接收器。
        let Prepared{handle,rx,..}=self.0;
        let proof=handle.lock().unwrap().native.clone().unwrap();
        let r=finish(app,handle,proof,"completed","synthetic result".into(),None).await;
        drop(rx);
        r
    }
}
#[cfg(test)]
pub(crate) async fn test_start(app:&App,sid:i64,tid:i64)->Result<TestRun>{
    start(app,sid,tid,"synthetic background".into(),"qa".into(),"readonly".into()).await.map(TestRun)
}
#[cfg(test)]
pub(crate) async fn test_unregistered(app:&App,sid:i64,tid:i64)->Result<i64>{
    let _gate=app.native_subagent_runs.hold().await?;
    insert(app,sid,tid,"synthetic unpaired".into(),"qa".into(),"readonly".into()).await.map(|(_,p)|p.aid)
}
