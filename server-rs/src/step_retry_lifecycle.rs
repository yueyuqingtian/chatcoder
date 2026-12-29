//! Local shutdown observation for explicit read-only step retries only.
//! Claim commit, worker exit, and terminal commit are separate observations.
//! No provider inference, additional cancellation, model calls, or replay.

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
    task::{JoinError, JoinHandle},
    time::{Instant, sleep_until},
};

const BUDGET: Duration = Duration::from_secs(6);
const RECHECK: Duration = Duration::from_millis(25);
const ADMISSION_SCAN: usize = 8;
const DRAIN_SCAN: usize = 48;

fn closed() -> Fault {
    fail(503, "工作台正在关闭")
}

fn internal() -> Fault {
    fail(500, "步骤操作中断")
}

fn add(value: &mut u64) {
    *value = value.saturating_add(1);
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    BeforeWrite,
    WritingUnknown,
    Committed,
}

#[derive(Clone, Copy)]
pub(super) enum Terminal {
    Manual = 1,
    Host = 2,
    PrimaryDone = 3,
    PrimaryFailed = 4,
    Fallback = 5,
}

#[derive(Clone)]
pub(super) struct Attempt {
    runtime: Runtime,
    finished: Arc<AtomicU8>,
}
impl Attempt {
    pub(super) fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.finished, &other.finished)
    }

    /// Called ONLY by the matching terminal SQL operation's successful
    /// Db::run_then callback, after commit and release of its DB lease.
    pub(super) fn committed(&self, outcome: Terminal) {
        let mut state = self.runtime.lock();
        state.latch();
        match self.finished.compare_exchange(0, outcome as u8, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => add(&mut state.counts.terminal[outcome as usize - 1]),
            Err(_) => state.inconsistent = true, // An attempt cannot honestly commit two terminals.
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Counts {
    reserved: u64,
    rejected_closed: u64,
    admission_errors: u64,
    no_write_without_worker: u64,
    write_unknown_without_worker: u64,
    committed_without_worker: u64,
    claims_committed: u64,
    workers_attached: u64,
    returned: u64,
    panicked: u64,
    cancelled: u64,
    terminal: [u64; 5],
}

#[derive(Default)]
struct State {
    deadline: Option<Instant>,
    receipt: Option<Observation>,
    next: u64,
    pending: BTreeMap<u64, Phase>,
    workers: Vec<JoinHandle<()>>,
    cursor: usize,
    counts: Counts,
    poisoned: bool,
    inconsistent: bool,
}
impl State {
    fn latch(&mut self) {
        if self.receipt.is_none() && self.deadline.is_some_and(|limit| Instant::now() >= limit) {
            self.receipt = Some(self.observe(true));
        }
    }

    fn observe(&self, timed_out: bool) -> Observation {
        let mut pending = [0usize; 3];
        for phase in self.pending.values() {
            pending[match phase {
                Phase::BeforeWrite => 0,
                Phase::WritingUnknown => 1,
                Phase::Committed => 2,
            }] += 1;
        }
        Observation {
            timed_out, poisoned: self.poisoned, inconsistent: self.inconsistent,
            pending, unobserved: self.workers.len(), counts: self.counts,
        }
    }

    // Bounded, nonblocking observation of already-finished handles; dropping a
    // queue entry or an Attempt never serves as an exit observation.
    fn reap(&mut self, limit: usize) -> Vec<JoinError> {
        let mut errors = Vec::new();
        let mut cx = Context::from_waker(Waker::noop());
        for _ in 0..limit.min(self.workers.len()) {
            self.latch();
            if self.receipt.is_some() || self.workers.is_empty() {
                break;
            }
            let i = self.cursor % self.workers.len();
            self.cursor = i + 1;
            if !self.workers[i].is_finished() {
                continue;
            }
            let Poll::Ready(exit) = Pin::new(&mut self.workers[i]).poll(&mut cx) else { continue };
            self.latch();
            drop(self.workers.swap_remove(i));
            self.cursor = i;
            match exit {
                Ok(()) => add(&mut self.counts.returned),
                Err(error) => {
                    if error.is_panic() {
                        add(&mut self.counts.panicked);
                    } else if error.is_cancelled() {
                        add(&mut self.counts.cancelled);
                    }
                    errors.push(error);
                }
            }
        }
        errors
    }
}

#[derive(Clone, Copy)]
struct Observation {
    timed_out: bool,
    poisoned: bool,
    inconsistent: bool,
    pending: [usize; 3],
    unobserved: usize,
    counts: Counts,
}
impl Observation {
    fn json(self) -> V {
        let c = self.counts;
        let [manual, host, primary_done, primary_failed, fallback] = c.terminal;
        let known = c.terminal.into_iter().fold(0u64, u64::saturating_add);
        let trustworthy = !self.poisoned && !self.inconsistent;
        let exits = trustworthy && !self.timed_out && self.unobserved == 0;
        let handoffs = trustworthy && self.pending[2] == 0 && c.committed_without_worker == 0
            && c.claims_committed == c.workers_attached;
        json!({
            "event":"step_retry.shutdown",
            "scope":"local_explicit_step_retry_workers_only",
            "observation_budget_ms":BUDGET.as_millis(),
            "hard_shutdown_deadline":false,
            "timed_out":self.timed_out,
            "lock_poisoned":self.poisoned,
            "ledger_inconsistent":self.inconsistent,
            "pending":{"before_first_write":self.pending[0],"write_outcome_unknown":self.pending[1],
                "committed_without_attached_handle":self.pending[2]},
            "unobserved_joins":self.unobserved,
            "all_registered_worker_exits_observed":exits,
            "all_observed_committed_claims_handed_off":handoffs,
            "since_process_start":{
                "admission":{"reserved":c.reserved,"ledger_rejected_closed":c.rejected_closed,
                    "admission_errors":c.admission_errors,
                    "no_write_without_worker":c.no_write_without_worker,
                    "write_unknown_without_worker":c.write_unknown_without_worker,
                    "committed_without_worker":c.committed_without_worker},
                "joins":{"attached":c.workers_attached,"returned":c.returned,
                    "panicked":c.panicked,"cancelled":c.cancelled},
                "database":{"claim_commits_observed":c.claims_committed,
                    "manual_terminal_commits":manual,"host_terminal_commits":host,
                    "primary_done_commits":primary_done,"primary_failed_commits":primary_failed,
                    "fallback_terminal_commits":fallback,
                    "committed_claims_without_observed_terminal":c.claims_committed.saturating_sub(known)}
            }
        })
    }
}

#[derive(Clone, Default)]
pub(crate) struct Runtime(Arc<Mutex<State>>);
impl Runtime {
    fn lock(&self) -> MutexGuard<'_, State> {
        let mut state = self.0.lock().unwrap_or_else(|error| {
            let mut state = error.into_inner();
            state.poisoned = true;
            state
        });
        state.latch();
        state
    }

    pub(super) fn reserve(&self, host: &Supervisor) -> Result<Admission> {
        let (ticket, errors) = {
            let mut state = self.lock();
            if state.poisoned || state.inconsistent {
                add(&mut state.counts.admission_errors);
                return Err(internal());
            }
            if state.deadline.is_some() || host.is_closing() {
                add(&mut state.counts.rejected_closed);
                return Err(closed());
            }
            let errors = state.reap(ADMISSION_SCAN);
            let ticket = if host.is_closing() {
                add(&mut state.counts.rejected_closed);
                Err(closed())
            } else if let Some(id) = state.next.checked_add(1) {
                state.next = id;
                state.pending.insert(id, Phase::BeforeWrite);
                add(&mut state.counts.reserved);
                Ok(Admission {
                    runtime: self.clone(), id, phase: Phase::BeforeWrite, handed_off: false,
                })
            } else {
                add(&mut state.counts.admission_errors);
                Err(internal())
            };
            (ticket, errors)
        };
        drop(errors);
        ticket
    }

    pub(crate) fn seal(&self) -> Drain {
        let mut state = self.lock();
        let empty = state.pending.is_empty() && state.workers.is_empty();
        let deadline = *state.deadline.get_or_insert_with(|| Instant::now() + BUDGET);
        if empty && state.receipt.is_none() {
            state.receipt = Some(state.observe(false));
        }
        Drain { runtime: self.clone(), deadline }
    }
}

pub(super) struct Admission {
    runtime: Runtime,
    id: u64,
    phase: Phase,
    handed_off: bool,
}
impl Admission {
    // Authorization for the first mutating SQL statement, not a SQLite receipt.
    pub(super) fn writing(&mut self, host: &Supervisor) -> Result<()> {
        let mut state = self.runtime.lock();
        if state.poisoned || state.inconsistent || self.phase != Phase::BeforeWrite
            || state.pending.get(&self.id) != Some(&Phase::BeforeWrite)
        {
            state.inconsistent = true;
            add(&mut state.counts.admission_errors);
            return Err(internal());
        }
        if state.deadline.is_some() || host.is_closing() {
            add(&mut state.counts.rejected_closed);
            return Err(closed());
        }
        self.phase = Phase::WritingUnknown;
        state.pending.insert(self.id, self.phase);
        Ok(())
    }

    pub(super) fn committed(mut self) -> Committed {
        let runtime = self.runtime.clone();
        {
            let mut state = runtime.lock();
            if self.phase != Phase::WritingUnknown
                || state.pending.get(&self.id) != Some(&Phase::WritingUnknown)
            {
                state.inconsistent = true;
            } else {
                state.pending.insert(self.id, Phase::Committed);
            }
            add(&mut state.counts.claims_committed);
        }
        // Ledger faults must not erase a real commit or prevent existing handoff.
        self.phase = Phase::Committed;
        Committed { ticket: self, attempt: Attempt { runtime, finished: Default::default() } }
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
        match self.phase {
            Phase::BeforeWrite => add(&mut state.counts.no_write_without_worker),
            Phase::WritingUnknown => add(&mut state.counts.write_unknown_without_worker),
            Phase::Committed => add(&mut state.counts.committed_without_worker),
        }
    }
}

pub(super) struct Committed {
    ticket: Admission,
    attempt: Attempt,
}
impl Committed {
    pub(super) fn attempt(&self) -> Attempt {
        self.attempt.clone()
    }

    pub(super) fn spawn(mut self, worker: impl Future<Output = ()> + Send + 'static) {
        let mut state = self.ticket.runtime.lock();
        if state.pending.get(&self.ticket.id) != Some(&Phase::Committed) {
            state.inconsistent = true;
        }
        // No second admission after commit. Existing stop/host checks stay in
        // the worker. Tokio does not synchronously poll during spawn.
        let handle = tokio::spawn(worker);
        state.latch();
        state.workers.push(handle);
        state.pending.remove(&self.ticket.id);
        add(&mut state.counts.workers_attached);
        self.ticket.handed_off = true;
    }
}

pub(crate) struct Drain {
    runtime: Runtime,
    deadline: Instant,
}
impl Drain {
    pub(crate) async fn wait(self) -> V {
        loop {
            let (receipt, errors) = {
                let mut state = self.runtime.lock();
                let errors = state.reap(DRAIN_SCAN);
                let empty = state.pending.is_empty() && state.workers.is_empty();
                state.latch();
                if empty && state.receipt.is_none() {
                    state.receipt = Some(state.observe(false));
                }
                (state.receipt, errors)
            };
            drop(errors);
            if let Some(receipt) = receipt {
                return receipt.json();
            }
            sleep_until((Instant::now() + RECHECK).min(self.deadline)).await;
        }
    }
}
