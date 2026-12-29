//! 人工确认和只读工作流入口。所有命令都通过显式状态机，未支持的流程保持原状。
use crate::{
    App,
    input::Input,
    session_life::{EntityKey, Phase, SessionBook, SessionLife},
    store::*,
    workflow_dag::*,
    workflow_gate::{self, Decision, TerminalIfMatch, snapshot_conflict},
    workflow_note, workflow_resume, workflow_retry, workflow_start,
    workflows,
};
use std::{future::Future, pin::Pin, sync::Arc};
#[path="workflow_rework_native.rs"]
mod native_rework;
#[cfg(windows)]
pub(crate) use native_rework::start_native_workbench;
fn apply_retry(
    c: &Connection,
    snapshot: &V,
    request: &workflow_retry::Request,
    events: &mut Events,
) -> Result<()> {
    // Keep the original transaction-clock failure point before mode validation.
    let _now = now(c)?;
    let retry = request.mode()?.failed_program(text(&snapshot["run"]["status"]) == "failed")?;
    let (flow_key, node_key) = request.target_keys();
    let (f, n) = pair(snapshot, flow_key, node_key)?;
    let intent = retry.failed_node(n["status"] == "failed")?;
    c.execute("UPDATE workflow_nodes SET status='pending',reason=NULL,finished_at=NULL,error_json=NULL,conflict_json=NULL,pending_json=? WHERE id=?",
        params![json!({"mode":intent.mode(),"feedback":""}),id(n)])?;
    c.execute("UPDATE workflow_nodes SET status='pending',finished_at=NULL WHERE status='interrupted' AND run_id IN (SELECT id FROM workflow_runs WHERE parent_run_id=?)",[events.pid])?;
    let label = intent.label();
    events.log(
        c,
        format!(
            "节点『{}/{}』{label}，其它已完成的步骤保持不变",
            text(&f["run"]["package_key"]),
            text(&n["key"])
        ),
        false,
    )?;
    events.node(c, f, n, "pending")?;
    Ok(())
}

fn apply_note(
    c: &Connection,
    snapshot: &V,
    request: &workflow_note::Request,
    events: &mut Events,
) -> Result<()> {
    // Preserve the transaction clock read, before validation and target selection.
    let _now = now(c)?;
    let content = request.content()?;
    let (flow_key, node_key) = request.target_keys();
    let (f, n) = pair(snapshot, flow_key, node_key)?;
    let running = content.running(workflow_note::View {
        program_running: text(&snapshot["run"]["status"]) == "running",
        node_running: n["status"] == "running",
        has_assigned_agent: n["agent_id"].is_i64(),
    })?;
    let attempt = crate::workflow_model::note_attempt(c, events.sid, id(n))?;
    let seq = c.query_row(
        "SELECT coalesce(max(seq),0)+1 FROM workflow_messages WHERE attempt_id=?",
        [attempt],
        |r| r.get::<_, i64>(0),
    )?;
    let intent = running.append(seq)?;
    c.execute(
        "INSERT INTO workflow_messages(attempt_id,seq,kind,payload_json) VALUES(?,?,'note',?)",
        params![attempt, seq, json!({"content":intent.content()})],
    )?;
    events.log(
        c,
        format!(
            "已向『{}/{}』补充说明，下一步生效",
            text(&f["run"]["package_key"]),
            text(&n["key"])
        ),
        false,
    )?;
    Ok(())
}

fn apply_start(
    c: &Connection,
    snapshot: &V,
    request: &workflow_start::Request,
    events: &mut Events,
) -> Result<()> {
    // The original start branch read the transaction clock before the two
    // legacy field checks. Only this transaction supplies the draft view.
    let now = now(c)?;
    let intent = request.intent(workflow_start::View {
        draft: text(&snapshot["run"]["status"]) == "draft",
    })?;
    let pid = events.pid;
    c.execute(
        "UPDATE workflow_runs SET started_at=? WHERE id=?",
        params![now, pid],
    )?;
    c.execute(
        "INSERT INTO audit_logs(session_id,action,detail) VALUES(?,'native.workflow.start',?)",
        params![events.sid, json!({"run_id":pid,"started_at":now})],
    )?;
    events.log(c, intent.log(), false)?;
    Ok(())
}

fn actual_gate(n:&V)->bool {
    n["conflict"]["kind"]=="gate"
        && (n["kind"]=="gate"
            || (matches!(text(&n["kind"]), "review" | "verify")
                && n["rework_to"].as_str().is_some_and(|s| !s.is_empty())))
}
#[cfg(test)]
#[test]
fn review_with_a_stale_gate_conflict_is_not_an_interactive_gate() {
    assert!(!actual_gate(&json!({"kind":"review","status":"waiting_human","conflict":{"kind":"gate"}})));
    assert!(actual_gate(&json!({"kind":"review","rework_to":"impl","status":"waiting_human","conflict":{"kind":"gate"}})));
    assert!(actual_gate(&json!({"kind":"gate","status":"waiting_human","conflict":{"kind":"gate"}})));
}

// 保留原有闸门写入语义；隔离返工仍必须在另一个已授权的事务入口使用。
fn apply_rework(
    c: &Connection, f: &V, n: &V, target_node: &V, target_key: &str,
    feedback: &str, events: &mut Events,
) -> Result<()> {
    let reason = if feedback.is_empty() {
        "人工要求返工".to_owned()
    } else {
        format!("人工要求返工：{feedback}")
    };
    c.execute(
        "UPDATE workflow_nodes SET status='pending',conflict_json=NULL,pending_json=?,reason=?,finished_at=NULL WHERE id=?",
        params![json!({"mode":"rework","feedback":feedback}), &reason, id(target_node)],
    )?;
    c.execute(
        "UPDATE workflow_nodes SET status='pending',conflict_json=NULL,pending_json=NULL,reason=?,finished_at=NULL WHERE id=?",
        params![&reason, id(n)],
    )?;
    events.node(c, f, target_node, "pending")?;
    events.node(c, f, n, "pending")?;
    events.log(c, format!("闸门『{}』打回返工 → {target_key}", text(&n["key"])), true)?;
    Ok(())
}

fn apply_gate(
    c: &Connection,
    s: &V,
    request: &workflow_gate::Request,
    events: &mut Events,
    before_approve: impl FnOnce() -> Result<()>,
) -> Result<Decision> {
    let now = now(c)?;
    let choice = request.choice()?;
    let feedback = request.feedback()?;
    let (flow_key, node_key) = request.target_keys();
    let (f, n) = pair(s, flow_key, node_key)?;
    let rework_target = n["rework_to"].as_str().filter(|s| !s.is_empty());
    let decision = choice.decide(workflow_gate::View {
        node_waiting_human: n["status"] == "waiting_human",
        conflict_is_gate: actual_gate(n),
        run_allows_decision: matches!(text(&s["run"]["status"]), "waiting_human" | "running"),
        can_rework: rework_target.is_some(),
    })?;
    if decision == Decision::Rework {
        let target_key = rework_target.ok_or_else(|| fail(409, "这一步未配置返工目标"))?;
        let target_node = list(&f["nodes"])
            .iter()
            .find(|x| x["key"] == target_key)
            .ok_or_else(|| fail(409, "返工目标节点不存在"))?;
        apply_rework(c,f,n,target_node,target_key,&feedback,events)?;
        events.advance(c)?;
        return Ok(decision);
    }
    let ok = decision == Decision::Approve;
    if ok {
        before_approve()?;
    }
    let state = if ok { "done" } else { "failed" };
    c.execute("UPDATE workflow_nodes SET status=?,finished_at=?,reason=?,conflict_json=NULL,error_json=?,output_json=? WHERE id=?",
       params![state,now,(!ok).then_some("你中止了这一步"),(!ok).then(||json!({"message":"用户中止"})),ok.then(||json!({"decision":"approve"})),id(n)])?;
    events.node(c, f, n, state)?;
    events.log(
        c,
        format!(
            "闸门『{}』{}",
            text(&n["key"]),
            if ok { "已确认继续" } else { "已中止" }
        ),
        !ok,
    )?;
    Ok(decision)
}

#[derive(Clone, Copy)]
struct TerminalGateScope {
    pid: i64,
    sid: i64,
    root_seq: i64,
}

fn terminal_gate_scope(s: &V, pid: i64, sid: i64) -> Result<TerminalGateScope> {
    let root_seq = s["run"]["last_seq"].as_i64().ok_or_else(stale)?;
    if s["run"]["status"] != "failed" || pid <= 0 || sid <= 0 {
        return Err(unsupported());
    }
    Ok(TerminalGateScope { pid, sid, root_seq })
}

fn terminal_gate_life(book: &SessionBook, sid: i64) -> Option<Arc<SessionLife>> {
    book.get(EntityKey::Session(sid)).filter(|life| life.phase() == Phase::Live)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TerminalGateLane {
    OtherFlowFailed,
    SameFlowFailed,
}

impl TerminalGateLane {
    fn flow_status(self) -> &'static str {
        match self {
            Self::OtherFlowFailed => "waiting_human",
            Self::SameFlowFailed => "failed",
        }
    }
}

fn terminal_gate_target(
    s: &V, flow_key: &str, flow: &V, node: &V,
) -> Result<(i64, i64, TerminalGateLane)> {
    let fid = id(&flow["run"]);
    let nid = id(node);
    let flows = list(&s["flows"]);
    if fid <= 0 || nid <= 0
        || flows.iter().filter(|f| f["run"]["package_key"] == flow_key).count() != 1
    {
        return Err(unsupported());
    }
    let lane = match text(&flow["run"]["status"]) {
        "waiting_human" if flows.iter().any(|f| id(&f["run"]) != fid && f["run"]["status"] == "failed"
            && list(&f["nodes"]).iter().any(|n| n["kind"] == "gate" && n["status"] == "failed")) =>
            TerminalGateLane::OtherFlowFailed,
        "failed" if !flow_key.is_empty() && !text(&node["key"]).is_empty()
            && list(&flow["nodes"]).iter().filter(|n| n["key"] == node["key"]).count() == 1 =>
            TerminalGateLane::SameFlowFailed,
        _ => return Err(unsupported()),
    };
    Ok((fid, nid, lane))
}

// Shared read-only program proof. No transport, pool, worker or model is
// reachable here, even when a malformed or unsupported program is inspected.
fn terminal_gate_owner(c: &Connection, s: &V, scope: TerminalGateScope) -> Result<()> {
    if verify(s, false)? {
        return Err(unsupported());
    }
    let TerminalGateScope { pid, sid, .. } = scope;
    local_preflight(c, s, pid, sid, false)?;
    let owner = c.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM sessions s JOIN projects p ON p.id=s.project_id
             WHERE s.id=?1 AND s.status='active' AND p.archived IS 0
         ) AND NOT EXISTS(
             SELECT 1 FROM workflow_nodes n JOIN workflow_runs f ON f.id=n.run_id
             WHERE f.parent_run_id=?2 AND (n.agent_id IS NOT NULL OR n.attempt_no IS NOT 0
                 OR n.rework_round IS NOT 0 OR n.status IN ('running','queued','recovering')
                 OR EXISTS(SELECT 1 FROM agents a WHERE a.workflow_node_id=n.id)
                 OR EXISTS(SELECT 1 FROM workflow_attempts a WHERE a.node_id=n.id))
         )",
        params![sid,pid],
        |r| r.get::<_, bool>(0),
    )?;
    if !owner {
        return Err(unsupported());
    }
    Ok(())
}

include!("workflow_entry_gate.rs");

fn apply_resume(
    c: &Connection,
    snapshot: &V,
    request: &workflow_resume::Request,
    events: &mut Events,
) -> Result<()> {
    let pid = events.pid;
    // The old branch read the transaction clock before validating either field.
    let _now = now(c)?;
    let checkpoint = request.checkpoint(text(&snapshot["run"]["status"]) == "paused")?;
    c.execute("UPDATE workflow_runs SET resume_count=resume_count+1,pause_kind=NULL,pause_reason=NULL,paused_at=NULL,fingerprint_json=NULL WHERE id=?",[pid])?;
    c.execute("UPDATE workflow_nodes SET status='pending',finished_at=NULL,reason=NULL,error_json=NULL,pending_json=? WHERE status IN ('interrupted','recovering') AND run_id IN (SELECT id FROM workflow_runs WHERE parent_run_id=?)",params![json!({"mode":"checkpoint","feedback":checkpoint.feedback}),pid])?;
    events.log(c, checkpoint.log, false)?;
    Ok(())
}

enum Entry {
    Retry {
        request: workflow_retry::Request,
        skip_model_preflight: bool,
    },
    Note {
        request: workflow_note::Request,
        skip_model_preflight: bool,
    },
    Start {
        request: workflow_start::Request,
        skip_model_preflight: bool,
    },
    Gate(workflow_gate::Request),
    Resume {
        request: workflow_resume::Request,
        automatic: Option<crate::workflow_model::recovery::Checkpoint>,
        skip_model_preflight: bool,
    },
}
fn local_preflight(c: &Connection, s: &V, pid: i64, sid: i64, start: bool) -> Result<bool> {
    // 无工具的本机文本 DAG，绝不能认领其他运行时的任务或模型。
    if !native(c, pid)? || !enabled() {
        return Err(unsupported());
    }
    let active = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=? AND status!='archived')",
        [sid],
        |r| r.get::<_, bool>(0),
    )?;
    if !active {
        return Err(fail(409, "请先恢复归档会话"));
    }
    let needs_model = verify(s, start)?;
    if !same_program_children(c, pid, sid)? {
        return Err(stale());
    }
    Ok(needs_model)
}

fn preflight(
    c: &Connection, s: &V, pid: i64, sid: i64,
    wire: &crate::wire::Transport, skip_model_preflight: bool, start: bool,
) -> Result<()> {
    let needs_model = local_preflight(c, s, pid, sid, start)?;
    let budget = crate::global::limits().budget;
    if !skip_model_preflight && needs_model {
        if budget > 0 && s["run"]["token_used"].as_i64().unwrap_or_default() >= budget {
            return Err(fail(409, "工作流 token 预算仍已用完"));
        }
        crate::workflow_model::model(c, sid, wire)?;
    }
    Ok(())
}

// Only the terminal pure-gate branch publishes before returning its writer
// permit. Ordinary workflow commands still deliver after leaving the writer.
struct TerminalGateReceipt {
    book: SessionBook,
    life: Arc<SessionLife>,
    events: Events,
}

impl TerminalGateReceipt {
    fn deliver(self, app: &App) {
        let key = EntityKey::Session(self.events.sid);
        // The true commit hook is still on the unique writer. Retiring or
        // rebinding this session requires that same permit; never hold a Life
        // gate while Events::deliver enters the Book and Hub.
        if !self.events.stop && self.events.jobs.is_empty()
            && self.life.phase() == Phase::Live
            && self.book.get(key).is_some_and(|current| Arc::ptr_eq(&self.life, &current))
        {
            self.events.deliver(app);
        }
    }
}

// Lost rows and invalidated predicates are stale observations, not newly
// actionable commands. Retain unexpected SQL/transport-class failures.
fn conditional_state<T>(result: Result<T>) -> Result<T> {
    result.map_err(|err| if matches!(err.0.as_u16(), 404 | 409) { snapshot_conflict() } else { err })
}

async fn act(app: &App, entry: Entry) -> Result {
    let _lock = app.workflow.serial.lock().await;
    let pid = match &entry {
        Entry::Retry { request, .. } => request.program_id()?,
        Entry::Note { request, .. } => request.program_id()?,
        Entry::Start { request, .. } => request.program_id()?,
        Entry::Gate(request) => request.program_id()?,
        Entry::Resume { request, .. } => request.program_id()?,
    };
    let starts_work = matches!(&entry, Entry::Start { .. } | Entry::Resume { .. } | Entry::Retry { .. });
    let wire = app.engine.wire.clone();
    let supervisor = app.supervisor.clone();
    let receipt_app = app.clone();
    let isolated_profile = app.isolated;
    let (events, answer) = app.db.run_owned_write_then(
        move |c, book, _| {
            // These commands retain the original detached HTTP boundary.
            // Observe the sticky stop at the actual writer, not before
            // waiting for the serial guard / connection / blocking worker.
            if starts_work && supervisor.is_closing() {
                return Err(fail(503, "工作台正在关闭"));
            }
            let expected_gate = if let Entry::Gate(request) = &entry {
                let expected = request.terminal_if_match()?;
                if let Some(guard) = expected
                    && (!request.choice()?.is_abort() || guard.program_id() != pid)
                {
                    return Err(snapshot_conflict());
                }
                expected
            } else { None };
            let snapshot = workflows::snapshot(c, pid);
            let s = if expected_gate.is_some() { conditional_state(snapshot)? } else { snapshot? };
            let mut events = Events::new(&s);
            let (note, gate) = match &entry {
                Entry::Retry { request, .. } => {
                    apply_retry(c, &s, request, &mut events)?;
                    (false, None)
                }
                Entry::Note { request, .. } => {
                    apply_note(c, &s, request, &mut events)?;
                    (true, None)
                }
                Entry::Start { request, .. } => {
                    apply_start(c, &s, request, &mut events)?;
                    (false, None)
                }
                Entry::Gate(request) => {
                    if let Some(expected) = expected_gate {
                        if s["run"]["status"] != "failed" { return Err(snapshot_conflict()); }
                        let life = terminal_gate_life(book, events.sid).ok_or_else(snapshot_conflict)?;
                        let answer = conditional_state(abort_failed_text_gate(c, &s, request, &mut events, Some(expected)))?;
                        let receipt = TerminalGateReceipt { book: book.clone(), life, events };
                        return Ok((None, Some(receipt), answer));
                    }
                    if s["run"]["status"] == "failed" {
                        // Match the existing gate clock/parse precedence.
                        let _now = now(c)?;
                        if request.choice()?.is_abort()
                            && let Some(life) = terminal_gate_life(book, events.sid)
                        {
                            let answer = abort_failed_text_gate(c, &s, request, &mut events, None)?;
                            let receipt = TerminalGateReceipt { book: book.clone(), life, events };
                            return Ok((None, Some(receipt), answer));
                        }
                    }
                    // 可信会话租约与返工私有通道未接入。隔离档不得用普通桌面认证代替逐次确认。
                    // 不改正常档案、显式继续、常规中止及失败态专用精确中止。
                    if isolated_profile && matches!(request.choice()?, workflow_gate::Choice::Rework) {
                        return Err(fail(403, "受限档案暂未提供可验证的返工确认"));
                    }
                    let sid = events.sid;
                    let decision = apply_gate(c, &s, request, &mut events, || {
                        // The typed decision, target and waiting state have
                        // been checked. Close wins before the first gate
                        // effect, not before rejecting wrong/stale requests.
                        if supervisor.is_closing() {
                            // Retain the old read-only workflow, budget and
                            // model errors even when this valid gate is closed.
                            preflight(c, &s, pid, sid, &wire, false, false)?;
                            return Err(fail(503, "工作台正在关闭"));
                        }
                        Ok(())
                    })?;
                    (false, Some(decision))
                }
                Entry::Resume { request, automatic, .. } => {
                    if let Some(checkpoint)=automatic {
                        checkpoint.verify(c,&s,&wire)?;
                        events.log(c,"网络中断后自动尝试一次断点续跑",false)?;
                    }
                    apply_resume(c, &s, request, &mut events)?;
                    (false, None)
                }
            };
            let skip_model_preflight = match &entry {
                Entry::Retry { skip_model_preflight, .. } => *skip_model_preflight,
                Entry::Note { skip_model_preflight, .. } => *skip_model_preflight,
                Entry::Start { skip_model_preflight, .. } => *skip_model_preflight,
                Entry::Gate(_) => gate == Some(Decision::Abort),
                Entry::Resume { skip_model_preflight, .. } => *skip_model_preflight,
            };
            preflight(c, &s, pid, events.sid, &wire, skip_model_preflight, matches!(&entry, Entry::Start { .. }))?;
            let result = if note {
                events.flush(c)?;
                json!({"ok":true})
            } else if matches!(&entry, Entry::Resume { .. } | Entry::Retry { .. }) {
                events.advance_resume(c)?
            } else {
                events.advance(c)?
            };
            Ok((Some(events), None, result))
        },
        move |(_, terminal_gate, _)| {
            if let Some(receipt) = terminal_gate.take() {
                receipt.deliver(&receipt_app);
            }
        },
        |(events, _, answer)| (events, answer),
    ).await?;
    if let Some(events) = events {
        events.deliver(app);
    }
    Ok(answer)
}
pub(crate) async fn resume_network(app:&App,pid:i64,checkpoint:crate::workflow_model::recovery::Checkpoint)->Result {
    let request=workflow_resume::Request::capture(Some(pid.to_string()),V::Null,V::Bool(false));
    act(app,Entry::Resume{request,automatic:Some(checkpoint),skip_model_preflight:false}).await
}

// plan-fix24-11：模型工具 start_workflow / resume_workflow / decide_workflow 复用与 HTTP 相同的事务状态机与真实派发，
// 避免只改 workflow_runs 状态却不推进 DAG / 不拉起工作流子代理。
pub(crate) async fn start_program(app: &App, sid: i64, pid: i64) -> Result {
    let owned: bool = app.db.run(false, move |c| {
        Ok(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM workflow_runs WHERE id=?1 AND session_id=?2 AND kind='program' AND parent_run_id IS NULL)",
            params![pid, sid], |r| r.get(0),
        )?)
    }).await?;
    if !owned {
        return Err(fail(404, "未找到属于当前会话的工作流"));
    }
    let request = workflow_start::Request::capture(Some(pid.to_string()), V::Null, V::Null);
    act(app, Entry::Start { request, skip_model_preflight: false }).await
}

pub(crate) async fn resume_program(
    app: &App,
    sid: i64,
    pid: i64,
    note: Option<String>,
    accept_drift: bool,
) -> Result {
    let check: Option<Option<String>> = app.db.run(false, move |c| {
        Ok(c.query_row(
            "SELECT pause_kind FROM workflow_runs WHERE id=?1 AND session_id=?2 AND kind='program' AND parent_run_id IS NULL",
            params![pid, sid], |r| r.get(0),
        ).optional()?)
    }).await?;
    let Some(pause_kind) = check else {
        return Err(fail(404, "未找到属于当前会话的工作流"));
    };
    if pause_kind.as_deref() == Some("migration") {
        return Err(fail(409, "该工作流因资料迁移暂停，须先由用户在工作流面板明确确认后继续"));
    }
    let request = workflow_resume::Request::capture(
        Some(pid.to_string()),
        note.map(V::String).unwrap_or(V::Null),
        V::Bool(accept_drift),
    );
    act(app, Entry::Resume { request, automatic: None, skip_model_preflight: false }).await
}

pub(crate) async fn decide_program_gate(
    app: &App,
    sid: i64,
    pid: i64,
    flow_key: String,
    node_key: String,
    decision: String,
    feedback: Option<String>,
) -> Result {
    let owned: bool = app.db.run(false, move |c| {
        Ok(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM workflow_runs WHERE id=?1 AND session_id=?2 AND kind='program' AND parent_run_id IS NULL)",
            params![pid, sid], |r| r.get(0),
        )?)
    }).await?;
    if !owned {
        return Err(fail(404, "未找到属于当前会话的工作流"));
    }
    let mut ids = std::collections::HashMap::new();
    ids.insert("program_id".into(), pid.to_string());
    ids.insert("flow_key".into(), flow_key);
    ids.insert("node_key".into(), node_key);
    let input = Input {
        route: workflow_gate::ROUTE,
        method: "POST".into(),
        ids,
        query: Default::default(),
        body: json!({
            "decision": decision,
            "feedback": feedback.unwrap_or_default(),
        }),
    };
    workflow_gate::handle(gate_host(app), input).await
}

pub fn enabled() -> bool {
    std::env::var("CHATCODER_LOCAL_WORKFLOWS").as_deref() == Ok("1")
}

type RetryAction = Pin<Box<dyn Future<Output = Result> + Send + 'static>>;
pub(crate) type RetryHandler = fn(&App, Input) -> RetryAction;

pub(crate) fn retry_http(app: &App, mut input: Input) -> RetryAction {
    let app = app.clone();
    Box::pin(async move {
        // The old raw-body bit is host-only and affects only common preflight.
        let skip_model_preflight = input.body["decision"] == "abort";
        // Preserve the full missing-field error input and explicit null separately.
        let validation_body = match input.body.as_object_mut().and_then(|fields| fields.remove("mode")) {
            Some(mode) => json!({"mode":mode}),
            None => input.body,
        };
        let request = workflow_retry::Request::capture(
            input.ids.remove("program_id"),
            input.ids.remove("flow_key"),
            input.ids.remove("node_key"),
            validation_body,
        );
        tokio::spawn(async move {
            act(&app, Entry::Retry { request, skip_model_preflight }).await
        })
        .await
        .map_err(|_| fail(500, "工作流操作意外中断"))?
    })
}

type NoteAction = Pin<Box<dyn Future<Output = Result> + Send + 'static>>;
pub(crate) type NoteHandler = fn(&App, Input) -> NoteAction;

pub(crate) fn note_http(app: &App, mut input: Input) -> NoteAction {
    let app = app.clone();
    Box::pin(async move {
        // The old raw-body bit can affect only the host's common preflight.
        let skip_model_preflight = input.body["decision"] == "abort";
        // With a supplied field, its value alone determines the validation.
        // When absent, Input::required historically echoed the original body in
        // the error (including non-objects). Preserve missing vs explicit null.
        let validation_body = match input.body.as_object_mut().and_then(|fields| fields.remove("content")) {
            Some(content) => json!({"content":content}),
            None => input.body,
        };
        let request = workflow_note::Request::capture(
            input.ids.remove("program_id"),
            input.ids.remove("flow_key"),
            input.ids.remove("node_key"),
            validation_body,
        );
        tokio::spawn(async move {
            act(&app, Entry::Note { request, skip_model_preflight }).await
        })
        .await
        .map_err(|_| fail(500, "工作流操作意外中断"))?
    })
}

type StartAction = Pin<Box<dyn Future<Output = Result> + Send + 'static>>;
pub(crate) type StartHandler = fn(&App, Input) -> StartAction;

pub(crate) fn start_http(app: &App, mut input: Input) -> StartAction {
    let app = app.clone();
    Box::pin(async move {
        // The former raw-body compatibility bit remains in the host adapter.
        // It only skips the common request preflight, not advance/worker checks.
        let skip_model_preflight = input.body["decision"] == "abort";
        let (accept_local_changes, shared_workspace) = match input.body.as_object_mut() {
            Some(fields) => (
                fields.remove("accept_local_changes").unwrap_or(V::Null),
                fields.remove("shared_workspace").unwrap_or(V::Null),
            ),
            None => (V::Null, V::Null),
        };
        let request = workflow_start::Request::capture(
            input.ids.remove("program_id"),
            accept_local_changes,
            shared_workspace,
        );
        // Parsing the program ID stays in act after detaching and taking the serial lock.
        // Dropping the HTTP waiter must not sever commit -> deliver.
        tokio::spawn(async move {
            act(&app, Entry::Start { request, skip_model_preflight }).await
        })
        .await
        .map_err(|_| fail(500, "工作流操作意外中断"))?
    })
}

struct GateHost(App);
impl workflow_gate::Host for GateHost {
    fn decide_gate(&self, request: workflow_gate::Request) -> workflow_gate::Action<'_> {
        Box::pin(act(&self.0, Entry::Gate(request)))
    }
}

pub(crate) fn gate_host(app: &App) -> Box<dyn workflow_gate::Host> {
    Box::new(GateHost(app.clone()))
}
type ResumeAction = Pin<Box<dyn Future<Output = Result> + Send + 'static>>;
pub(crate) type ResumeHandler = fn(&App, Input) -> ResumeAction;

pub(crate) fn resume_http(app: &App, mut input: Input) -> ResumeAction {
    let app = app.clone();
    Box::pin(async move {
        // Preserve the old preflight-only compatibility bit at the HTTP/host edge.
        // It is not part of ResumeRequest, and it never selects a workflow action.
        let skip_model_preflight = input.body["decision"] == "abort";
        let (note, accept_drift) = match input.body.as_object_mut() {
            Some(fields) => (
                fields.remove("note").unwrap_or(V::Null),
                fields.remove("accept_drift").unwrap_or(V::Null),
            ),
            None => (V::Null, V::Null),
        };
        let request = workflow_resume::Request::capture(
            input.ids.remove("program_id"),
            note,
            accept_drift,
        );
        // Dropping the HTTP waiter must not sever commit -> deliver.
        tokio::spawn(async move {
            act(&app, Entry::Resume { request, skip_model_preflight, automatic:None }).await
        })
        .await
        .map_err(|_| fail(500, "工作流操作意外中断"))?
    })
}

pub async fn recover(app: &App) -> Result<()> {
    if !app.db.writable() || !enabled() {
        return Ok(());
    }
    app.db.run(true, recover_local).await
}

fn recover_local(c: &Connection) -> Result<()> {
    let candidates=rows(c,"SELECT id FROM workflow_runs WHERE kind='program' AND status='running'",[])?;
    for row in candidates {
        let pid = id(&row);
        if !cut_cold(c,pid)? { continue; }
        let now=now(c)?;
        c.execute("UPDATE workflow_runs SET status='paused',pause_kind='restart',pause_reason='应用退出或重启，已保留进度，可继续',paused_at=?1,updated_at=?1 WHERE id=?2",params![now,pid])?;
        c.execute("UPDATE workflow_runs SET status='paused',updated_at=? WHERE parent_run_id=? AND status='running'",params![now,pid])?;
        let snap=workflows::snapshot(c,pid)?;
        let mut events=Events::new(&snap);
        events.log(c,"已暂停：应用退出或重启，已保留进度，可继续",true)?;
        events.flush(c)?;
    }
    Ok(())
}

include!("workflow_entry_tests.rs");
