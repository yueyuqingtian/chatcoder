//! Local Tokio-worker observation for native workflow only. This ledger neither
//! owns workflow queue entries nor says anything about provider receipt or SQLite.
//! The existing Supervisor still supplies cooperative stop; this file never aborts.

use crate::{store::{V, json}, supervisor::Supervisor};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    ops::Bound::{Excluded, Unbounded},
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard},
    task::{Context, Poll, Waker},
    time::Duration,
};
use tokio::{
    task::{JoinError, JoinHandle},
    time::{Instant, sleep_until},
};

const BUDGET: Duration = Duration::from_secs(6);
const RECHECK: Duration = Duration::from_millis(25);
const LAUNCH_SCAN: usize = 8;
const DRAIN_SCAN: usize = 48;

#[derive(Clone, Copy, Default)]
struct Counts {
    reserved: u64,
    attached: u64,
    rejected_closed: u64,
    released_without_observed_handle: u64,
    pre_attach_unwind_observed: u64,
    returned: u64,
    panicked: u64,
    cancelled: u64,
}

#[derive(Default)]
struct State {
    deadline: Option<Instant>,
    sealed_receipt: Option<Observation>,
    next: u64,
    pending: BTreeSet<u64>,
    handles: BTreeMap<u64, JoinHandle<()>>,
    cursor: Option<u64>,
    counts: Counts,
    poisoned: bool,
    ids_exhausted: bool,
}

fn bump(value: &mut u64) {
    *value = value.saturating_add(1);
}

impl State {
    /// The cursor bounds lock work per pass, even when many handles are alive.
    /// No large scan or wait occurs during a launch's admission.
    fn reap(&mut self, budget: usize) -> Vec<JoinError> {
        let mut cx = Context::from_waker(Waker::noop());
        let mut errors = Vec::new();
        for _ in 0..budget.min(self.handles.len()) {
            self.latch_deadline();
            if self.sealed_receipt.is_some() {
                break;
            }
            let next = self.cursor.and_then(|id| {
                self.handles.range((Excluded(id), Unbounded)).next().map(|(&id, _)| id)
            });
            let Some(id) = next.or_else(|| self.handles.first_key_value().map(|(&id, _)| id)) else {
                break;
            };
            self.cursor = Some(id);
            let exit = match self.handles.get_mut(&id) {
                Some(handle) if handle.is_finished() => Pin::new(handle).poll(&mut cx),
                _ => continue,
            };
            let Poll::Ready(exit) = exit else { continue };
            // If the poll itself crossed the deadline, preserve the unobserved
            // handle in the immutable cutoff receipt before recording its join.
            self.latch_deadline();
            drop(self.handles.remove(&id));
            match exit {
                Ok(()) => bump(&mut self.counts.returned),
                Err(error) => {
                    if error.is_panic() {
                        bump(&mut self.counts.panicked);
                    } else if error.is_cancelled() {
                        bump(&mut self.counts.cancelled);
                    }
                    // Private JoinError and any panic payload are never serialized
                    // and are dropped outside the short state lock.
                    errors.push(error);
                }
            }
        }
        errors
    }

    fn latch_deadline(&mut self) {
        if self.sealed_receipt.is_none()
            && self.deadline.is_some_and(|limit| Instant::now() >= limit)
        {
            self.sealed_receipt = Some(self.snapshot(true));
        }
    }

    fn snapshot(&self, timed_out: bool) -> Observation {
        Observation {
            timed_out,
            poisoned: self.poisoned,
            ids_exhausted: self.ids_exhausted,
            pending: self.pending.len(),
            unobserved: self.handles.len(),
            counts: self.counts,
        }
    }
}

#[derive(Clone, Copy)]
struct Observation {
    timed_out: bool,
    poisoned: bool,
    ids_exhausted: bool,
    pending: usize,
    unobserved: usize,
    counts: Counts,
}

impl Observation {
    fn json(self) -> V {
        let c = self.counts;
        let observed = !self.timed_out && !self.poisoned && self.unobserved == 0;
        json!({
            "event":"workflow.workers.shutdown",
            "scope":"local_workflow_tokio_workers_only",
            "observation_budget_ms": BUDGET.as_millis(),
            "hard_shutdown_deadline":false,
            "timed_out":self.timed_out,
            "lock_poisoned":self.poisoned,
            "reservation_ids_exhausted":self.ids_exhausted,
            "pending_reservations":self.pending,
            "unobserved_joins":self.unobserved,
            "all_registered_worker_exits_observed":observed,
            "all_launches_accounted_for":observed && !self.ids_exhausted && self.pending == 0
                && c.released_without_observed_handle == 0,
            "since_process_start":{
                "reserved":c.reserved,"attached":c.attached,"rejected_closed":c.rejected_closed,
                "released_without_observed_handle":c.released_without_observed_handle,
                "pre_attach_unwind_observed":c.pre_attach_unwind_observed,
                "returned":c.returned,"join_panicked":c.panicked,"join_cancelled":c.cancelled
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
        // Every entry to a mutating path freezes the pre-mutation evidence if late.
        state.latch_deadline();
        state
    }

    pub(crate) fn reserve(&self, supervisor: &Supervisor) -> Option<Reservation> {
        let (admission, errors) = {
            let mut state = self.lock();
            if state.deadline.is_some() || supervisor.is_closing() {
                bump(&mut state.counts.rejected_closed);
                return None;
            }
            let errors = state.reap(LAUNCH_SCAN);
            let next = state.next.checked_add(1);
            // This sticky read under the ownership lock is the admission point.
            // Reaping can overlap host close; a prior caller check isn't enough.
            let admission = if supervisor.is_closing() {
                bump(&mut state.counts.rejected_closed);
                None
            } else if let Some(id) = next {
                state.pending.insert(id);
                state.next = id;
                bump(&mut state.counts.reserved);
                Some(Reservation { runtime: self.clone(), id: Some(id) })
            } else {
                state.ids_exhausted = true;
                None
            };
            (admission, errors)
        };
        drop(errors);
        admission
    }

    /// The same lock linearizes reservation, local handle attachment and seal.
    /// Work granted before seal can still attach; it keeps the old host checks.
    /// No cooperative cancellation is issued from this observer.
    pub(crate) fn seal(&self) -> Drain {
        let mut state = self.lock();
        let empty = state.pending.is_empty() && state.handles.is_empty();
        let deadline = *state.deadline.get_or_insert_with(|| Instant::now() + BUDGET);
        // Empty is proven at seal, not deferred until the first cleanup poll.
        if state.sealed_receipt.is_none() && empty {
            state.sealed_receipt = Some(state.snapshot(false));
        }
        Drain { runtime: self.clone(), deadline }
    }
}

pub(crate) struct Reservation {
    runtime: Runtime,
    id: Option<u64>,
}

impl Reservation {
    pub(crate) fn spawn(mut self, worker: impl Future<Output = ()> + Send + 'static) {
        let id = self.id.expect("workflow worker reservation");
        let mut state = self.runtime.lock();
        // Tokio spawn does not poll the future synchronously. The observer sees
        // either the pre-spawn reservation or the real owned JoinHandle.
        let handle = tokio::spawn(worker);
        state.latch_deadline();
        state.handles.insert(id, handle);
        state.pending.remove(&id);
        bump(&mut state.counts.attached);
        self.id = None;
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        let Some(id) = self.id.take() else { return };
        let mut state = self.runtime.lock();
        if state.pending.remove(&id) {
            // No observation of handoff: this does not prove a queue change or
            // any other side effect did not occur before a drop or panic.
            bump(&mut state.counts.released_without_observed_handle);
            if std::thread::panicking() {
                bump(&mut state.counts.pre_attach_unwind_observed);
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
        loop {
            let (receipt, errors) = {
                let mut state = self.runtime.lock();
                let errors = state.reap(DRAIN_SCAN);
                // Commit the result against the one absolute cutoff after taking
                // the lock and scanning. A later wait cannot turn timeout to success.
                let empty = state.pending.is_empty() && state.handles.is_empty();
                state.latch_deadline();
                if state.sealed_receipt.is_none() && empty {
                    state.sealed_receipt = Some(state.snapshot(false));
                }
                (state.sealed_receipt, errors)
            };
            drop(errors);
            if let Some(receipt) = receipt {
                return receipt.json();
            }
            sleep_until((Instant::now() + RECHECK).min(self.deadline)).await;
        }
    }
}
