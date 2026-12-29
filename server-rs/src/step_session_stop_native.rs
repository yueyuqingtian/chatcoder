//! Actual Step Registry + existing durable task/agent settlement.
use super::*;
const NOTE:&str="原生会话停止已请求终止步骤";
fn changed()->Fault { fail(409,"步骤身份、持久任务或关联原始轮次不完整，未停止") }

pub(crate) struct Target(Key,Attempt);
pub(crate) struct Set { sid:i64, targets:Vec<Target> }
impl Set{
    pub(crate) fn count(&self)->usize { self.targets.len() }
    fn matches(&self, active:&HashMap<i64, Active>)->bool {
        active.values().filter(|a|a.key.sid==self.sid).count()==self.targets.len() &&
        self.targets.iter().all(|Target(key,attempt)|active.get(&key.aid)
                .is_some_and(|a|a.key==*key&&a.attempt.same(attempt)))
    }
    // Refuse unknown native/non-native subagents, queued Steps and non-ordinary
    // turns; a recyclable number is never sufficient to accept a registration.
    pub(crate) fn durable(&self,c:&Connection,managed_subagents:usize)->Result<()>{
        let mut q=c.prepare_cached("SELECT t.id,t.turn_id,t.agent_id FROM main.tasks t
            JOIN main.agents a ON a.id=t.agent_id AND a.session_id=t.session_id AND a.turn_id=t.turn_id
            JOIN main.turns u ON u.id=t.turn_id AND u.session_id=t.session_id
            WHERE t.session_id=? AND t.kind='step' AND t.status='running'
              AND a.kind='sub' AND a.status='running' AND a.workflow_node_id IS NULL
              AND a.subagent_mode='readonly' AND NOT u.inherited AND EXISTS(
                  SELECT 1 FROM main.audit_logs l WHERE l.session_id=t.session_id
                    AND l.turn_id=t.turn_id AND l.action='native.step.claim'
                    AND CASE WHEN json_valid(l.detail) THEN json_extract(l.detail,'$.agent_id')=a.id
                      AND json_extract(l.detail,'$.task_id')=t.id ELSE 0 END)
            ORDER BY t.turn_id,t.id,t.agent_id LIMIT 65")?;
        let listed=q.query_map([self.sid],|v| Ok((v.get::<_,i64>(1)?,v.get::<_,i64>(0)?,v.get::<_,i64>(2)?)))?
          .collect::<rusqlite::Result<Vec<_>>>()?;
        if !listed.iter().copied().eq(self.targets.iter().map(|Target(k,_)|(k.tid,k.task,k.aid))){
            return Err(changed())
        }
        let (count_tasks,count_agents):(i64,i64)=c.query_row("SELECT
          (SELECT count(*) FROM main.tasks WHERE session_id=?1
           AND status NOT IN ('done','completed','failed','cancelled','skipped','archived','error','interrupted')),
          (SELECT count(*) FROM main.agents WHERE session_id=?1 AND kind='sub' AND workflow_node_id IS NULL
           AND status NOT IN ('done','completed','failed','cancelled','terminated','skipped','archived','error','interrupted'))",
          [self.sid],|r|Ok((r.get(0)?,r.get(1)?)))?;
        if (count_tasks,count_agents)!=(self.count() as i64,(self.count()+managed_subagents) as i64){return Err(changed());}
        Ok(())
    }
    pub(crate) fn verify_drained(sid:i64,c:&Connection,managed_subagents:usize)->Result<()> {
        Self{sid,targets:Vec::new()}.durable(c,managed_subagents)
    }
}

pub(crate) struct Held {
    active:tokio::sync::OwnedMutexGuard<HashMap<i64,Active>>,
    set:std::sync::Arc<Set>,
}
pub(crate) async fn capture(steps:&Registry,sid:i64)->Result<Set>{
    let a=tokio::time::timeout(std::time::Duration::from_millis(750),steps.0.lock()).await.map_err(|_|changed())?;
    let mut targets=a.values().filter(|v|v.key.sid==sid).take(65)
        .map(|v|Target(v.key,v.attempt.clone())).collect::<Vec<_>>();
    if targets.len()>64 {return Err(changed());}
    targets.sort_unstable_by_key(|Target(k,_)|(k.tid,k.task,k.aid));
    Ok(Set{sid,targets})
}
pub(crate) async fn hold(steps:&Registry,set:std::sync::Arc<Set>)->Result<Held>{
    let active=tokio::time::timeout(std::time::Duration::from_millis(750),steps.0.clone().lock_owned())
        .await.map_err(|_|changed())?;
    if !set.matches(&active){return Err(changed());}
    Ok(Held{active,set})
}
impl Held {
    pub(crate) fn settle_confirmed(&self,c:&Connection,managed_subagents:usize)->Result<()>{
        if !self.set.matches(&self.active){return Err(changed());}
        self.set.durable(c,managed_subagents)?;
        for Target(key,_) in &self.set.targets{settle(c,*key,"cancelled",NOTE)?;}
        Ok(())
    }
    // Post-commit only. The same owned registry guard spans settlement,
    // recording the actual terminal SQL fact, and handing original stops out.
    pub(crate) fn after_commit(&mut self)->usize{
        let mut acknowledged=0;
        for Target(key,attempt) in &self.set.targets{
            let exact=self.active.get(&key.aid).is_some_and(|a|a.key==*key&&a.attempt.same(attempt));
            if !exact{continue;}
            attempt.committed(Terminal::Manual);
            if let Some(job)=self.active.remove(&key.aid){
                acknowledged+=usize::from(job.stop.send(true).is_ok());
            }
        }
        acknowledged
    }
    pub(crate) fn publish(&self,hub:&crate::ws::Hub) {
        for Target(key,_) in &self.set.targets { notify(hub,*key,"cancelled",NOTE); }
    }
}

#[cfg(test)]
pub(crate) fn synthetic_attach(steps:&Registry,host:&Supervisor,sid:i64,tid:i64,task:i64,aid:i64)
    ->(watch::Receiver<bool>,impl Drop + use<>) {
    let mut admission=steps.1.reserve(host).unwrap();
    admission.writing(host).unwrap();
    let committed=admission.committed();
    let (stop,rx)=watch::channel(false);
    steps.0.try_lock().unwrap().insert(aid,Active{
      key:Key{sid,aid,tid,task},stop,attempt:committed.attempt(),
    });
    struct FixtureAdmission { _lifecycle:lifecycle::Committed }
    impl Drop for FixtureAdmission{fn drop(&mut self){}}
    (rx,FixtureAdmission{_lifecycle:committed})
}
