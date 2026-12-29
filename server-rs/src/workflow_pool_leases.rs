//! Each actual admission is recoverable as the original in-process holder.
//! Existing logical Key is not a lease. Precise stopping never calls grant.
use super::*;

#[derive(Clone)]
pub(crate) struct Lease { key:Key, marker:Arc<()> }
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub(crate) struct Attempt { pub aid:i64,pub attempt:i64,pub number:i64,pub turn:Option<i64> }
#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub(crate) enum Phase{Waiting,Granted,Running(Attempt)}
pub(super) struct Registered { lease:Lease, began:Option<Attempt> }
#[derive(Clone)]
pub(crate) struct Cohort { sid:i64, rows:Vec<(Lease,Phase)> }
pub(crate) struct Held { pool:Arc<Pool>, cohort:Arc<Cohort>, marker:Arc<()> }
fn changed()->Fault{fail(409,"工作流池原实例或入场阶段已改变，未选择停止范围")}
fn identical(a:&Lease,b:&Lease)->bool{a.key==b.key&&Arc::ptr_eq(&a.marker,&b.marker)}
fn ready(q:&Queue,lease:&Lease) -> bool {
    q.active.contains_key(&lease.key) && q.leases.get(&lease.key).is_some_and(|r|identical(&r.lease,lease))
}
fn capture(q:&Queue,sid:i64)->Result<Cohort> {
    let mut rows=Vec::new();
    for (key,sender) in q.active.iter().filter(|(k,_)|k.sid==sid)
        .chain(q.waiting.iter().filter(|(k,_)|k.sid==sid).map(|(k,s)|(k,s))) {
        let reg=q.leases.get(key).ok_or_else(changed)?;
        if sender.is_closed(){return Err(changed())}
        let phase=if q.active.contains_key(key) {
            reg.began.map_or(Phase::Granted,Phase::Running)
        } else if reg.began.is_none(){Phase::Waiting}else{return Err(changed())};
        rows.push((reg.lease.clone(),phase));
    }
    if rows.len()>64|| rows.len()!=q.leases.keys().filter(|k|k.sid==sid).count(){return Err(changed())}
    rows.sort_unstable_by_key(|(l,_)|(l.key.pid,l.key.fid,l.key.nid,l.key.seq));
    Ok(Cohort{sid,rows})
}
fn same(q:&Queue,set:&Cohort)->bool{
    capture(q,set.sid).is_ok_and(|now| now.rows.len()==set.rows.len() &&
      now.rows.iter().zip(&set.rows).all(|((a,ap),(b,bp))|identical(a,b)&&ap==bp))
}
impl Cohort {
    pub(crate) fn entries(&self)->impl Iterator<Item=(Key,Phase)>+'_{
        self.rows.iter().map(|(l,p)|(l.key,*p))
    }
    pub(crate) fn count(&self)->usize{self.rows.len()}
}

impl Pool {
    pub(crate) fn submit_leased(&self,key:Key)->Result<(watch::Receiver<bool>,Lease)>{
        self.submit_inner(key,|q,key|{
            let lease=Lease{key,marker:Arc::new(())};
            q.leases.insert(key,Registered{lease:lease.clone(),began:None});
            lease
        })
    }
    pub(crate) fn before_leased_begin(&self,lease:&Lease)->bool{
        self.queue.lock().is_ok_and(|q|!q.stop_holds.contains_key(&lease.key.sid)&&ready(&q,lease)&&
            q.leases.get(&lease.key).is_some_and(|r|r.began.is_none()))
    }
    pub(crate) fn paired_attempt(&self,lease:&Lease,a:Attempt)->bool{
        let Ok(mut q)=self.queue.lock() else{return false;};
        if q.stop_holds.contains_key(&lease.key.sid)||!ready(&q,lease){return false;}
        let Some(r)=q.leases.get_mut(&lease.key) else{return false;};
        if r.began.is_some(){return false;}
        r.began=Some(a);
        true
    }
    // Observation only: unlike paired_attempt, this never changes admission or phase.
    pub(crate) fn running_attempt_matches(&self,lease:&Lease,attempt:Attempt)->bool{
        self.queue.lock().is_ok_and(|q|!q.stop_holds.contains_key(&lease.key.sid)&&ready(&q,lease)&&
            q.leases.get(&lease.key).is_some_and(|r|r.began==Some(attempt)))
    }
    pub(crate) fn finish_leased(&self,lease:&Lease)->bool{
        let Ok(mut q)=self.queue.lock() else{return false;};
        if !q.leases.get(&lease.key).is_some_and(|r|identical(&r.lease,lease)){return false;}
        q.remove(|k|*k==lease.key); // only a normal end may grant.
        true
    }
    pub(crate) fn native_cohort(&self,sid:i64)->Result<Cohort>{
        let q=self.queue.lock().map_err(|_|changed())?;
        capture(&q,sid)
    }
    pub(crate) fn hold_native_cohort(self:&Arc<Self>,set:Arc<Cohort>)->Result<Held>{
        let mut q=self.queue.lock().map_err(|_|changed())?;
        if q.stop_holds.contains_key(&set.sid)||!same(&q,&set){return Err(changed())}
        let marker=Arc::new(());
        q.stop_holds.insert(set.sid,marker.clone());
        Ok(Held{pool:self.clone(),cohort:set,marker})
    }
}
impl Held {
    pub(crate) fn still_exact(&self)->bool{
        self.pool.queue.lock().is_ok_and(|q|q.stop_holds.get(&self.cohort.sid)
          .is_some_and(|a|Arc::ptr_eq(a,&self.marker))&&same(&q,&self.cohort))
    }
    // Called only after the durable pause. Dropping captured senders signals
    // the existing wait/executing select. No Queue::remove and no grant.
    pub(crate) fn retire_exact_no_grant(&self)->Option<usize>{
        let mut q=self.pool.queue.lock().ok()?;
        if !q.stop_holds.get(&self.cohort.sid).is_some_and(|a|Arc::ptr_eq(a,&self.marker))||
            !same(&q,&self.cohort){return None}
        let picked=self.cohort.entries().map(|(k,_)|k).collect::<Vec<_>>();
        q.waiting.retain(|(k,_)|!picked.contains(k));
        q.active.retain(|k,_|!picked.contains(k));
        q.leases.retain(|k,_|!picked.contains(k));
        let waiting=q.waiting.iter().map(|(k,_)|k.sid).collect::<std::collections::HashSet<_>>();
        q.rotation.retain(|sid|waiting.contains(sid));
        Some(picked.len())
    }
}
impl Drop for Held{
    fn drop(&mut self){
        if let Ok(mut q)=self.pool.queue.lock(){
            if q.stop_holds.get(&self.cohort.sid).is_some_and(|a|Arc::ptr_eq(a,&self.marker)){
                q.stop_holds.remove(&self.cohort.sid);
            }
            // A subsequent independent scheduler/admission decides when to grant.
        }
    }
}
