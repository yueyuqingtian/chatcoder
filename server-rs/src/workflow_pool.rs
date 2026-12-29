//! 本地只读工作流池。每次尝试独立票据；会话间轮转，会话内寻找首个可运行项。
//! 池中只保留整数和唤醒句柄，不保留模型内容或数据库连接。
use crate::{global, store::*};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::watch;

#[path = "workflow_lifecycle.rs"]
mod lifecycle;
pub(crate) use lifecycle::{Drain as WorkerDrain, Runtime as WorkerLifecycle};
#[cfg(feature="concentrated-session-stop-preview")]
#[path="workflow_pool_leases.rs"]
mod leases;
#[cfg(feature="concentrated-session-stop-preview")]
pub(crate) use leases::{Attempt, Cohort, Lease, Phase};

#[derive(Copy, Clone, PartialEq, Eq, Hash, Debug)]
pub struct Key {
    pub sid: i64,
    pub pid: i64,
    pub fid: i64,
    pub nid: i64,
    pub seq: i64,
}
#[derive(Default)]
struct Queue {
    active: HashMap<Key, watch::Sender<bool>>,
    waiting: VecDeque<(Key, watch::Sender<bool>)>,
    rotation: VecDeque<i64>,
    #[cfg(feature="concentrated-session-stop-preview")]
    leases:HashMap<Key,leases::Registered>,
    #[cfg(feature="concentrated-session-stop-preview")]
    stop_holds:HashMap<i64,Arc<()>>,
}
impl Queue {
    fn grant(&mut self, limits: global::Runtime) {
        let mut tried = 0;
        while !self.waiting.is_empty()
            && self.active.len() < 32
            && (limits.global == 0 || self.active.len() < (limits.global as usize))
        {
            let Some(sid) = self.rotation.pop_front() else {
                break;
            };
            let free=limits.per_session==0
                || self.active.keys().filter(|k|k.sid==sid).count()<(limits.per_session as usize);
            #[cfg(feature="concentrated-session-stop-preview")]
            let free=free&&!self.stop_holds.contains_key(&sid);
            let idx = self.waiting.iter().position(|(k, _)| {
                k.sid == sid
                    && free
                    && self.active.keys().filter(|v| v.fid == k.fid).count()
                        < (limits.per_flow as usize)
            });
            if let Some(idx) = idx {
                let (key, tx) = self.waiting.remove(idx).unwrap();
                if tx.send(true).is_ok() {
                    self.active.insert(key, tx);
                } else {
                    #[cfg(feature="concentrated-session-stop-preview")]
                    self.leases.remove(&key);
                }
                tried = 0;
            } else {
                tried += 1;
            }
            if self.waiting.iter().any(|(k, _)| k.sid == sid) {
                self.rotation.push_back(sid);
            }
            if tried >= self.rotation.len() {
                break;
            }
        }
    }
    fn remove(&mut self, pred: impl Fn(&Key) -> bool) {
        self.waiting.retain(|(k, _)| !pred(k));
        self.active.retain(|k, _| !pred(k));
        self.rotation
            .retain(|sid| self.waiting.iter().any(|(k, _)| k.sid == *sid));
        #[cfg(feature="concentrated-session-stop-preview")]
        {
            let (active,waiting)=(&self.active,&self.waiting);
            self.leases.retain(|key,_|active.contains_key(key)||waiting.iter().any(|(k,_)|k==key));
        }
        self.grant(global::limits());
    }
}
#[derive(Default)]
pub struct Pool {
    queue: Mutex<Queue>,
    pub serial: Arc<tokio::sync::Mutex<()>>,
    pub(crate) worker_lifecycle: WorkerLifecycle,
}
/// Stop-only access to the original queue and serial guard. The control
/// route cannot call submit, read provider state, or launch a worker.
#[derive(Clone)]
pub(crate) struct StopPort(Arc<Pool>);
impl StopPort {
    pub(crate) fn new(pool: &Arc<Pool>) -> Self {
        Self(pool.clone())
    }
    pub(crate) async fn lock(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.0.serial.clone().lock_owned().await
    }
    pub(crate) fn stop_session_program(&self, sid: i64, pid: i64) {
        self.0.stop_session_program(sid, pid)
    }
}

impl Pool {

    #[allow(dead_code)] // Older callers preserve their receiver-only surface.
    pub fn submit(&self,key:Key)->Result<watch::Receiver<bool>> {
        #[cfg(not(feature="concentrated-session-stop-preview"))]
        { self.submit_inner(key,|_,_|()).map(|(rx,_)|rx) }
        #[cfg(feature="concentrated-session-stop-preview")]
        { self.submit_leased(key).map(|(rx,_)|rx) }
    }
    fn submit_inner<T>(&self,key:Key,new:impl FnOnce(&mut Queue,Key)->T)->Result<(watch::Receiver<bool>,T)> {
        let (tx, rx) = watch::channel(false);
        let mut state = self.queue.lock().unwrap();
        #[cfg(feature="concentrated-session-stop-preview")]
        if state.stop_holds.contains_key(&key.sid){return Err(fail(409,"原生停止正在确认此会话"));}
        if state.active.contains_key(&key) || state.waiting.iter().any(|(k, _)| k == &key) {
            return Err(fail(409, "工作流节点重复入队"));
        }
        if state.waiting.len() >= 512 {
            return Err(fail(429, "本机工作流等待队列已满"));
        }
        if !state.rotation.contains(&key.sid) {
            state.rotation.push_back(key.sid);
        }
        let ticket=new(&mut state,key);
        state.waiting.push_back((key, tx));
        state.grant(global::limits());
        Ok((rx,ticket))
    }
    pub fn finish(&self, key: Key) {
        self.queue.lock().unwrap().remove(|k| *k == key);
    }
    pub fn stop(&self, pid: i64) {
        self.queue.lock().unwrap().remove(|k| k.pid == pid);
    }
    pub(crate) fn stop_session_program(&self, sid: i64, pid: i64) {
        self.queue.lock().unwrap().remove(|key| key.sid == sid && key.pid == pid);
    }
    pub async fn ready(&self, rx: &mut watch::Receiver<bool>) -> bool {
        while !*rx.borrow_and_update() {
            tokio::select! {
                r=rx.changed()=>if r.is_err(){return false;},
                _=tokio::time::sleep(Duration::from_millis(600))=>self.queue.lock().unwrap().grant(global::limits())
            }
        }
        true
    }
    // Do NOT call Queue::remove: it would release all same-program holders and
    // grant unrelated queued work. This inspection and closure never grant.
    #[cfg(feature="concentrated-session-stop-preview")]
    pub(crate) fn when_no_session_holders<T>(&self,sid:i64,f:impl FnOnce()->T)->Option<T> {
        let q=self.queue.lock().ok()?;
        if q.active.keys().any(|k|k.sid==sid)||q.waiting.iter().any(|(k,_)|k.sid==sid){return None;}
        Some(f())
    }
    pub fn snapshot(&self) -> V {
        let limits = global::limits();
        // Reporting cannot trigger admission, even if the later DB read
        // fails. Submit, completion and the waiter's refresh own grants.
        let q = self.queue.lock().unwrap();
        let mut sessions = HashMap::<i64, usize>::new();
        for k in q.active.keys() {
            *sessions.entry(k.sid).or_default() += 1;
        }
        json!({"global":{"limit":limits.global,"in_use":q.active.len()},
            "session":{"limit":limits.per_session,"in_use":sessions},"queued":q.waiting.len()})
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dashboard_does_not_grant_a_waiting_ticket() {
        let pool = Pool::default();
        let key = Key { sid: 44, pid: 1, fid: 2, nid: 3, seq: 4 };
        let (tx, receiver) = watch::channel(false);
        {
            let mut queue = pool.queue.lock().unwrap();
            queue.waiting.push_back((key, tx));
            queue.rotation.push_back(key.sid);
        }
        let result = pool.snapshot();
        assert_eq!(result["global"]["in_use"], 0);
        assert_eq!(result["queued"], 1);
        assert!(!*receiver.borrow());
    }

    #[test]
    fn fair_release() {
        let mut caps = global::limits();
        caps.global = 2;
        caps.per_session = 1;
        caps.per_flow = 1;
        let mut q = Queue::default();
        let mut rx = vec![];
        for (i, sid) in [1, 1, 2, 2, 3].into_iter().enumerate() {
            let (tx, r) = watch::channel(false);
            rx.push(r);
            if !q.rotation.contains(&sid) {
                q.rotation.push_back(sid);
            }
            q.waiting.push_back((
                Key {
                    sid,
                    pid: sid,
                    fid: sid,
                    nid: i as i64,
                    seq: 1,
                },
                tx,
            ));
        }
        q.grant(caps);
        assert_eq!(q.active.len(), 2);
        assert!(*rx[0].borrow() && *rx[2].borrow() && !*rx[1].borrow());
        q.active.retain(|k, _| k.sid != 1);
        q.grant(caps);
        assert!(*rx[4].borrow() && !*rx[1].borrow());
        q.remove(|_| true);
        assert!(q.active.is_empty() && q.rotation.is_empty() && q.waiting.is_empty());
    }
}
