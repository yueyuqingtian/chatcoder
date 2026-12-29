//! Private lifetime accounting for the built-in symbol-index domain only.
use crate::store::{V, json};
use std::{
    collections::BTreeMap,
    future::{Future, poll_fn},
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard},
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    sync::watch,
    task::JoinHandle,
    time::{Instant, timeout_at},
};

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum Kind {
    Worker,
    Poller,
    Blocking,
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum WorkerProof {
    QueuedCancelled,
    NotCreated,
    NaturalExit,
    OtherExit,
    WaitedAfterCancel,
    Unconfirmed,
}

struct Entry {
    kind: Kind,
    proof: Option<WorkerProof>,
    finished: bool,
    failed: bool,
    join_expected: bool,
    joined: bool,
    task: Option<JoinHandle<()>>,
}

impl Entry {
    fn new(kind: Kind) -> Self {
        Self {
            kind,
            proof: None,
            finished: false,
            failed: false,
            join_expected: false,
            joined: false,
            task: None,
        }
    }

    fn settled(&self) -> bool {
        self.finished && (!self.join_expected || self.joined)
    }

    fn worker_unconfirmed(&self) -> bool {
        self.kind == Kind::Worker && matches!(self.proof, None | Some(WorkerProof::Unconfirmed))
    }

    fn poll_join(&mut self, cx: &mut Context<'_>) {
        if let Some(task) = self.task.as_mut()
            && let Poll::Ready(result) = Pin::new(task).poll(cx)
        {
            self.task = None;
            self.joined = true;
            if result.is_err() {
                self.failed = true;
                self.finished = true;
            }
        }
    }
}

#[derive(Default)]
struct State {
    open: bool,
    next: u64,
    entries: BTreeMap<u64, Entry>,
    prior_unconfirmed_workers: u64,
    prior_failed_tasks: u64,
    prior_poller: Option<&'static str>,
}

impl State {
    fn prune(&mut self) {
        // There is no history of completed normal work. Retain pending reservations
        // and count earlier unknown outcomes without storing paths, PIDs, or IDs.
        let mut cx = Context::from_waker(std::task::Waker::noop());
        self.entries.retain(|_, entry| {
            // Poll only already-finished handles here, so an earlier panic is
            // observed rather than mistaken for a successful retired task.
            if entry.task.as_ref().is_some_and(JoinHandle::is_finished) {
                entry.poll_join(&mut cx);
            }
            if !entry.settled() {
                return true;
            }
            self.prior_unconfirmed_workers += u64::from(entry.worker_unconfirmed());
            self.prior_failed_tasks += u64::from(entry.failed);
            if entry.kind == Kind::Poller {
                self.prior_poller = Some(if entry.failed {
                    "unconfirmed"
                } else {
                    "joined"
                });
            }
            false
        });
    }

    fn report(&self, timed_out: bool) -> V {
        let mut pending_tasks = 0;
        let mut pending_blocking = 0;
        let mut failed_tasks = self.prior_failed_tasks;
        let mut queued = 0;
        let mut not_created = 0;
        let mut natural = 0;
        let mut other_exit = 0;
        let mut waited = 0;
        let mut unknown = 0;
        let mut poller = self.prior_poller.unwrap_or("not_started");
        for entry in self.entries.values() {
            if !entry.settled() {
                pending_tasks += 1;
                pending_blocking += usize::from(entry.kind == Kind::Blocking);
            }
            failed_tasks += u64::from(entry.failed);
            if entry.kind == Kind::Poller {
                poller = if entry.settled() && !entry.failed {
                    "joined"
                } else {
                    "unconfirmed"
                };
            }
            if entry.kind == Kind::Worker {
                match entry.proof {
                    Some(WorkerProof::QueuedCancelled) => queued += 1,
                    Some(WorkerProof::NotCreated) => not_created += 1,
                    Some(WorkerProof::NaturalExit) => natural += 1,
                    Some(WorkerProof::OtherExit) => other_exit += 1,
                    Some(WorkerProof::WaitedAfterCancel) => waited += 1,
                    Some(WorkerProof::Unconfirmed) | None => unknown += 1,
                }
            }
        }
        json!({
            "timed_out":timed_out,
            "all_confirmed":!timed_out && pending_tasks == 0 && unknown == 0
                && self.prior_unconfirmed_workers == 0 && failed_tasks == 0,
            "queued_cancelled":queued,"not_created":not_created,"natural_exit":natural,
            "other_exit_observed":other_exit,"waited_after_cancel":waited,"unconfirmed_workers":unknown,
            "prior_unconfirmed_workers":self.prior_unconfirmed_workers,"failed_tasks":failed_tasks,
            "pending_tasks":pending_tasks,"pending_blocking":pending_blocking,"poller":poller,
        })
    }
}

pub(super) struct Lifecycle {
    state: Mutex<State>,
    change: watch::Sender<u64>,
    close: watch::Sender<bool>,
}

impl Lifecycle {
    pub(super) fn new() -> Self {
        let (change, _) = watch::channel(0);
        let (close, _) = watch::channel(false);
        Self {
            state: Mutex::new(State::default()),
            change,
            close,
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|err| err.into_inner())
    }

    fn changed(&self) {
        self.change
            .send_modify(|serial| *serial = serial.wrapping_add(1));
    }

    pub(super) fn open(&self) {
        let mut state = self.state();
        // A closed lifetime is terminal. This API is called only once per process.
        if !*self.close.borrow() {
            state.open = true;
        }
    }

    pub(super) fn accepting(&self) -> bool {
        self.state().open
    }

    pub(super) fn closing(&self) -> watch::Receiver<bool> {
        self.close.subscribe()
    }

    pub(super) fn reserve(self: &Arc<Self>, kind: Kind) -> Option<Ticket> {
        let id = {
            let mut state = self.state();
            if !state.open {
                return None;
            }
            state.prune();
            let id = state.next;
            state.next = state.next.checked_add(1)?;
            state.entries.insert(id, Entry::new(kind));
            id
        };
        self.changed();
        Some(Ticket {
            key: Key {
                scope: self.clone(),
                id,
            },
            finished: false,
        })
    }

    pub(super) fn close(&self) {
        // Same short lock as reserve: shutdown sees all older reservations,
        // including submitters that have not yet written anything or spawned.
        {
            let mut state = self.state();
            state.prune();
            state.open = false;
            self.close.send_replace(true);
        }
        self.changed();
    }

    pub(super) async fn wait_report_from(&self, started: Instant, budget: Duration) -> V {
        let deadline = started + budget;
        let mut changes = self.change.subscribe();
        let collection = async {
            loop {
                let mut notice = std::pin::pin!(changes.changed());
                let report = poll_fn(|cx| {
                    // The outer timeout wakes this poll; even a later ready task
                    // must not turn a spent deadline into a positive receipt.
                    if Instant::now() >= deadline {
                        return Poll::Pending;
                    }
                    {
                        let mut state = self.state();
                        if Instant::now() >= deadline {
                            return Poll::Ready(Some(state.report(true)));
                        }
                        for entry in state.entries.values_mut() {
                            entry.poll_join(cx);
                        }
                        if state.entries.values().all(Entry::settled) {
                            let report = state.report(false);
                            return Poll::Ready(Some(if Instant::now() < deadline {
                                report
                            } else {
                                state.report(true)
                            }));
                        }
                    }
                    match notice.as_mut().poll(cx) {
                        Poll::Ready(_) => Poll::Ready(None),
                        Poll::Pending => Poll::Pending,
                    }
                })
                .await;
                if let Some(report) = report {
                    return report;
                }
            }
        };
        let mut report = match timeout_at(deadline, collection).await {
            Ok(report) => report,
            Err(_) => self.state().report(true),
        };
        report["budget_ms"] = json!(budget.as_millis() as u64);
        report["elapsed_ms"] = json!(started.elapsed().as_millis() as u64);
        report
    }
}

/// A submitter owns this even when no HTTP response or workspace entry exists.
pub(super) struct Ticket {
    key: Key,
    finished: bool,
}

impl Ticket {
    pub(super) fn worker_proof(&self, proof: WorkerProof) {
        self.key.update(|entry| entry.proof = Some(proof));
    }

    pub(super) fn expecting_task(&self) -> Key {
        self.key.update(|entry| entry.join_expected = true);
        Key {
            scope: self.key.scope.clone(),
            id: self.key.id,
        }
    }

    pub(super) fn finish(mut self) {
        self.key.update(|entry| entry.finished = true);
        self.finished = true;
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        if !self.finished {
            // Panic or an abandoned task is an unknown outcome, never proof of exit.
            self.key.update(|entry| {
                entry.failed = true;
                entry.finished = true;
            });
        }
    }
}

pub(super) struct Key {
    scope: Arc<Lifecycle>,
    id: u64,
}
impl Key {
    fn update(&self, change: impl FnOnce(&mut Entry)) {
        if let Some(entry) = self.scope.state().entries.get_mut(&self.id) {
            change(entry);
        }
        self.scope.changed();
    }

    pub(super) fn attach(self, task: JoinHandle<()>) {
        self.update(|entry| entry.task = Some(task));
    }
}

#[cfg(test)]
#[path = "lifecycle_tests.rs"]
mod tests;
