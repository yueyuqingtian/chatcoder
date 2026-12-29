//! 普通 Jobs 耐久准入候选。仅编译能力可见；没有生产授权构造、任务接线或停止能力。
#![allow(dead_code, reason = "preview is not connected to any product producer")]
use crate::store::{Db, Fault};
use std::{collections::BTreeMap, sync::Arc};
use tokio::sync::Mutex;

#[path = "ordinary_job_admission_ledger.rs"]
mod ledger;
use ledger::{Phase, Stamp};

#[path = "ordinary_admission_capability.rs"]
mod capability;
pub(crate) use capability::descriptor;

// 不能从 HTTP、配置、环境变量或数字 id 构造。此候选仅测试夹具有构造器。
struct Approval(Arc<Local>);
struct Local {
    db: Db,
    slots: Mutex<BTreeMap<(i64, i64), LocalHolder>>,
}
#[derive(Clone)]
struct Owner {
    authority: Arc<Local>,
    generation: i64,
}
#[derive(Clone)]
struct Reserved {
    owner: Owner,
    scope: Scope,
    stamp: Stamp,
    attempt: i64,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Scope { project: i64, session: i64, turn: i64 }

#[derive(Clone)]
struct LocalHolder {
    reservation: Reserved,
    // 这是身份而非任务。这里不持有 stop sender、IPC、模型、命令或子进程。
    identity: Arc<()>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step { Install, Claim, Reserve, Attach, Finish, Observe }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Progress { NoAttemptedWrite, LedgerMayHaveCommitted, LocalHolderMayHaveChanged }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cause { Unavailable, Stale }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Unknown { stage: Step, progress: Progress, cause: Cause }
type Result<T> = std::result::Result<T, Unknown>;
fn lost(stage: Step, progress: Progress, error: Fault) -> Unknown {
    Unknown { stage, progress, cause: if error.0.as_u16()==409 { Cause::Stale } else { Cause::Unavailable } }
}
fn stale(stage: Step, progress: Progress) -> Unknown {
    Unknown { stage, progress, cause: Cause::Stale }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Observation {
    NotCurrent,
    Reserved,
    AttachedUnpaired,
    ExactLocalAdvisory,
    // 只说明账本记账，不证明 worker 退出或信号曾投递。
    FinishedRecorded,
}

impl Approval {
    // 这是独立复制/升级阶段，不从 open() 或健康查询进入，禁止旧库背填。
    async fn install_new_copy(&self) -> Result<()> {
        let db = &self.0.db;
        let _local = self.0.slots.lock().await;
        db.run(true, ledger::install).await
            .map_err(|e| lost(Step::Install, Progress::LedgerMayHaveCommitted, e))
    }

    // 领取由可信宿主授权的 owner 还需要正式线。必须对预期旧代次做 CAS，不能无条件接管。
    async fn claim(&self, expected: i64) -> Result<Owner> {
        let _local = self.0.slots.lock().await;
        let generation = self.0.db.run(true, move |c| ledger::claim(c, expected)).await
            .map_err(|e| lost(Step::Claim, Progress::LedgerMayHaveCommitted, e))?;
        Ok(Owner { authority: self.0.clone(), generation })
    }
}

impl Owner {
    async fn reserve_ordinary(&self, scope: Scope) -> Result<Reserved> {
        let _local = self.authority.slots.lock().await;
        let generation = self.generation;
        let (stamp, attempt) = self.authority.db.run(true, move |c| ledger::reserve(c, generation, scope)).await
            .map_err(|e| lost(Step::Reserve, Progress::LedgerMayHaveCommitted, e))?;
        Ok(Reserved { owner: self.clone(), scope, stamp, attempt })
    }

    fn owns(&self, r: &Reserved) -> bool {
        self.generation == r.owner.generation && Arc::ptr_eq(&self.authority, &r.owner.authority)
    }

    async fn persisted(&self, r: &Reserved, stage: Step, progress: Progress) -> Result<Option<Phase>> {
        if !self.owns(r) { return Err(stale(stage, progress)); }
        let row = r.clone();
        let db = &self.authority.db;
        let (v, stamp) = db.observe_ordinary_admission(None, move |c,_| ledger::current(c, &row)).await
            .map_err(|e| lost(stage, progress, e))?;
        // 同连接 WAL 比较在 Store 内。这里再核本机 writer epoch，但仍只是点时刻快照。
        if db.write_epoch() != stamp.epoch { return Err(stale(stage, progress)); }
        Ok(v)
    }

    async fn attach_local(&self, r: &Reserved) -> Result<LocalHolder> {
        let mut slots = self.authority.slots.lock().await;
        if !self.owns(r) { return Err(stale(Step::Attach, Progress::NoAttemptedWrite)); }
        if self.persisted(r, Step::Attach, Progress::NoAttemptedWrite).await? != Some(Phase::Reserved) {
            return Err(stale(Step::Attach, Progress::NoAttemptedWrite));
        }
        let row = r.clone();
        self.authority.db.run(true, move |c| ledger::replace_phase(c, &row, Phase::Reserved, Phase::Attached)).await
            .map_err(|e| lost(Step::Attach, Progress::LedgerMayHaveCommitted, e))?;
        if self.persisted(r, Step::Attach, Progress::LedgerMayHaveCommitted).await? != Some(Phase::Attached) {
            return Err(stale(Step::Attach, Progress::LedgerMayHaveCommitted));
        }
        let holder = LocalHolder { reservation: r.clone(), identity: Arc::new(()) };
        slots.insert((r.scope.session, r.scope.turn), holder.clone());
        if self.persisted(r, Step::Attach, Progress::LocalHolderMayHaveChanged).await? != Some(Phase::Attached) {
            // 无补挂/重试/撤销。账本与局部身份在未来只读复核，绝不清新 owner。
            return Err(stale(Step::Attach, Progress::LocalHolderMayHaveChanged));
        }
        Ok(holder)
    }

    async fn record_finish(&self, h: &LocalHolder) -> Result<()> {
        let r = &h.reservation;
        let mut slots = self.authority.slots.lock().await;
        let key = (r.scope.session, r.scope.turn);
        if !self.owns(r) || !slots.get(&key).is_some_and(|v| Arc::ptr_eq(&v.identity, &h.identity)) {
            return Err(stale(Step::Finish, Progress::NoAttemptedWrite));
        }
        if self.persisted(r, Step::Finish, Progress::NoAttemptedWrite).await? != Some(Phase::Attached) {
            return Err(stale(Step::Finish, Progress::NoAttemptedWrite));
        }
        let row = r.clone();
        self.authority.db.run(true, move |c| ledger::replace_phase(c,&row,Phase::Attached,Phase::Finished)).await
            .map_err(|e| lost(Step::Finish, Progress::LedgerMayHaveCommitted, e))?;
        if self.persisted(r, Step::Finish, Progress::LedgerMayHaveCommitted).await? != Some(Phase::Finished) {
            return Err(stale(Step::Finish, Progress::LedgerMayHaveCommitted));
        }
        slots.remove(&key); // 只移除当前互斥区内刚核验的 preview 身份，不碰任何真实任务。
        if self.persisted(r, Step::Finish, Progress::LocalHolderMayHaveChanged).await? != Some(Phase::Finished) {
            return Err(stale(Step::Finish, Progress::LocalHolderMayHaveChanged));
        }
        Ok(())
    }

    async fn observe(&self, r: &Reserved) -> Result<Observation> {
        let slots = self.authority.slots.lock().await;
        let current = self.persisted(r, Step::Observe, Progress::NoAttemptedWrite).await?;
        Ok(match current {
            Some(Phase::Reserved) => Observation::Reserved,
            Some(Phase::Finished) => Observation::FinishedRecorded,
            Some(Phase::Attached) if slots.get(&(r.scope.session, r.scope.turn))
                .is_some_and(|v| self.owns(&v.reservation) && r.attempt==v.reservation.attempt) =>
                    Observation::ExactLocalAdvisory,
            Some(Phase::Attached) => Observation::AttachedUnpaired,
            None => Observation::NotCurrent,
        })
    }
}

#[cfg(test)]
#[path = "ordinary_job_admission_tests.rs"]
mod tests;

