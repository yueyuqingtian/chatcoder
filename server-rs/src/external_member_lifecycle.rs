//! Process-local observation for the existing external room member only.
//! Start commit, worker join, terminal write, and direct CLI child exit are
//! separate facts. No remote acceptance, process-tree or cleanup proof.
use crate::{
    store::{Fault, Result, V, fail, json},
    supervisor::Supervisor,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    io,
    pin::Pin,
    process::ExitStatus,
    sync::{Arc, Mutex, MutexGuard, atomic::{AtomicBool, Ordering}},
    task::{Context, Poll, Waker},
    time::Duration,
};
use tokio::{
    process::{Child, ChildStdin, ChildStdout, Command},
    task::JoinHandle,
    time::{Instant, sleep_until},
};

const BUDGET: Duration = Duration::from_secs(6);
const RECHECK: Duration = Duration::from_millis(25);

fn bump(n: &mut u64) {
    *n = n.saturating_add(1);
}
fn exhausted() -> Fault {
    fail(500, "协作观察预约失败")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Start {
    BeforeWrite,
    WriteUnknown,
    Committed,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ChildPhase {
    BeforeSpawn,
    Spawning,
    Pending,
    WaitError,
}
enum ChildEnd {
    NoChild,
    SpawnError,
    PendingUnobserved,
    WaitError,
    Exited,
}

#[derive(Default)]
struct Counts {
    reserved: u64,
    denied: u64,
    write_started: u64,
    start_committed: u64,
    handed_off: u64,
    no_write_without_handoff: u64,
    unknown_without_handoff: u64,
    committed_without_handoff: u64,
    returned: u64,
    panicked: u64,
    cancelled: u64,
    terminal_primary: u64,
    terminal_fallback: u64,
    terminal_unconfirmed: u64,
    task_pipe_polled: u64,
    task_pipe_witness_closed: u64,
    child_spawned: u64,
    child_no_spawn_attempt: u64,
    child_spawn_error: u64,
    child_pending_unobserved: u64,
    child_wait_error: u64,
    child_exited: u64,
    child_wait_errors_seen: u64,
    starts_late: u64,
    joins_late: u64,
    terminals_late: u64,
    task_pipes_late: u64,
    children_late: u64,
}

#[derive(Default)]
struct State {
    next: u64,
    deadline: Option<Instant>,
    missed: bool,
    poisoned: bool,
    inconsistent: bool,
    starts: BTreeMap<u64, Start>,
    joins: Vec<JoinHandle<()>>,
    terminals: BTreeSet<u64>,
    first_task_pipes: BTreeSet<u64>,
    children: BTreeMap<u64, ChildPhase>,
    counts: Counts,
}
impl State {
    fn late(&mut self) -> bool {
        let late = self.deadline.is_some_and(|limit| Instant::now() >= limit);
        self.missed |= late;
        late
    }

    fn reap(&mut self, deadline: Option<Instant>) {
        let counts = &mut self.counts;
        let missed = &mut self.missed;
        let mut cx = Context::from_waker(Waker::noop());
        self.joins.retain_mut(|join| {
            if deadline.is_some_and(|limit| Instant::now() >= limit) || !join.is_finished() {
                return true;
            }
            let Poll::Ready(result) = Pin::new(join).poll(&mut cx) else {
                return true;
            };
            if deadline.is_some_and(|limit| Instant::now() >= limit) {
                *missed = true;
                bump(&mut counts.joins_late);
            }
            match result {
                Ok(()) => bump(&mut counts.returned),
                Err(error) if error.is_panic() => bump(&mut counts.panicked),
                Err(_) => bump(&mut counts.cancelled),
            }
            false
        });
    }

    fn outstanding(&self) -> bool {
        !self.starts.is_empty() || !self.joins.is_empty()
            || !self.terminals.is_empty() || !self.first_task_pipes.is_empty()
            || !self.children.is_empty()
    }

    fn receipt(&self) -> V {
        let c = &self.counts;
        let (mut before, mut writing, mut committed) = (0, 0, 0);
        for phase in self.starts.values() {
            match phase {
                Start::BeforeWrite => before += 1,
                Start::WriteUnknown => writing += 1,
                Start::Committed => committed += 1,
            }
        }
        let (mut before_spawn, mut spawning, mut pending, mut wait_error) = (0, 0, 0, 0);
        for phase in self.children.values() {
            match phase {
                ChildPhase::BeforeSpawn => before_spawn += 1,
                ChildPhase::Spawning => spawning += 1,
                ChildPhase::Pending => pending += 1,
                ChildPhase::WaitError => wait_error += 1,
            }
        }
        let healthy = !self.poisoned && !self.inconsistent;
        json!({
            "event": "external_member.shutdown",
            "scope": "local_external_room_members_and_direct_cli_children_only",
            "observation_budget_ms": BUDGET.as_millis(),
            "hard_shutdown_deadline": false,
            "observation_budget_exceeded": self.missed,
            "ledger_healthy": healthy,
            "open_start_reservations": {"before_write": before, "write_outcome_unknown": writing,
                "committed_not_handed_off": committed},
            "unobserved_worker_joins": self.joins.len(),
            "open_terminal_write_witnesses": self.terminals.len(),
            "open_first_task_pipe_witnesses": self.first_task_pipes.len(),
            "open_child_witnesses": {"before_spawn": before_spawn, "spawning": spawning,
                "pending": pending, "wait_error": wait_error},
            "all_registered_worker_joins_observed_by_cutoff": healthy && self.joins.is_empty()
                && c.joins_late == 0,
            "all_local_observations_classified_by_cutoff": healthy && !self.outstanding() && !self.missed,
            "since_process_start": {
                "start": {"reserved": c.reserved, "sticky_denied": c.denied,
                    "real_write_entered_unconfirmed_at_entry": c.write_started,
                    "post_commit_post_lease_confirmed": c.start_committed,
                    "handed_to_real_worker": c.handed_off, "without_handoff": {
                       "no_write_attempt": c.no_write_without_handoff,
                       "write_outcome_unknown": c.unknown_without_handoff,
                       "start_commit_confirmed": c.committed_without_handoff}},
                "worker_join": {"returned": c.returned, "panicked": c.panicked, "cancelled": c.cancelled},
                "terminal_write": {"primary_commit_confirmed": c.terminal_primary,
                    "fallback_commit_confirmed": c.terminal_fallback,
                    "closed_without_commit_witness": c.terminal_unconfirmed},
                "first_task_pipe": {"polled_delivery_unknown": c.task_pipe_polled,
                    "witness_closed_without_poll_observation": c.task_pipe_witness_closed},
                "direct_child": {"spawn_handle_observed": c.child_spawned,
                    "no_spawn_attempt": c.child_no_spawn_attempt,
                    "spawn_error_without_observable_handle": c.child_spawn_error,
                    "pending_without_observer": c.child_pending_unobserved,
                    "last_wait_error_without_observer": c.child_wait_error,
                    "exit_observed": c.child_exited, "wait_errors_seen": c.child_wait_errors_seen},
                "observed_after_budget": {"start_handoffs_classified": c.starts_late,
                    "actual_worker_joins": c.joins_late, "terminal_outcomes_classified": c.terminals_late,
                    "task_pipe_outcomes_classified": c.task_pipes_late,
                    "direct_child_outcomes_classified": c.children_late}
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

    /// Reserve once for the request before any prepare or child spawn.
    pub(crate) fn reserve(&self, host: &Supervisor) -> Result<Option<(Admission, ChildSlot)>> {
        let mut state = self.lock();
        if !host.is_closing() && state.deadline.is_none() {
            state.reap(None);
        }
        if host.is_closing() || state.deadline.is_some() {
            bump(&mut state.counts.denied);
            return Ok(None);
        }
        let id = state.next;
        state.next = id.checked_add(1).ok_or_else(exhausted)?;
        let old_start = state.starts.insert(id, Start::BeforeWrite);
        let old_child = state.children.insert(id, ChildPhase::BeforeSpawn);
        if old_start.is_some() || old_child.is_some() {
            state.inconsistent = true;
        }
        bump(&mut state.counts.reserved);
        Ok(Some((
            Admission { runtime: self.clone(), id, phase: Start::BeforeWrite, handed_off: false },
            ChildSlot { runtime: self.clone(), id, phase: Some(ChildPhase::BeforeSpawn) },
        )))
    }

    /// Host publishes sticky close first; all observers share the same cutoff.
    pub(crate) fn seal(&self) -> Drain {
        let deadline = *self.lock().deadline.get_or_insert_with(|| Instant::now() + BUDGET);
        Drain { runtime: self.clone(), deadline }
    }
}

pub(crate) struct Admission {
    runtime: Runtime,
    id: u64,
    phase: Start,
    handed_off: bool,
}
impl Admission {
    /// After existing domain validation, immediately before its first mutation.
    /// A bookkeeping fault is not a second business gate.
    pub(crate) fn writing(&mut self, host: &Supervisor) -> Result<bool> {
        let mut state = self.runtime.lock();
        if host.is_closing() || state.deadline.is_some() {
            bump(&mut state.counts.denied);
            return Ok(false);
        }
        if self.phase != Start::BeforeWrite
            || state.starts.get(&self.id) != Some(&Start::BeforeWrite)
        {
            state.inconsistent = true;
        }
        self.phase = Start::WriteUnknown;
        state.starts.insert(self.id, self.phase);
        bump(&mut state.counts.write_started);
        Ok(true)
    }

    /// Only inside Db::run_then's post-commit/post-lease callback.
    pub(crate) fn committed(mut self) -> Committed {
        {
            let mut state = self.runtime.lock();
            if self.phase != Start::WriteUnknown
                || state.starts.get(&self.id) != Some(&Start::WriteUnknown)
            {
                state.inconsistent = true;
            }
            self.phase = Start::Committed;
            state.starts.insert(self.id, self.phase);
            bump(&mut state.counts.start_committed);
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
        if state.starts.remove(&self.id) != Some(self.phase) {
            state.inconsistent = true;
        }
        if state.late() {
            bump(&mut state.counts.starts_late);
        }
        match self.phase {
            Start::BeforeWrite => bump(&mut state.counts.no_write_without_handoff),
            Start::WriteUnknown => bump(&mut state.counts.unknown_without_handoff),
            Start::Committed => bump(&mut state.counts.committed_without_handoff),
        }
    }
}

pub(crate) struct Committed(Admission);
impl Committed {
    /// Always hands off real committed work, even after the seal or an
    /// accounting fault. Keep the start pending until the real join is
    /// registered, but do not hold the lock during Tokio spawn: the runtime
    /// can synchronously drop a rejected task while it is shutting down.
    pub(crate) fn spawn<F, W>(mut self, work: W)
    where
        F: Future<Output = ()> + Send + 'static,
        W: FnOnce(Terminal) -> F + Send + 'static,
    {
        let runtime = self.0.runtime.clone();
        {
            let mut state = runtime.lock();
            if self.0.phase != Start::Committed
                || state.starts.get(&self.0.id) != Some(&Start::Committed)
            {
                state.inconsistent = true;
            }
            if !state.terminals.insert(self.0.id) {
                state.inconsistent = true;
            }
            if !state.first_task_pipes.insert(self.0.id) {
                state.inconsistent = true;
            }
        }
        let terminal = Terminal(Arc::new(TerminalInner {
            runtime: runtime.clone(),
            id: self.0.id,
            task_pipe_polled: AtomicBool::new(false),
        }));
        // Construction of the user future is inside Tokio's real task.
        let join = tokio::spawn(async move { work(terminal).await });
        let mut state = runtime.lock();
        state.joins.push(join);
        if state.starts.remove(&self.0.id) != Some(Start::Committed) {
            state.inconsistent = true;
        }
        self.0.handed_off = true;
        bump(&mut state.counts.handed_off);
        if state.late() {
            bump(&mut state.counts.starts_late);
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) enum TerminalCommit {
    Primary,
    Fallback,
}
#[derive(Clone)]
pub(crate) struct Terminal(Arc<TerminalInner>);
struct TerminalInner {
    runtime: Runtime,
    id: u64,
    task_pipe_polled: AtomicBool,
}
impl Terminal {
    /// Called only at the first actual RoomTurnPoll of the task-pipe write,
    /// not during prepare. This cannot prove delivery, accept, or retraction.
    pub(crate) fn mark_task_pipe_polled(&self) {
        if self.0.task_pipe_polled.swap(true, Ordering::AcqRel) {
            return;
        }
        let mut state = self.0.runtime.lock();
        if !state.first_task_pipes.remove(&self.0.id) {
            state.inconsistent = true;
        }
        if state.late() {
            bump(&mut state.counts.task_pipes_late);
        }
        bump(&mut state.counts.task_pipe_polled);
    }

    /// Call from the real post-lease callback only for the expected change
    /// (affected row confirmed). A callback clone may outlive worker join.
    pub(crate) fn committed(&self, which: TerminalCommit) {
        let mut state = self.0.runtime.lock();
        if !state.terminals.remove(&self.0.id) {
            return;
        }
        if state.late() {
            bump(&mut state.counts.terminals_late);
        }
        match which {
            TerminalCommit::Primary => bump(&mut state.counts.terminal_primary),
            TerminalCommit::Fallback => bump(&mut state.counts.terminal_fallback),
        }
    }
}
impl Drop for TerminalInner {
    fn drop(&mut self) {
        let mut state = self.runtime.lock();
        if state.terminals.remove(&self.id) {
            if state.late() {
                bump(&mut state.counts.terminals_late);
            }
            bump(&mut state.counts.terminal_unconfirmed);
        }
        if state.first_task_pipes.remove(&self.id) {
            if state.late() {
                bump(&mut state.counts.task_pipes_late);
            }
            bump(&mut state.counts.task_pipe_witness_closed);
        }
    }
}

/// Non-cloneable one-child slot; callers cannot pass arbitrary handles or statuses.
pub(crate) struct ChildSlot {
    runtime: Runtime,
    id: u64,
    phase: Option<ChildPhase>,
}
impl ChildSlot {
    fn change(&mut self, next: ChildPhase) {
        let Some(previous) = self.phase else { return };
        let mut state = self.runtime.lock();
        if state.children.insert(self.id, next) != Some(previous) {
            state.inconsistent = true;
        }
        self.phase = Some(next);
        if next == ChildPhase::WaitError {
            bump(&mut state.counts.child_wait_errors_seen);
        }
    }

    fn close(&mut self, end: ChildEnd) {
        let Some(previous) = self.phase.take() else { return };
        let mut state = self.runtime.lock();
        if state.children.remove(&self.id) != Some(previous) {
            state.inconsistent = true;
        }
        if state.late() {
            bump(&mut state.counts.children_late);
        }
        match end {
            ChildEnd::NoChild => bump(&mut state.counts.child_no_spawn_attempt),
            ChildEnd::SpawnError => bump(&mut state.counts.child_spawn_error),
            ChildEnd::PendingUnobserved => bump(&mut state.counts.child_pending_unobserved),
            ChildEnd::WaitError => bump(&mut state.counts.child_wait_error),
            ChildEnd::Exited => bump(&mut state.counts.child_exited),
        }
    }
}
impl Drop for ChildSlot {
    fn drop(&mut self) {
        match self.phase {
            Some(ChildPhase::BeforeSpawn) => self.close(ChildEnd::NoChild),
            Some(ChildPhase::Spawning | ChildPhase::Pending) => self.close(ChildEnd::PendingUnobserved),
            Some(ChildPhase::WaitError) => self.close(ChildEnd::WaitError),
            None => {}
        }
    }
}

/// Existing Process/TempDir owner retains pipe and home cleanup. If wait is
/// detached, move this exact wrapper into it. Never exports child identity.
pub(crate) struct ObservedChild {
    child: Child,
    observer: Option<ChildSlot>,
}
impl ObservedChild {
    pub(crate) fn spawn_if(
        command: &mut Command, mut observer: Option<ChildSlot>, admitted: impl FnOnce() -> bool,
    ) -> io::Result<Option<Self>> {
        if let Some(slot) = observer.as_mut() {
            slot.change(ChildPhase::Spawning);
        }
        // The callback is the caller's final nonblocking admission load:
        // do not acquire an observer lock between it and the actual spawn.
        if !admitted() {
            if let Some(slot) = observer.as_mut() {
                slot.close(ChildEnd::NoChild);
            }
            return Ok(None);
        }
        let child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                // Tokio runs std spawn before building async pipe wrappers:
                // Err is not proof the OS made no child.
                if let Some(slot) = observer.as_mut() {
                    slot.close(ChildEnd::SpawnError);
                }
                return Err(error);
            }
        };
        if let Some(slot) = observer.as_mut() {
            slot.change(ChildPhase::Pending);
            bump(&mut slot.runtime.lock().counts.child_spawned);
        }
        Ok(Some(Self { child, observer }))
    }
    pub(crate) fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.child.stdin.take()
    }
    pub(crate) fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout.take()
    }
    pub(crate) fn start_kill(&mut self) -> io::Result<()> {
        self.child.start_kill()
    }
    pub(crate) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        let result = self.child.try_wait();
        if let Some(slot) = self.observer.as_mut() {
            match &result {
                Ok(Some(_)) => slot.close(ChildEnd::Exited),
                Ok(None) => slot.change(ChildPhase::Pending),
                Err(_) => slot.change(ChildPhase::WaitError),
            }
        }
        result
    }
    pub(crate) async fn wait(&mut self) -> io::Result<ExitStatus> {
        let result = self.child.wait().await;
        if let Some(slot) = self.observer.as_mut() {
            match &result {
                Ok(_) => slot.close(ChildEnd::Exited),
                Err(_) => slot.change(ChildPhase::WaitError),
            }
        }
        result
    }
    pub(crate) async fn kill(&mut self) -> io::Result<()> {
        // Same order as pinned Tokio Child::kill, observing only its real wait.
        self.start_kill()?;
        self.wait().await?;
        Ok(())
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
                    state.reap(Some(self.deadline));
                }
                let outstanding = state.outstanding();
                if Instant::now() >= self.deadline {
                    state.missed |= outstanding;
                    return state.receipt();
                }
                if !outstanding {
                    return state.receipt();
                }
            }
            sleep_until((Instant::now() + RECHECK).min(self.deadline)).await;
        }
    }
}
