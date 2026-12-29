//! Existing workflow SQL pause + exact actual Pool holders; no replacement dispatcher.
//! Unknown, unregistered or malformed work refuses the entire offered cohort.
use crate::{scope::Scope,store::*,workflow_ctrl::{self,NativeExactPause},
    workflow_dag,workflow_model,workflow_pool::{Cohort,Key,Phase,Pool}};
use std::{collections::{BTreeMap,BTreeSet},sync::Arc,time::Duration};

fn changed()->Fault{fail(409,"工作流持久队列、实际 holder 或原尝试不完整；未请求停止")}
#[derive(PartialEq,Eq)]
struct Program{id:i64,status:String,pause_kind:Option<String>,scope:Scope}
impl Program{
    fn should_pause(&self)->bool {
        matches!(self.status.as_str(),"running"|"waiting_human") ||
         (self.status=="paused"&&self.pause_kind.as_deref()==Some("network"))
    }
}
pub(crate) struct Snapshot{
    sid:i64,
    pub(crate) holders:Arc<Cohort>,
    programs:Vec<Program>,
}

fn programs(c:&Connection,sid:i64,holders:&Cohort)->Result<Vec<Program>>{
    // Establish the committed coverage first, including foreign/dangling scopes.
    let orphan:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM main.workflow_runs AS f
          LEFT JOIN main.workflow_runs AS p ON p.id=f.parent_run_id
          WHERE f.session_id=? AND (
              (f.parent_run_id IS NULL AND f.kind!='program')
              OR (f.parent_run_id IS NOT NULL AND (p.id IS NULL OR p.session_id IS NOT f.session_id
                  OR p.kind!='program' OR p.parent_run_id IS NOT NULL OR f.kind!='flow'))))",
        [sid],|row|row.get(0))?;
    if orphan{return Err(changed())}
    let mut root=c.prepare_cached("SELECT id,status,pause_kind FROM main.workflow_runs
        WHERE session_id=? AND kind='program' AND parent_run_id IS NULL
        AND status NOT IN ('done','completed','failed','cancelled','skipped','archived','error','interrupted')
        ORDER BY id LIMIT 17")?;
    let control=root.query_map([sid],|row|Ok((row.get::<_,i64>(0)?,row.get::<_,String>(1)?,
                                              row.get::<_,Option<String>>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if control.len()>16{return Err(changed())}
    let mut selected=BTreeMap::new();
    let mut agenda=Vec::new();
    for (pid,status,pause_kind) in control{
        if !matches!(status.as_str(),"running"|"waiting_human"|"paused") ||
            (status=="paused"&&pause_kind.is_none()) ||
            !workflow_dag::native(c,pid)? || !workflow_dag::same_program_children(c,pid,sid)?{
            return Err(changed());
        }
        let scope=Scope::load(c,pid)?;
        if scope.session!=sid{return Err(changed())}
        selected.insert(pid,status.clone());
        agenda.push(Program{id:pid,status,pause_kind,scope});
    }

    let expected=holders.entries().map(|(key,phase)|(key.nid,(key,phase))).collect::<BTreeMap<_,_>>();
    if expected.len()!=holders.count(){return Err(changed())}
    let mut live=c.prepare("SELECT n.id,n.updated_seq,n.status,f.id,p.id,p.session_id,f.session_id
        FROM main.workflow_nodes n JOIN main.workflow_runs f ON f.id=n.run_id
        JOIN main.workflow_runs p ON p.id=f.parent_run_id
        WHERE (p.session_id=?1 OR f.session_id=?1) AND n.status IN ('queued','running','recovering','waiting_human')
        AND f.kind='flow' AND p.kind='program' AND p.parent_run_id IS NULL
        ORDER BY n.id LIMIT 257")?;
    let nodes=live.query_map([sid],|row|Ok((row.get::<_,i64>(0)?,row.get::<_,i64>(1)?,row.get::<_,String>(2)?,
        row.get::<_,i64>(3)?,row.get::<_,i64>(4)?,row.get::<_,i64>(5)?,row.get::<_,i64>(6)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if nodes.len()>256{return Err(changed())}
    let mut matched=BTreeSet::new();
    let mut aiding=BTreeSet::new();
    let mut attempts=BTreeSet::new();
    let mut observed_active=BTreeSet::new();
    for (nid,seq,status,fid,pid,p_sid,f_sid) in nodes {
        if p_sid!=sid||f_sid!=sid{return Err(changed())}
        let Some(root)=selected.get(&pid) else{return Err(changed())};
        if status=="waiting_human" {
            if expected.contains_key(&nid){return Err(changed())}
            // A paused existing manual gate is preserved, not auto-resumed.
            if root!="paused" {observed_active.insert(pid);}
            continue;
        }
        let Some((key,phase))=expected.get(&nid) else{return Err(changed())};
        if root!="running" || *key!=(Key{sid,pid,fid,nid,seq}) ||
            !matched.insert(nid){return Err(changed());}
        match (status.as_str(),phase){
            ("queued",Phase::Waiting|Phase::Granted)=>{},
            ("running",Phase::Running(owner)) if workflow_model::exact_pool_running(c,sid,nid,*owner)?=>{
                if !aiding.insert(owner.aid)||!attempts.insert(owner.attempt){return Err(changed())}
            }
            _=>return Err(changed()),
        }
        observed_active.insert(pid);
    }
    if matched.len()!=holders.count() || selected.iter().any(|(id,state)|
        state!="paused"&&!observed_active.contains(id)){return Err(changed())}

    let mut check_agents=c.prepare_cached("SELECT id FROM main.agents WHERE session_id=?
       AND workflow_node_id IS NOT NULL AND status='running' ORDER BY id LIMIT 65")?;
    let values=check_agents.query_map([sid],|row|row.get::<_,i64>(0))?
       .collect::<rusqlite::Result<BTreeSet<_>>>()?;
    if values!=aiding{return Err(changed())}
    let mut check_tries=c.prepare_cached("SELECT a.id FROM main.workflow_attempts a
        LEFT JOIN main.agents g ON g.id=a.agent_id
        LEFT JOIN main.workflow_nodes n ON n.id=a.node_id
        LEFT JOIN main.workflow_runs f ON f.id=n.run_id
        LEFT JOIN main.workflow_runs p ON p.id=f.parent_run_id
        WHERE (g.session_id=?1 OR f.session_id=?1 OR p.session_id=?1) AND a.status='running'
        ORDER BY a.id LIMIT 65")?;
    let values=check_tries.query_map([sid],|row|row.get::<_,i64>(0))?
        .collect::<rusqlite::Result<BTreeSet<_>>>()?;
    if values!=attempts{return Err(changed())}
    // Unknown/malformed live roots/children are not reclassified as the absence of work.
    let unexpected:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM main.workflow_runs r
      JOIN main.workflow_runs p ON p.id=r.parent_run_id
      WHERE r.session_id=? AND p.status IN ('done','completed','failed','cancelled','skipped','archived','error','interrupted')
      AND r.status NOT IN ('done','completed','failed','cancelled','skipped','archived','error','interrupted'))",
        [sid],|row|row.get(0))?;
    if unexpected{return Err(changed())}
    Ok(agenda)
}

impl Snapshot {
    pub(crate) fn capture(c:&Connection,sid:i64,pool:&Pool)->Result<Self>{
        let holders=Arc::new(pool.native_cohort(sid)?);
        let programs=programs(c,sid,&holders)?;
        Ok(Self{sid,holders,programs})
    }
    pub(crate) fn count(&self)->usize{self.programs.iter().filter(|r|r.should_pause()).count()}
    pub(crate) fn active(&self)->usize{self.holders.entries().filter(|(_,p)|matches!(p,Phase::Running(_))).count()}
    pub(crate) fn staged(&self)->usize{self.holders.count()-self.active()}
    pub(crate) async fn marks(&self)->Result<BTreeMap<i64,V>>{
        let collect=async {
            let mut seen=BTreeMap::new();
            for p in self.programs.iter().filter(|p|p.should_pause()){
                seen.insert(p.id,p.scope.capture_native_stop().await?);
            }
            Ok(seen)
        };
        tokio::time::timeout(Duration::from_millis(1050),collect).await.map_err(|_|changed())?
    }
    pub(crate) fn pause_in_tx(&self,c:&Connection,marks:&BTreeMap<i64,V>)->Result<Vec<NativeExactPause>>{
        if programs(c,self.sid,&self.holders)?!=self.programs||marks.len()!=self.count(){return Err(changed())}
        let mut notices=Vec::new();
        for p in self.programs.iter().filter(|p|p.should_pause()){
            let mark=marks.get(&p.id).cloned().ok_or_else(changed)?;
            notices.push(workflow_ctrl::pause_native_exact(c,self.sid,p.id,p.scope.seq,mark)?);
        }
        Ok(notices)
    }
}

pub(crate) fn verify_no_active_pool_domain(c:&Connection,sid:i64,pool:&Pool)->Result<()>{
    let snap=Snapshot::capture(c,sid,pool)?;
    // Paused roots created by the approved transaction remain paused, not exited.
    if snap.count()!=0||snap.holders.count()!=0{return Err(changed())}
    Ok(())
}
