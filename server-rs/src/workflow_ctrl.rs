//! 工作流显式控制。状态、节点、事件序号在同一写事务内更新；提交后推送。
use crate::{
    App,
    input::{Input, validation},
    scope::Scope,
    store::*,
    workflow_pause::UserPause,
    workflows,
    ws::StopTicket,
};
use std::{future::Future, pin::Pin};

pub(crate) const CANCEL_ROUTE: &str = "/api/workflows/{program_id}/cancel";
pub(crate) const SESSION_STOP_ROUTE: &str = "/api/sessions/{session_id}/stop";

/// Capabilities for persisting and locally closing an existing program. No
/// engine, provider, request dispatch, or method to start a workflow here.
#[derive(Clone, Copy)]
pub(crate) struct ControlHost<'a> {
    pub db: &'a Db,
    pub programs: &'a crate::workflow_pool::StopPort,
    pub hub: &'a crate::ws::Hub,
}
#[derive(Clone, Copy)]
pub(crate) struct SessionStopHost<'a> {
    pub control: ControlHost<'a>,
    pub jobs: &'a crate::ws::Jobs,
    pub steps: &'a crate::step_retry::Registry,
}
const UPDATED: &str = "workflow.run.updated";
const LOG: &str = "workflow.log.appended";

#[derive(Clone, Copy)]
enum Action {
    Cancel(&'static str),
    Pause(&'static str, &'static str),
}
struct Change {
    session: i64,
    items: Vec<(&'static str, V)>,
    reply: V,
}
fn transition(c: &Connection, id: i64, action: Action, seq: i64, mark: V) -> Result<Change> {
    let (session, mut cursor, status) = c
        .query_row(
            "SELECT session_id,last_seq,status FROM workflow_runs WHERE id=? AND kind='program' AND parent_run_id IS NULL",
            [id],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| fail(404, "工作流不存在"))?;
    if seq != cursor
        || (matches!(action, Action::Pause("turn_stop" | "archived", _)) && status != "running")
    {
        return Err(fail(409, "工作流状态已变化，请刷新后再试"));
    }
    if !crate::workflow_dag::same_program_children(c, id, session)? {
        return Err(program_changed());
    }
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Micros, false);
    let note = match action {
        Action::Cancel(reason) => {
            crate::workflow_dag::cut(c, id, "cancelled")?;
            c.execute("UPDATE workflow_nodes SET status='cancelled',reason=NULL,finished_at=? WHERE run_id IN
            (SELECT id FROM workflow_runs WHERE parent_run_id=?) AND status NOT IN ('done','skipped','failed','cancelled')",params![now,id])?;
            c.execute("UPDATE workflow_runs SET status='cancelled',finished_at=?1,updated_at=?1 WHERE parent_run_id=?2",params![now,id])?;
            if c.execute("UPDATE workflow_runs SET status='cancelled',finished_at=?1,updated_at=?1,closed_reason=?2
                WHERE id=?3 AND session_id=?4 AND kind='program' AND parent_run_id IS NULL",
                params![now,reason,id,session])? != 1 { return Err(program_changed()); }
            json!({"text":"工作流已取消","level":"info"})
        }
        Action::Pause(kind, reason) => {
            crate::workflow_dag::cut(c, id, "interrupted")?;
            c.execute(
                "UPDATE workflow_nodes SET status='pending',reason=NULL WHERE status='queued'
             AND run_id IN (SELECT id FROM workflow_runs WHERE parent_run_id=?)",
                [id],
            )?;
            c.execute("UPDATE workflow_runs SET status='paused',updated_at=? WHERE parent_run_id=? AND status IN ('running','waiting_human')",params![now,id])?;
            if c.execute("UPDATE workflow_runs SET status='paused',pause_kind=?1,pause_reason=?2,paused_at=?3,updated_at=?3,fingerprint_json=?4
                WHERE id=?5 AND session_id=?6 AND kind='program' AND parent_run_id IS NULL",
                params![kind,reason,now,mark,id,session])? != 1 { return Err(program_changed()); }
            json!({"text":format!("已暂停：{reason}"),"level":"warn"})
        }
    };
    let mut reply = workflows::snapshot(c, id)?;
    let mut count = 0usize;
    let mut done = 0usize;
    for flow in reply["flows"].as_array().into_iter().flatten() {
        for node in flow["nodes"].as_array().into_iter().flatten() {
            count += 1;
            done += usize::from(matches!(node["status"].as_str(), Some("done" | "skipped")));
        }
    }
    let update = json!({"status":reply["run"]["status"],"pause_kind":reply["run"]["pause_kind"],
      "progress":{"done":done,"total":count},"session_id":session});
    let mut items = vec![(UPDATED, update), (LOG, note)];
    if matches!(action, Action::Cancel(_)) {
        items.reverse()
    }
    for (name, payload) in &mut items {
        cursor += 1;
        if c.execute(
            "INSERT INTO workflow_events(run_id,seq,type,payload_json) VALUES(?,?,?,?)",
            params![id, cursor, *name, *payload],
        )? != 1 { return Err(program_changed()); }
        payload["run_id"] = json!(id);
        payload["node_key"] = V::Null;
        payload["run_seq"] = json!(cursor);
    }
    if c.execute(
        "UPDATE workflow_runs SET last_seq=? WHERE id=? AND session_id=? AND kind='program' AND parent_run_id IS NULL",
        params![cursor, id, session],
    )? != 1 { return Err(program_changed()); }
    if cursor > 1000 {
        c.execute(
            "DELETE FROM workflow_events WHERE run_id=? AND seq<=?",
            [id, cursor - 1000],
        )?;
    }
    reply["run"]["last_seq"] = V::from(cursor);
    Ok(Change {
        session,
        items,
        reply,
    })
}
#[cfg(feature="concentrated-session-stop-preview")]
pub(crate) struct NativeExactPause(Change);
#[cfg(feature="concentrated-session-stop-preview")]
impl NativeExactPause {
    pub(crate) fn publish(self,hub:&crate::ws::Hub) {
        let change=self.0;
        for (kind,payload) in change.items { hub.publish(change.session,kind,payload); }
    }
}

// The caller owns the privately authorized, revalidated complete original
// program/holder cohort. Reuse the normal SQL pause, never the legacy queue clear.
#[cfg(feature="concentrated-session-stop-preview")]
pub(crate) fn pause_native_exact(c:&Connection,sid:i64,pid:i64,seq:i64,mark:V)->Result<NativeExactPause>{
    let ok=c.query_row("SELECT EXISTS(SELECT 1 FROM main.workflow_runs
        WHERE id=? AND session_id=? AND kind='program' AND parent_run_id IS NULL
           AND (status IN ('running','waiting_human') OR (status='paused' AND pause_kind='network')))",
        params![pid,sid],|r|r.get::<_,bool>(0))?;
    if !ok||!crate::workflow_dag::native(c,pid)?{return Err(program_changed());}
    Ok(NativeExactPause(transition(c,pid,Action::Pause("native_session_stop","已请求停止此会话，工作流已保存为暂停"),seq,mark)?))
}

async fn apply(host: ControlHost<'_>, id: i64, action: Action) -> Result {
    let watches = host.db.workflow_stop_watches();
    let (scope, original, watch, observed_rowid) = host.db.run(false, move |c| {
        // Subscribe before observing the root on the ordinary reader. Where
        // the original rowid proof holds, the local writer can retire this
        // ticket during the gap; never compare data_version across readers.
        let ticket = watches.as_ref().map(|w| w.attach(id));
        let scope = Scope::load(c, id)?;
        let original = ProgramState::load(c, scope.session, id)?.ok_or_else(program_missing)?;
        let watch = ticket.transpose()?;
        let observed_rowid = watch.is_some() && workflow_id_is_writer_rowid(c)?;
        Ok((scope, original, watch, observed_rowid))
    }).await?;
    if observed_rowid && watch.as_ref().is_some_and(|ticket| !ticket.current()) {
        return Err(program_changed());
    }
    let mark = match action {
        Action::Cancel(_) => V::Null,
        Action::Pause(_, _) => scope.capture().await?,
    };
    let serial = host.programs.lock().await;
    let workflow = host.programs.clone();
    let hub = host.hub.clone();
    host.db
        .run_then(
            true,
            move |c| {
                verify_control_selection(c, id, &scope, &original, watch.as_ref())?;
                transition(c, id, action, scope.seq, mark)
            },
            move |change| {
                // Keep the same serial guard through post-commit delivery,
                // even if the HTTP waiter disappears after writer dispatch.
                let _serial = serial;
                workflow.stop_session_program(change.session, id);
                for (kind, payload) in change.items {
                    hub.publish(change.session, kind, payload);
                }
                change.reply
            },
        )
        .await
}
fn verify_control_selection(
    c: &Connection, id: i64, scope: &Scope, original: &ProgramState, watch: Option<&WorkflowStopWatch>,
) -> Result<()> {
    if ProgramState::load(c, scope.session, id)?.as_ref() != Some(original) {
        return Err(program_changed());
    }
    if let Some(watch) = watch
        && workflow_id_is_writer_rowid(c)?
        && !watch.current()
    {
        return Err(program_changed());
    }
    if Scope::load(c, id)? != *scope {
        return Err(program_changed());
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
struct ProgramState {
    seq: i64,
    status: String,
    created: String,
    started: Option<String>,
    resumes: i64,
    plan: i64,
    project: Option<i64>,
    workspace: String,
    project_path: Option<String>,
}
impl ProgramState {
    fn load(c: &Connection, sid: i64, id: i64) -> Result<Option<Self>> {
        c.query_row(
            "SELECT r.last_seq,r.status,r.created_at,r.started_at,r.resume_count,r.plan_rev,
                    s.project_id,r.workspace,p.path
             FROM workflow_runs r JOIN sessions s ON s.id=r.session_id
             LEFT JOIN projects p ON p.id=s.project_id
             WHERE r.session_id=?1 AND r.id=?2 AND r.kind='program'",
            [sid, id],
            |r| Ok(Self {
                seq: r.get(0)?, status: r.get(1)?, created: r.get(2)?,
                started: r.get(3)?, resumes: r.get(4)?, plan: r.get(5)?,
                project: r.get(6)?, workspace: r.get(7)?, project_path: r.get(8)?,
            }),
        )
        .optional()
        .map_err(Fault::from)
    }
}
impl ProgramState {
    // Only the soft-archive pre-capture check admits natural event progress
    // on the same running program, while the old atomic step queue drains.
    fn same_archive_generation(&self, current: &Self) -> bool {
        current.seq >= self.seq
            && self.status == current.status
            && self.created == current.created
            && self.started == current.started
            && self.resumes == current.resumes
            && self.plan == current.plan
            && self.project == current.project
            && self.workspace == current.workspace
            && self.project_path == current.project_path
    }
}

#[derive(Clone, Copy)]
enum CapturedPause {
    SessionStop,
    SoftArchive,
}
impl CapturedPause {
    fn action(self) -> Action {
        match self {
            Self::SessionStop => Action::Pause("turn_stop", "已停止当前轮，已保留进度，可继续"),
            Self::SoftArchive => Action::Pause("archived", "会话已归档，已保留进度，恢复会话后可继续"),
        }
    }
}

fn program_changed() -> Fault {
    fail(409, "工作流状态已变化，请刷新后再试")
}
fn program_missing() -> Fault {
    fail(404, "工作流不存在")
}

/// This classification comes from the source of a refusal, never its HTTP status.
/// A SQLite constraint can itself use the public 409 envelope and stays Err.
pub(crate) enum StopItem<T> {
    Done(T),
    Local(Fault),
    SnapshotInvalid(Fault),
    ProgramUnsupported(Fault),
}
impl<T> StopItem<T> {
    fn into_result(self) -> Result<T> {
        match self {
            Self::Done(value) => Ok(value),
            Self::Local(fault) | Self::SnapshotInvalid(fault) | Self::ProgramUnsupported(fault) => Err(fault),
        }
    }

    pub(crate) fn and_then<U>(
        self, next: impl FnOnce(T) -> Result<StopItem<U>>,
    ) -> Result<StopItem<U>> {
        match self {
            Self::Done(value) => next(value),
            Self::Local(fault) => Ok(StopItem::Local(fault)),
            Self::SnapshotInvalid(fault) => Ok(StopItem::SnapshotInvalid(fault)),
            Self::ProgramUnsupported(fault) => Ok(StopItem::ProgramUnsupported(fault)),
        }
    }
}
struct SelectedProgram {
    id: i64,
    state: ProgramState,
    watch: WorkflowStopWatch,
}
impl SelectedProgram {
    fn capture(
        c: &Connection, sid: i64, id: i64, watches: &WorkflowStopWatches,
    ) -> Result<StopItem<Self>> {
        let Some(state) = ProgramState::load(c, sid, id)? else {
            return Ok(StopItem::Local(program_missing()));
        };
        Ok(StopItem::Done(Self { id, state, watch: watches.attach(id)? }))
    }

    fn check(
        &self, c: &Connection, sid: i64, version: i64, kind: CapturedPause, scope_seq: Option<i64>,
    ) -> Result<StopItem<()>> {
        if writer_data_version(c)? != version {
            return Ok(StopItem::SnapshotInvalid(program_changed()));
        }
        // Never derive Scope from a replacement belonging to another session.
        let Some(current) = ProgramState::load(c, sid, self.id)? else {
            return Ok(StopItem::Local(program_missing()));
        };
        let same_run = match kind {
            CapturedPause::SessionStop => current == self.state,
            CapturedPause::SoftArchive => self.state.same_archive_generation(&current),
        };
        if !self.watch.current() || !same_run || current.status != "running"
            || scope_seq.is_some_and(|expected| expected != current.seq)
        {
            return Ok(StopItem::Local(program_changed()));
        }
        if matches!(kind, CapturedPause::SoftArchive)
            && !c.query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=? AND status='archived')",
                [sid], |r| r.get::<_, bool>(0),
            )?
        {
            return Ok(StopItem::Local(program_changed()));
        }
        // The original Pause writer and Scope read traverse parent_run_id. A
        // damaged cross-session child/agent must not broaden the stop request.
        if !crate::workflow_dag::same_program_children(c, self.id, sid)? {
            return Ok(StopItem::Local(program_changed()));
        }
        Ok(StopItem::Done(()))
    }
}

async fn pause_selected(
    host: ControlHost<'_>, sid: i64, version: i64, selected: SelectedProgram, kind: CapturedPause,
) -> Result<StopItem<bool>> {
    let id = selected.id;
    let selected = std::sync::Arc::new(selected);
    let before = selected.clone();
    let scope = host.db.run(true, move |c| {
        // One short writer transaction verifies identity and loads Scope SQL.
        before.check(c, sid, version, kind, None)?
            .and_then(|()| Scope::load(c, id).map(StopItem::Done))
    }).await?;
    let scope = match scope {
        StopItem::Done(scope) => scope,
        StopItem::Local(fault) => return Ok(StopItem::Local(fault)),
        StopItem::SnapshotInvalid(fault) => return Ok(StopItem::SnapshotInvalid(fault)),
        StopItem::ProgramUnsupported(fault) => return Ok(StopItem::ProgramUnsupported(fault)),
    };
    if !selected.watch.current() {
        return Ok(StopItem::Local(program_changed()));
    }
    // No worktree reads or Git while holding the writer or workflow serial.
    let mark = scope.capture().await?;
    let serial = host.programs.lock().await;
    let workflow = host.programs.clone();
    let hub = host.hub.clone();
    host.db.run_then(true, move |c| {
        selected.check(c, sid, version, kind, Some(scope.seq))?.and_then(|()| {
            transition(c, id, kind.action(), scope.seq, mark).map(StopItem::Done)
        })
    }, move |change| {
        // Keep the old serial ordering until the committed stop and both
        // notifications run, even when this batch's HTTP waiter is lost.
        let _serial = serial;
        change.and_then(|change| {
            workflow.stop_session_program(sid, id);
            for (kind, payload) in change.items {
                hub.publish(change.session, kind, payload);
            }
            Ok(StopItem::Done(true))
        })
    }).await?
}

enum TurnStop {
    NoAction,
    Audited,
    Signalled,
}

async fn stop_selected_turn(
    db: &Db, jobs: &crate::ws::Jobs, sid: i64, version: i64, tid: i64, ticket: StopTicket,
) -> Result<StopItem<TurnStop>> {
    let jobs = jobs.clone();
    if !jobs.matches_exact(&ticket, sid, tid) {
        return Ok(StopItem::Done(TurnStop::NoAction));
    }
    let delivery = jobs.clone();
    db.run_then(true, move |c| {
        if !jobs.matches_exact(&ticket, sid, tid) {
            return Ok(StopItem::Done(None));
        }
        if writer_data_version(c)? != version {
            return Ok(StopItem::SnapshotInvalid(fail(409, "会话状态已变化，请刷新后再停止")));
        }
        let owned = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM turns
             WHERE id=?1 AND session_id=?2 AND status='running' AND NOT inherited)",
            [tid, sid], |r| r.get::<_, bool>(0),
        )?;
        if !owned || !jobs.matches_exact(&ticket, sid, tid) {
            return Ok(StopItem::Done(None));
        }
        // Preserve the original stop_all audit contract; not an exact fence.
        c.execute(
            "INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'turn.cancel',?)",
            params![sid, tid, json!({"source":"stop_all"})],
        )?;
        Ok(StopItem::Done(Some(ticket)))
    }, move |saved| {
        saved.and_then(|saved| {
            let Some(ticket) = saved else {
                return Ok(StopItem::Done(TurnStop::NoAction));
            };
            // This exact generation still decides whether delivery happened;
            // a committed audit is neither a delivered signal nor an exit.
            Ok(StopItem::Done(if delivery.stop_exact(ticket) { TurnStop::Signalled } else { TurnStop::Audited }))
        })
    }).await?
}

#[derive(Default)]
pub(crate) struct SessionStopTally {
    succeeded: usize,
    attempted: usize,
    unavailable: usize,
    faulted: usize,
    not_attempted: usize,
    unknown: usize,
    audit_only: usize,
    first: Option<Fault>,
    halted: bool,
    snapshot_invalid: bool,
}
impl SessionStopTally {
    pub(crate) fn halted(&self) -> bool {
        self.halted
    }
    pub(crate) fn not_attempted(&mut self, n: usize) {
        self.not_attempted += n;
    }
    fn snapshot_invalid(&self) -> bool {
        self.snapshot_invalid
    }
    fn failed(&mut self, fault: Fault, halt_group: bool, snapshot_invalid: bool) {
        self.faulted += 1;
        self.halted |= halt_group;
        self.snapshot_invalid |= snapshot_invalid;
        if self.first.is_none() {
            self.first = Some(fault);
        }
    }
    pub(crate) fn record(&mut self, outcome: Result<StopItem<bool>>) {
        self.attempted += 1;
        match outcome {
            Ok(StopItem::Done(true)) => self.succeeded += 1,
            Ok(StopItem::Done(false)) => self.unavailable += 1,
            Ok(StopItem::Local(fault)) => self.failed(fault, false, false),
            Ok(StopItem::ProgramUnsupported(fault)) => self.failed(fault, true, false),
            Ok(StopItem::SnapshotInvalid(fault)) => self.failed(fault, true, true),
            Err(fault) => self.failed(fault, true, false),
        }
    }
    fn record_turn(&mut self, outcome: Result<StopItem<TurnStop>>) {
        let confirmed = outcome.and_then(|item| item.and_then(|value| {
            let confirmed = match value {
                TurnStop::Signalled => true,
                TurnStop::NoAction => false,
                TurnStop::Audited => {
                    self.audit_only += 1;
                    false
                }
            };
            Ok(StopItem::Done(confirmed))
        }));
        self.record(confirmed);
    }
    fn neutral(&self) -> [usize; 7] {
        [
            self.attempted, self.succeeded, self.unavailable,
            self.faulted, self.not_attempted, self.unknown, self.audit_only,
        ]
    }
}

fn running_program_ids(c: &Connection, sid: i64) -> Result<Vec<i64>> {
    let mut stmt = c.prepare_cached(
        "SELECT id FROM workflow_runs
         WHERE session_id=? AND status='running' AND kind='program' ORDER BY id",
    )?;
    Ok(stmt.query_map([sid], |r| r.get::<_, i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?)
}

async fn stop(host: SessionStopHost<'_>, sid: i64) -> Result {
    let mut turns = host.jobs.session_stop_tickets(sid);
    turns.sort_unstable_by_key(|(tid, _)| *tid);
    let steps = crate::step_retry::session_stop_selection(host.steps, sid).await;
    let watches = host.control.db.workflow_stop_watches();
    // The original initial writer gate (403 for read-only) is still required.
    // A local source error is ordered by target, not raised at enumeration.
    let (version, programs) = host.control.db.run(true, move |c| {
        let watches = watches.ok_or_else(|| fail(500, "停止工作流时无法核对运行记录"))?;
        let version = writer_data_version(c)?;
        let ids = running_program_ids(c, sid)?;
        let rowid_ok = if ids.is_empty() { Ok(true) } else { workflow_id_is_writer_rowid(c) };
        let programs = ids.into_iter().map(|id| {
            if !*rowid_ok.as_ref().map_err(|f| Fault(f.0, f.1.clone()))? {
                return Ok(StopItem::ProgramUnsupported(program_changed()));
            }
            SelectedProgram::capture(c, sid, id, &watches)
        }).collect::<Vec<Result<StopItem<SelectedProgram>>>>();
        Ok((version, programs))
    }).await?;

    let mut turn_tally = SessionStopTally::default();
    for (tid, ticket) in turns {
        if turn_tally.halted() {
            turn_tally.not_attempted(1);
            continue;
        }
        turn_tally.record_turn(stop_selected_turn(host.control.db, host.jobs, sid, version, tid, ticket).await);
    }
    let mut program_tally = SessionStopTally::default();
    for selected in programs {
        if turn_tally.halted() || program_tally.halted() {
            program_tally.not_attempted(1);
            continue;
        }
        let outcome = match selected {
            Ok(StopItem::Done(target)) => pause_selected(host.control, sid, version, target, CapturedPause::SessionStop).await,
            Ok(StopItem::Local(fault)) => Ok(StopItem::Local(fault)),
            Ok(StopItem::SnapshotInvalid(fault)) => Ok(StopItem::SnapshotInvalid(fault)),
            Ok(StopItem::ProgramUnsupported(fault)) => Ok(StopItem::ProgramUnsupported(fault)),
            Err(fault) => Err(fault),
        };
        program_tally.record(outcome);
    }
    let step_count = steps.len();
    // An unsupported workflow table or another program-specific error does
    // not prevent one attempt at the original step group. A demonstrably
    // invalid shared snapshot (or earlier main system halt) does.
    let mut step_tally = if turn_tally.halted() || program_tally.snapshot_invalid() {
        SessionStopTally { not_attempted: step_count, ..Default::default() }
    } else {
        match crate::step_retry::stop_session_selected(host.steps, host.control.db, host.control.hub, steps, version).await {
            Ok(tally) => tally,
            Err(fault) => SessionStopTally {
                first: Some(fault), halted: true, unknown: step_count, ..Default::default()
            },
        }
    };
    if let Some(fault) = turn_tally.first.take()
        .or_else(|| program_tally.first.take())
        .or_else(|| step_tally.first.take())
    {
        eprintln!(
            "会话停止未全部确认，分组[尝试,确认,未确认,失败,未尝试,未知,只提交主轮审计]：轮次{:?} 工作流{:?} 步骤{:?}",
            turn_tally.neutral(), program_tally.neutral(), step_tally.neutral(),
        );
        return Err(fault);
    }
    Ok(json!({
        "ok":true,"turns":turn_tally.succeeded,"workflows_paused":program_tally.succeeded,
        "agent_managers":usize::from(step_tally.succeeded>0),"wakeup_cancelled":0
    }))
}

struct ArchivePrograms {
    writer_version: i64,
    selected: Vec<Result<StopItem<SelectedProgram>>>,
}

fn capture_archive_programs(
    c: &Connection, sid: i64, ids: Vec<i64>, watches: Option<WorkflowStopWatches>,
) -> Result<Option<ArchivePrograms>> {
    if ids.is_empty() {
        return Ok(None);
    }
    let watches = watches.ok_or_else(|| fail(500, "停止工作流时无法核对运行记录"))?;
    let writer_version = writer_data_version(c)?;
    if !workflow_id_is_writer_rowid(c)? {
        return Err(program_changed());
    }
    let mut selected = Vec::with_capacity(ids.len());
    for id in ids {
        let item = SelectedProgram::capture(c, sid, id, &watches);
        let complete = matches!(&item, Ok(StopItem::Done(_)));
        selected.push(item);
        if !complete {
            // Only earlier selections are ever attempted on this route.
            break;
        }
    }
    Ok(Some(ArchivePrograms { writer_version, selected }))
}

fn mark_archived(
    c: &Connection, sid: i64, watches: Option<WorkflowStopWatches>,
) -> Result<Result<Option<ArchivePrograms>>> {
    if c.execute("UPDATE sessions SET status='archived',updated_at=CURRENT_TIMESTAMP WHERE id=?",[sid])?==0 {
        return Err(fail(404,"会话不存在"));
    }
    // Original archive UPDATE and ID enumeration still share this transaction:
    // their original errors abort it. New ownership metadata is read-only.
    let ids = running_program_ids(c, sid)?;
    let captured = capture_archive_programs(c, sid, ids, watches);
    let state = c.transaction_state(Some(rusqlite::MAIN_DB));
    if c.is_autocommit() || !matches!(&state, Ok(rusqlite::TransactionState::Write)) {
        let read_fault = match &captured {
            Err(fault) => Some(fault),
            Ok(Some(batch)) => batch.selected.iter().find_map(|item| item.as_ref().err()),
            Ok(None) => None,
        };
        if let Some(fault) = read_fault {
            return Err(Fault(fault.0, fault.1.clone()));
        }
        state?;
        return Err(fail(500, "会话归档状态无法确认"));
    }
    // Do not roll back or preempt the old step phase merely because the new
    // metadata cannot prove a program. Surface that fault at the old point.
    Ok(captured)
}

pub async fn archive(app: &App, sid: i64) -> Result {
    let watches = app.db.workflow_stop_watches();
    let captured = app.db.run(true, move |c| mark_archived(c, sid, watches)).await?;
    crate::step_retry::stop(app, sid).await?;
    if let Some(batch) = captured? {
        let programs = crate::workflow_pool::StopPort::new(&app.workflow);
        for item in batch.selected {
            let target = item?.into_result()?;
            pause_selected(ControlHost { db: &app.db, programs: &programs, hub: &app.hub }, sid, batch.writer_version, target, CapturedPause::SoftArchive)
                .await?.into_result()?;
        }
    }
    Ok(json!({"ok":true}))
}
type ControlAction<'a> = Pin<Box<dyn Future<Output = Result> + Send + 'a>>;
pub(crate) type ControlHandler = for<'a> fn(ControlHost<'a>, Input) -> ControlAction<'a>;
pub(crate) type StopHandler = for<'a> fn(SessionStopHost<'a>, Input) -> ControlAction<'a>;

pub(crate) fn pause_http(host: ControlHost<'_>, mut input: Input) -> ControlAction<'_> {
    Box::pin(async move {
        let command = UserPause::parse(input.ids.remove("program_id"))?;
        // This direct await keeps the request's cancellation boundary. Unlike
        // workflow entry commands, this action is not detached.
        apply(host, command.program_id(), Action::Pause("user", "用户已暂停")).await
    })
}

pub(crate) fn stop_http(host: SessionStopHost<'_>, i: Input) -> ControlAction<'_> {
    Box::pin(async move { stop(host, i.id("session_id")?).await })
}

fn cancel_request(i: &Input) -> Result<(i64, Action)> {
    let id = i.id("program_id")?;
    let action = {
        let reason = if i.body.get("reason").is_some() {
            i.required("reason")?
        } else {
            "user"
        };
        match reason {
            "user" => Action::Cancel("user"),
            "adjusted" => Action::Cancel("adjusted"),
            _ => {
                return Err(validation(
                    "body",
                    "reason",
                    json!(reason),
                    "string_pattern_mismatch",
                    "String should match pattern '^(user|adjusted)$'".to_owned(),
                    Some(json!({"pattern":"^(user|adjusted)$"})),
                ));
            }
        }
    };
    Ok((id, action))
}

pub(crate) fn cancel_http(host: ControlHost<'_>, i: Input) -> ControlAction<'_> {
    Box::pin(async move {
        let (id, action) = cancel_request(&i)?;
        apply(host, id, action).await
    })
}

// plan-fix24-11：模型工具 cancel_workflow 复用显式取消状态机，真正收敛子流程节点并通知运行池停止。
pub(crate) async fn cancel_program(app: &App, sid: i64, pid: i64) -> Result {
    let owned: bool = app.db.run(false, move |c| {
        Ok(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM workflow_runs WHERE id=?1 AND session_id=?2 AND kind='program' AND parent_run_id IS NULL)",
            params![pid, sid], |r| r.get(0),
        )?)
    }).await?;
    if !owned {
        return Err(fail(404, "未找到属于当前会话的工作流"));
    }
    let programs = crate::workflow_pool::StopPort::new(&app.workflow);
    apply(ControlHost { db: &app.db, programs: &programs, hub: &app.hub }, pid, Action::Cancel("user")).await
}

include!("workflow_ctrl_tests.rs");
