//! Graceful-stop observations for the host's main-generation workers only.
//! Jobs still owns user stop delivery. A Tokio join, a SQLite result and a possible
//! provider dispatch are distinct facts. Nothing here owns a process or provider.
use crate::store::{Result, V, fail, json};
use std::{
    collections::BTreeMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard},
    task::{Context, Poll, Waker},
    time::Duration,
};
use tokio::{
    sync::watch,
    task::JoinHandle,
    time::{Instant, sleep_until},
};

const OBSERVATION: Duration = Duration::from_secs(6);
const RECHECK: Duration = Duration::from_millis(25);

#[derive(Clone, Copy)]
enum Phase {
    BeforeWrite,
    WriteOutcomeUnknown,
    Committed,
}

#[derive(Clone, Copy)]
pub(crate) enum StoreOutcome {
    TerminalCommitted,
    AwaitingConfirmationCommitted,
    FallbackCommitted,
    Unconfirmed,
}

#[derive(Clone, Copy)]
pub(crate) enum Upstream {
    NotPolled,
    CompletedLocally,
    DeliveryUnknown,
}

pub(crate) struct Completion {
    pub(crate) store: StoreOutcome,
    pub(crate) upstream: Upstream,
}

#[derive(Default)]
struct Counts {
    reserved: u64,
    rejected_closed: u64,
    no_write_attempt_no_worker: u64,
    write_unknown_no_worker: u64,
    committed_no_worker: u64,
    pre_worker_panic_observed: u64,
    spawned: u64,
    returned: u64,
    join_panic: u64,
    join_cancelled: u64,
    turn_terminal_committed: u64,
    awaiting_confirmation_committed: u64,
    fallback_committed: u64,
    store_unconfirmed: u64,
    upstream_not_polled: u64,
    upstream_completed_locally: u64,
    upstream_delivery_unknown: u64,
}

#[derive(Default)]
struct State {
    deadline: Option<Instant>,
    next: u64,
    pending: BTreeMap<u64, Phase>,
    workers: Vec<JoinHandle<Completion>>,
    counts: Counts,
    poisoned: bool,
}
impl State {
    fn reap_ready(&mut self, deadline: Option<Instant>) {
        // Already-finished joins only, with neither a blocking wait nor a lock held over await.
        let mut cx = Context::from_waker(Waker::noop());
        let mut i = 0;
        while i < self.workers.len() {
            if deadline.is_some_and(|limit| Instant::now() >= limit) {
                break;
            }
            if !self.workers[i].is_finished() {
                i += 1;
                continue;
            }
            let Poll::Ready(exit) = Pin::new(&mut self.workers[i]).poll(&mut cx) else {
                i += 1;
                continue;
            };
            drop(self.workers.swap_remove(i));
            let c = &mut self.counts;
            match exit {
                Ok(outcome) => {
                    c.returned += 1;
                    match outcome.store {
                        StoreOutcome::TerminalCommitted => c.turn_terminal_committed += 1,
                        StoreOutcome::AwaitingConfirmationCommitted => c.awaiting_confirmation_committed += 1,
                        StoreOutcome::FallbackCommitted => c.fallback_committed += 1,
                        StoreOutcome::Unconfirmed => c.store_unconfirmed += 1,
                    }
                    match outcome.upstream {
                        Upstream::NotPolled => c.upstream_not_polled += 1,
                        Upstream::CompletedLocally => c.upstream_completed_locally += 1,
                        Upstream::DeliveryUnknown => c.upstream_delivery_unknown += 1,
                    }
                }
                Err(e) => {
                    if e.is_panic() {
                        c.join_panic += 1;
                    } else {
                        c.join_cancelled += 1;
                    }
                    c.store_unconfirmed += 1;
                    c.upstream_delivery_unknown += 1;
                }
            }
        }
    }

    fn receipt(&self, timed_out: bool) -> V {
        let c = &self.counts;
        json!({
            "event":"generation.shutdown",
            "scope":"local_generation_workers_only",
            "observation_budget_ms":OBSERVATION.as_millis(),
            "hard_shutdown_deadline":false,
            "timed_out":timed_out,
            "lock_poisoned":self.poisoned,
            "unconfirmed_pre_worker":self.pending.len(),
            "unconfirmed_worker_exit":self.workers.len(),
            // Local handle observation is independent of prior write/handoff or provider outcomes.
            "all_worker_exits_observed":!timed_out && !self.poisoned
                && self.pending.is_empty() && self.workers.is_empty(),
            "since_process_start":{
                "admissions":{
                    "reserved":c.reserved,"rejected_closed":c.rejected_closed,
                    "no_durable_write_attempt_no_worker":c.no_write_attempt_no_worker,
                    "write_outcome_unknown_no_worker":c.write_unknown_no_worker,
                    "committed_without_worker":c.committed_no_worker,
                    "pre_worker_panic_observed":c.pre_worker_panic_observed
                },
                "worker_joins":{
                    "spawned":c.spawned,"worker_returned":c.returned,
                    "join_panicked":c.join_panic,"join_cancelled":c.join_cancelled
                },
                "database":{
                    "turn_terminal_committed":c.turn_terminal_committed,
                    "awaiting_confirmation_committed":c.awaiting_confirmation_committed,
                    "fallback_committed":c.fallback_committed,
                    "store_unconfirmed":c.store_unconfirmed
                },
                "upstream":{
                    "not_polled":c.upstream_not_polled,
                    "completed_locally":c.upstream_completed_locally,
                    "delivery_unknown":c.upstream_delivery_unknown
                }
            }
        })
    }
}

struct Inner {
    state: Mutex<State>,
    stop: watch::Sender<bool>,
}

#[derive(Clone)]
pub(crate) struct Runtime(Arc<Inner>);
impl Default for Runtime {
    fn default() -> Self {
        Self(Arc::new(Inner {
            state: Mutex::new(State::default()),
            stop: watch::channel(false).0,
        }))
    }
}
impl Runtime {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|error| {
            let mut state = error.into_inner();
            state.poisoned = true;
            state
        })
    }

    pub(crate) fn reserve(&self) -> Result<Admission> {
        let mut state = self.lock();
        if state.deadline.is_some() || state.poisoned {
            state.counts.rejected_closed += 1;
            return Err(fail(503, "服务正在关闭"));
        }
        // Passive reaping on the next generation reservation or during shutdown observation.
        state.reap_ready(None);
        let id = state.next;
        state.next = id.checked_add(1).ok_or_else(|| fail(503, "服务正在关闭"))?;
        state.pending.insert(id, Phase::BeforeWrite);
        state.counts.reserved += 1;
        Ok(Admission { runtime: self.clone(), id })
    }

    /// The same lock linearizes reserve and seal. Already-issued tickets may finish handoff.
    pub(crate) fn seal(&self) -> Drain {
        let limit = Instant::now() + OBSERVATION;
        let mut state = self.lock();
        let deadline = *state.deadline.get_or_insert(limit);
        // Publish the sticky bit before releasing the same lock used to attach a worker.
        // A worker attached after the seal cannot first poll its provider with stop still false.
        self.0.stop.send_replace(true);
        Drain { runtime: self.clone(), deadline }
    }
}

pub(crate) struct Admission {
    runtime: Runtime,
    id: u64,
}
impl Admission {
    fn phase(&self, value: Phase) {
        if let Some(entry) = self.runtime.lock().pending.get_mut(&self.id) {
            *entry = value;
        }
    }

    pub(crate) fn writing(&self) {
        self.phase(Phase::WriteOutcomeUnknown);
    }

    /// Call only from Db::run_then's successful post-commit, post-lease callback.
    pub(crate) fn committed(self) -> Self {
        self.phase(Phase::Committed);
        self
    }

    pub(crate) fn shutdown_signal(&self) -> watch::Receiver<bool> {
        self.runtime.0.stop.subscribe()
    }

    pub(crate) fn spawn(self, work: impl Future<Output = Completion> + Send + 'static) {
        let mut state = self.runtime.lock();
        // Synchronous handoff: a seal/deadline observer sees either the reservation or the handle.
        let handle = tokio::spawn(work);
        state.workers.push(handle);
        state.counts.spawned += 1;
        state.pending.remove(&self.id);
        drop(state);
    }
}
impl Drop for Admission {
    fn drop(&mut self) {
        let mut state = self.runtime.lock();
        if let Some(phase) = state.pending.remove(&self.id) {
            match phase {
                Phase::BeforeWrite => state.counts.no_write_attempt_no_worker += 1,
                Phase::WriteOutcomeUnknown => state.counts.write_unknown_no_worker += 1,
                Phase::Committed => state.counts.committed_no_worker += 1,
            }
            if std::thread::panicking() {
                state.counts.pre_worker_panic_observed += 1;
            }
        }
    }
}

pub(crate) struct Drain {
    runtime: Runtime,
    deadline: Instant,
}
impl Drain {
    pub(crate) async fn wait(self) -> V {
        // Observed after locking the short ledger; contention may delay the local receipt.
        loop {
            {
                let mut state = self.runtime.lock();
                if Instant::now() < self.deadline {
                    state.reap_ready(Some(self.deadline));
                }
                let timed_out = Instant::now() >= self.deadline;
                if timed_out || (state.pending.is_empty() && state.workers.is_empty()) {
                    return state.receipt(timed_out);
                }
            }
            // Observation only. Do not abort remaining tasks or turn an elapsed budget into proof.
            sleep_until((Instant::now() + RECHECK).min(self.deadline)).await;
        }
    }
}
