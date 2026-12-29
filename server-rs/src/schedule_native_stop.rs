//! Native Stop and genuine background cron share a bounded per-App handoff.
//! Manual explicit start remains separate and is not replayed by this module.
use super::*;
use std::time::Duration;
pub(crate) const ACTION:&str="native.session.stop.intent";
pub(crate) type Marker=Option<String>;

pub(crate) fn enabled(app:&App)->bool{
    app.isolated && app.guarded_initial_provider_key && app.db.writable()
        && configured()
}
pub(crate) fn configured()->bool {
    std::env::var("CHATCODER_NATIVE_EXACT_STOP").as_deref()==Ok("1")
}
pub(crate) fn marker(c:&Connection,sid:i64)->Result<Marker>{
    use crate::store::OptionalExtension;
    let raw=c.query_row("SELECT CASE WHEN json_valid(detail) THEN json_extract(detail,'$.receipt') END
       FROM main.audit_logs WHERE session_id=? AND action=? ORDER BY id DESC LIMIT 1",
        params![sid,ACTION],|r|r.get::<_,Option<String>>(0)).optional()?;
    match raw {
      Some(Some(key)) if key.len()==64 && key.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'))=>Ok(Some(key)),
      None=>Ok(None), _=>Err(uncertain())
    }
}
fn uncertain()->Fault {fail(409,"计划启动记录已变化或无法确认")}
pub(crate) fn claim_due(c:&Connection,id:i64,sid:i64,previous:&str,next:Option<&str>,frozen:&Marker)->Result<bool>{
    if &marker(c,sid)?!=frozen{return Ok(false)}
    Ok(c.execute("UPDATE main.scheduled_tasks SET next_run_at=?
       WHERE id=? AND session_id=? AND enabled=1 AND next_run_at=?",params![next,id,sid,previous])?==1)
}
// Called in the actual turn-creation writer as well as the earlier claim.
// Even an already claimed old wakeup cannot reopen a stopped session.
pub(crate) fn verify_dispatch(c:&Connection,id:i64,sid:i64,next:Option<&str>,frozen:&Marker)->Result<()> {
    if &marker(c,sid)?!=frozen||!c.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.scheduled_tasks WHERE id=? AND session_id=? AND enabled=1 AND next_run_at IS ?)",
        params![id,sid,next],|row|row.get::<_,bool>(0))? {return Err(uncertain())}
    Ok(())
}
#[derive(PartialEq,Eq)]
struct Due{id:i64,name:String,cron:String,prompt:String,policy:String,planned:String}
#[derive(PartialEq,Eq)]
pub(crate) struct Rows(Vec<Due>);
pub(crate) struct Settled(Vec<(i64,String)>);
impl Rows {
    pub(crate) fn count(&self)->usize { self.0.len() }
    pub(crate) fn settle(&self,c:&Connection,sid:i64,now:DateTime<Utc>)->Result<Settled> {
        // 仅处理本次确认的原触发；等确认时新增到期的计划不得隐式加入。
        if &capture(c,sid,now)?!=self{return Err(uncertain());}
        let mut successors=Vec::with_capacity(self.0.len());
        for due in &self.0 {
            let spec=parse(&due.cron)?;
            let next=spec.next(now.with_timezone(&Local)).map(|n|n.with_timezone(&Utc))
                .filter(|n|*n>now).ok_or_else(uncertain)?
                .to_rfc3339_opts(SecondsFormat::Secs,true);
            if c.execute("UPDATE main.scheduled_tasks SET next_run_at=?
                WHERE id=? AND session_id=? AND enabled=1 AND next_run_at=?",
                params![next,due.id,sid,due.planned])?!=1{return Err(uncertain())}
            successors.push((due.id,next));
        }
        Ok(Settled(successors))
    }
}
impl Settled {
    pub(crate) fn verify(&self,c:&Connection,sid:i64)->Result<()> {
        // 第二写仍持有调度门；合法的未来触发到期不会变成「旧触发重放」。
        for (id,next) in &self.0 {
            if !c.query_row("SELECT EXISTS(SELECT 1 FROM main.scheduled_tasks
               WHERE id=? AND session_id=? AND enabled=1 AND next_run_at=?)",
               params![id,sid,next],|row|row.get::<_,bool>(0))?{return Err(uncertain())}
        }
        Ok(())
    }
}
pub(crate) fn capture(c:&Connection,sid:i64,now:DateTime<Utc>)->Result<Rows>{
    let mut q=c.prepare_cached("SELECT id,name,cron,prompt,missed_policy,next_run_at
        FROM main.scheduled_tasks WHERE session_id=?1 AND enabled=1 AND next_run_at IS NOT NULL
        AND (julianday(next_run_at) IS NULL OR julianday(next_run_at)<=julianday(?2))
        ORDER BY id LIMIT 65")?;
    let candidates=q.query_map(params![sid,now.to_rfc3339()],|r|Ok(Due{
        id:r.get(0)?,name:r.get(1)?,cron:r.get(2)?,prompt:r.get(3)?,policy:r.get(4)?,planned:r.get(5)?
    }))?.collect::<rusqlite::Result<Vec<_>>>()?;
    if candidates.len()>64{return Err(uncertain())}
    let mut due=Vec::with_capacity(candidates.len());
    for candidate in candidates{
        let when=DateTime::parse_from_rfc3339(&candidate.planned).map_err(|_|uncertain())?;
        if when.with_timezone(&Utc)<=now{due.push(candidate);}
    }
    Ok(Rows(due))
}
pub(crate) async fn hold(app:&App)->Result<tokio::sync::OwnedMutexGuard<()>> {
    tokio::time::timeout(Duration::from_millis(750),app.native_schedule_serial.clone().lock_owned())
      .await.map_err(|_|uncertain())
}
