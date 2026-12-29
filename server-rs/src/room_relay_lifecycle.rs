//! Process-local shutdown observation for native ChatCoder room relay only.
//! A committed start, a terminal transaction and a Tokio join are separate facts.
//! No replay, upstream delivery proof, or forced task cancellation.
use crate::{
    store::{Fault, Result, V, fail, json},
    supervisor::Supervisor,
};
use std::{
    collections::BTreeMap,
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicU8, Ordering},
    },
    task::{Context, Poll, Waker},
    time::Duration,
};
use tokio::{
    task::JoinHandle,
    time::{Instant, sleep_until},
};

const OBSERVATION: Duration = Duration::from_secs(6);
const RECHECK: Duration = Duration::from_millis(25);

fn internal() -> Fault {
    fail(500, "协作请求意外中断")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    BeforeWrite,
    WritingUnknown,
    Committed,
}

#[derive(Clone, Copy)]
pub(crate) enum Commit {
    Primary = 1,
    Fallback = 2,
}

// The blocking DB callback can outlive a cancelled worker. It gets only this
// round's witness, not a way to overwrite a later round or infer a worker exit.
#[derive(Clone, Default)]
pub(crate) struct Round(Arc<AtomicU8>);
impl Round {
    pub(crate) fn committed(&self, kind: Commit) {
        let _ = self.0.compare_exchange(
            0,
            kind as u8,
            Ordering::Release,
            Ordering::Relaxed,
        );
    }

    fn outcome(&self) -> Option<Commit> {
        match self.0.load(Ordering::Acquire) {
            1 => Some(Commit::Primary),
            2 => Some(Commit::Fallback),
            _ => None,
        }
    }
}

struct Entry {
    handle: JoinHandle<()>,
    round: Option<Round>,
}

#[derive(Default)]
struct DbCounts {
    primary: u64,
    fallback: u64,
    unknown: u64,
}
impl DbCounts {
    fn observe(&mut self, round: &Round) {
        match round.outcome() {
            Some(Commit::Primary) => self.primary += 1,
            Some(Commit::Fallback) => self.fallback += 1,
            None => self.unknown += 1,
        }
    }
}

#[derive(Default)]
struct Counts {
    reserved: u64,
    denied_closed: u64,
    admission_errors_internal: u64,
    handoff_errors_internal: u64,
    no_write_without_handoff: u64,
    write_unknown_without_handoff: u64,
    committed_without_handoff: u64,
    handoffs_classified_after_deadline: u64,
    rounds_attached: u64,
    spawned: u64,
    returned: u64,
    panicked: u64,
    cancelled: u64,
    joined_after_deadline: u64,
    db: DbCounts,
}

#[derive(Default)]
struct State {
    next: u64,
    deadline: Option<Instant>,
    deadline_missed: bool,
    pending: BTreeMap<u64, Phase>,
    workers: BTreeMap<u64, Entry>,
    counts: Counts,
    poisoned: bool,
    inconsistent: bool,
}
impl State {
    fn note_handoff_classified(&mut self) {
        if self.deadline.is_some_and(|limit| Instant::now() >= limit) {
            self.deadline_missed = true;
            self.counts.handoffs_classified_after_deadline += 1;
        }
    }

    fn reap_ready(&mut self, deadline: Option<Instant>) {
        let counts = &mut self.counts;
        let deadline_missed = &mut self.deadline_missed;
        let mut cx = Context::from_waker(Waker::noop());
        self.workers.retain(|_, entry| {
            if deadline.is_some_and(|limit| Instant::now() >= limit)
                || !entry.handle.is_finished()
            {
                return true;
            }
            let Poll::Ready(exit) = Pin::new(&mut entry.handle).poll(&mut cx) else {
                return true;
            };
            // A ready handle is not proof it was observed by the deadline: the
            // thread can cross the cutoff between is_finished and the real join.
            let observed_at = Instant::now();
            if deadline.is_some_and(|limit| observed_at >= limit) {
                *deadline_missed = true;
                counts.joined_after_deadline += 1;
            }
            match exit {
                Ok(()) => counts.returned += 1,
                Err(error) if error.is_panic() => counts.panicked += 1,
                Err(_) => counts.cancelled += 1,
            }
            if let Some(round) = entry.round.take() {
                // The worker did not complete its bookkeeping. A missing witness
                // at observation is unknown, not evidence of rollback.
                counts.db.observe(&round);
            }
            false
        });
    }

    fn receipt(&self) -> V {
        let c = &self.counts;
        let mut open_db = DbCounts::default();
        for round in self.workers.values().filter_map(|entry| entry.round.as_ref()) {
            open_db.observe(round);
        }
        let (mut before, mut writing, mut committed) = (0usize, 0usize, 0usize);
        for phase in self.pending.values() {
            match phase {
                Phase::BeforeWrite => before += 1,
                Phase::WritingUnknown => writing += 1,
                Phase::Committed => committed += 1,
            }
        }
        let trustworthy = !self.poisoned && !self.inconsistent;
        json!({
            "event":"native_relay.shutdown",
            "scope":"local_chatcoder_room_relay_workers_only",
            "observation_budget_ms":OBSERVATION.as_millis(),
            "hard_shutdown_deadline":false,
            "timed_out":self.deadline_missed,
            "lock_poisoned":self.poisoned,
            "ledger_inconsistent":self.inconsistent,
            "pending_admissions":{"before_write":before,"write_outcome_unknown":writing,
                "committed_not_attached":committed},
            "unobserved_worker_exits":self.workers.len(),
            "all_registered_worker_exits_observed":trustworthy && self.workers.is_empty(),
            "all_registered_worker_exits_observed_by_deadline":
                trustworthy && self.workers.is_empty() && c.joined_after_deadline == 0,
            "all_pending_handoffs_and_registered_exits_classified":
                trustworthy && self.pending.is_empty() && self.workers.is_empty(),
            "all_pending_handoffs_and_registered_exits_classified_by_deadline":
                trustworthy && self.pending.is_empty() && self.workers.is_empty()
                    && !self.deadline_missed,
            "since_process_start":{
                "admissions":{
                    "reserved":c.reserved,"rounds_attached":c.rounds_attached,
                    "checks_rejected_closed":c.denied_closed,
                    "checks_failed_internal":c.admission_errors_internal,
                    "handoff_errors_internal":c.handoff_errors_internal,
                    "no_write_attempt_without_handoff":c.no_write_without_handoff,
                    "write_outcome_unknown_without_handoff":c.write_unknown_without_handoff,
                    "committed_without_handoff":c.committed_without_handoff,
                    "handoffs_classified_after_deadline":c.handoffs_classified_after_deadline
                },
                "worker_joins":{
                    "spawned":c.spawned,"returned":c.returned,"panicked":c.panicked,
                    "cancelled":c.cancelled,
                    "joined_after_deadline":c.joined_after_deadline
                },
                "attached_rounds_database":{
                    "observation_scope":"as_of_report_not_deadline_qualified",
                    "primary_commit_observed":c.db.primary + open_db.primary,
                    "fallback_commit_observed":c.db.fallback + open_db.fallback,
                    "terminal_unknown_at_round_end_or_join":c.db.unknown,
                    "terminal_still_unobserved":open_db.unknown
                }
            }
        })
    }
}

#[derive(Clone, Default)]
pub(crate) struct Runtime(Arc<Mutex<State>>);
impl Runtime {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|error| {
            let mut state = error.into_inner();
            state.poisoned = true;
            state
        })
    }

    pub(crate) fn reserve(&self, host: &Supervisor) -> Result<Option<Admission>> {
        let mut state = self.lock();
        if state.poisoned || state.inconsistent {
            state.counts.admission_errors_internal += 1;
            return Err(internal());
        }
        if state.deadline.is_some() || host.is_closing() {
            state.counts.denied_closed += 1;
            return Ok(None);
        }
        state.reap_ready(None);
        if host.is_closing() {
            state.counts.denied_closed += 1;
            return Ok(None);
        }
        let id = state.next;
        let Some(next) = id.checked_add(1) else {
            state.counts.admission_errors_internal += 1;
            return Err(internal());
        };
        state.next = next;
        state.pending.insert(id, Phase::BeforeWrite);
        state.counts.reserved += 1;
        Ok(Some(Admission {
            runtime: self.clone(),
            id,
            phase: Phase::BeforeWrite,
            handed_off: false,
        }))
    }

    /// Called after closing the host's existing sticky Supervisor.
    pub(crate) fn seal(&self) -> Drain {
        let deadline = *self
            .lock()
            .deadline
            .get_or_insert_with(|| Instant::now() + OBSERVATION);
        Drain { runtime: self.clone(), deadline }
    }
}

pub(crate) struct Admission {
    runtime: Runtime,
    id: u64,
    // Evidence held by the unique ticket, not inferred from a healthy pending map.
    phase: Phase,
    handed_off: bool,
}
impl Admission {
    // Authorization for the real pair of writes, not a claim that SQLite committed.
    pub(crate) fn writing(&mut self, host: &Supervisor) -> Result<bool> {
        let mut state = self.runtime.lock();
        if state.poisoned || state.inconsistent {
            state.counts.admission_errors_internal += 1;
            return Err(internal());
        }
        if self.phase != Phase::BeforeWrite
            || !matches!(state.pending.get(&self.id), Some(Phase::BeforeWrite))
        {
            state.inconsistent = true;
            state.counts.admission_errors_internal += 1;
            return Err(internal());
        }
        if state.deadline.is_some() || host.is_closing() {
            state.counts.denied_closed += 1;
            return Ok(false);
        }
        self.phase = Phase::WritingUnknown;
        // Existence/phase was checked under this same mutex.
        state.pending.insert(self.id, self.phase);
        Ok(true)
    }

    /// Move exactly one reservation across the durable commit boundary.
    /// Use only from Db::run_then's post-commit, post-lease callback.
    pub(crate) fn committed(mut self) -> Committed {
        {
            let mut state = self.runtime.lock();
            if self.phase == Phase::WritingUnknown
                && matches!(state.pending.get(&self.id), Some(Phase::WritingUnknown))
            {
                state.pending.insert(self.id, Phase::Committed);
            } else {
                state.inconsistent = true;
            }
            // A faulty map cannot erase a real post-commit observation.
            self.phase = Phase::Committed;
        }
        Committed(self)
    }
}
impl Drop for Admission {
    fn drop(&mut self) {
        if self.handed_off {
            return;
        }
        let mut state = self.runtime.lock();
        if state.pending.remove(&self.id) != Some(self.phase) {
            state.inconsistent = true;
        }
        state.note_handoff_classified();
        match self.phase {
            Phase::BeforeWrite => state.counts.no_write_without_handoff += 1,
            Phase::WritingUnknown => state.counts.write_unknown_without_handoff += 1,
            Phase::Committed => state.counts.committed_without_handoff += 1,
        }
    }
}

pub(crate) struct Committed(Admission);
impl Committed {
    pub(crate) fn spawn<F, W>(mut self, work: W) -> Result<()>
    where
        F: Future<Output = ()> + Send + 'static,
        W: FnOnce(Worker, Round) -> F + Send + 'static,
    {
        let id = self.0.id;
        let runtime = self.0.runtime.clone();
        let mut state = runtime.lock();
        if state.poisoned
            || state.inconsistent
            || self.0.phase != Phase::Committed
            || !matches!(state.pending.get(&id), Some(Phase::Committed))
            || state.workers.contains_key(&id)
        {
            state.inconsistent = true;
            state.counts.handoff_errors_internal += 1;
            return Err(internal());
        }
        let round = Round::default();
        let worker = Worker { runtime: runtime.clone(), id };
        let running = round.clone();
        // The observer sees either the pending ticket or the real join handle.
        // The caller has already published Active and processed the selected queue item.
        let handle = tokio::spawn(async move { work(worker, running).await });
        state.workers.insert(id, Entry { handle, round: Some(round) });
        self.0.handed_off = true;
        state.counts.spawned += 1;
        state.counts.rounds_attached += 1;
        state.pending.remove(&id);
        state.note_handoff_classified();
        drop(state);
        Ok(())
    }
}

pub(crate) struct Worker {
    runtime: Runtime,
    id: u64,
}
impl Worker {
    pub(crate) fn attach_next(&self, mut next: Committed) -> Result<Round> {
        let id = next.0.id;
        let mut state = self.runtime.lock();
        if state.poisoned
            || state.inconsistent
            || !Arc::ptr_eq(&self.runtime.0, &next.0.runtime.0)
            || next.0.phase != Phase::Committed
            || !matches!(state.pending.get(&id), Some(Phase::Committed))
        {
            state.inconsistent = true;
            state.counts.handoff_errors_internal += 1;
            return Err(internal());
        }
        let Some(entry) = state.workers.get_mut(&self.id).filter(|entry| entry.round.is_none()) else {
            state.inconsistent = true;
            state.counts.handoff_errors_internal += 1;
            return Err(internal());
        };
        let round = Round::default();
        entry.round = Some(round.clone());
        next.0.handed_off = true;
        state.pending.remove(&id);
        state.note_handoff_classified();
        state.counts.rounds_attached += 1;
        drop(state);
        Ok(round)
    }

    pub(crate) fn finish_round(&self, round: &Round) -> bool {
        let mut state = self.runtime.lock();
        let attached = state.workers.get_mut(&self.id).and_then(|entry| {
            if entry.round.as_ref().is_some_and(|live| Arc::ptr_eq(&round.0, &live.0)) {
                entry.round.take()
            } else {
                None
            }
        });
        if let Some(attached) = attached {
            state.counts.db.observe(&attached);
            true
        } else {
            state.inconsistent = true;
            false
        }
    }
}

pub(crate) struct Drain {
    runtime: Runtime,
    deadline: Instant,
}
impl Drain {
    pub(crate) async fn wait(self) -> V {
        loop {
            {
                let mut state = self.runtime.lock();
                if Instant::now() < self.deadline {
                    state.reap_ready(Some(self.deadline));
                }
                let outstanding = !state.pending.is_empty() || !state.workers.is_empty();
                let at_cutoff = Instant::now() >= self.deadline;
                if outstanding && at_cutoff {
                    state.deadline_missed = true;
                }
                if at_cutoff || !outstanding {
                    return state.receipt();
                }
            }
            sleep_until((Instant::now() + RECHECK).min(self.deadline)).await;
        }
    }
}
