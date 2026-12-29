//! 显式本机模型的工作流步骤。不注入工具、项目目录、历史聊天或任意网络配置。
//! 只有启动、完成和追加说明时短借用 SQLite；网络和队列等待从不占用数据库连接。
use crate::{
    App,
    protocol::Format,
    store::*,
    wire::{Feed, Reply, Transport},
    workflow_dag::*,
    workflow_pool::Key,
    workflows,
};
use std::{
    sync::{Arc, atomic::{AtomicBool, Ordering}},
    time::Instant,
};
use tokio::sync::watch;
#[path = "workflow_inputs.rs"]
mod inputs;
#[path = "workflow_effects.rs"]
mod effects;
#[path = "workflow_exec_tools.rs"]
mod exec_tools;
#[path = "workflow_exec_trace.rs"]
mod exec_trace;
#[path="workflow_recovery.rs"]
pub(crate) mod recovery;

pub struct Model {
    pub(crate) ta3: Option<crate::ta3::SendBinding>,
    pub(crate) binding: Option<crate::provider_transport::Binding>,
    pub(crate) external: Option<crate::external_dispatch::ExternalBinding>,
    pub(crate) id: i64,
    pub(crate) name: String,
    pub(crate) provider: String,
    pub(crate) format: Format,
    pub(crate) limit: usize,
}
pub fn model(c: &Connection, sid: i64, wire: &Transport) -> Result<Model> {
    resolve(c,sid,wire,None)
}
pub fn resolve(c:&Connection,sid:i64,wire:&Transport,binding:Option<&crate::provider_transport::Binding>)->Result<Model>{
    let selected=single(rows(c,"SELECT m.id,m.name,m.api_format,m.context_window,coalesce(nullif(m.base_url,''),p.base_url,'') AS base,
        coalesce(p.name,m.provider,'') AS provider FROM sessions s JOIN models m ON m.id=s.model_id LEFT JOIN providers p ON p.id=m.provider_id
        WHERE s.id=? AND s.status!='archived' AND m.is_active AND (m.provider_id IS NULL OR p.is_active)",[sid])?,"没有可用的本机模型")?;
    let mid = id(&selected);
    let ta3=if selected["api_format"]=="ta3" && std::env::var_os("CHATCODER_DESKTOP_PROFILE").is_some(){
        crate::ta3::select_send(c,sid,mid,&json!({"model_id":mid}))?.map(|(b,_)|b)
    }else{None};
    let resolved_binding = if let Some(b) = binding {
        Some(b.clone())
    } else if ta3.is_none() {
        crate::provider_transport::select(c, mid).ok().flatten().and_then(|b| b.attach(c, sid).ok())
    } else {
        None
    };
    let external = if ta3.is_none() && resolved_binding.is_none() {
        crate::external_dispatch::select(c, mid).ok().flatten()
    } else {
        None
    };
    let format = ta3.as_ref().map(|b|b.format)
        .or_else(||resolved_binding.as_ref().map(|b|b.format))
        .or_else(||external.as_ref().map(|b|b.format()))
        .or_else(||wire.select(text(&selected["api_format"]), text(&selected["base"])))
        .ok_or_else(|| fail(409, "工作流模型未指向可用的供应商或本机接口"))?;
    Ok(Model {
        ta3,
        binding: resolved_binding,
        external,
        id: mid,
        name: text(&selected["name"]).into(),
        provider: text(&selected["provider"]).into(),
        format,
        limit: crate::agent_compact::budget::window(selected["context_window"].as_i64()),
    })
}
#[path = "workflow_model_state.rs"]
mod state;
use state::*;
pub(crate) use state::{checkpoint_source, note_attempt};

fn begin(c: &Connection, key: Key, wire: &Transport) -> Result<(Task, Events)> {
    let snap = workflows::snapshot(c, key.pid)?;
    verify_now(c, &snap, key, "queued")?;
    let (f, n) = current(&snap, key)?;
    check_no_running_actor(c, key.nid)?;
    let kind = text(&n["kind"]).to_owned();
    let is_verify = matches!(kind.as_str(), "verify" | "check");
    let isolation = text(&f["run"]["isolation"]).to_owned();
    let flow_key = text(&f["run"]["package_key"]).to_owned();
    let write_scope = effects::string_vec(&n["write_scope"]);
    let commands = effects::string_vec(&n["commands"]);
    let rework_to = n["rework_to"].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let max_rework = n["max_rework"].as_i64().unwrap_or(2).clamp(0, 5);
    let rework_round = c
        .query_row(
            "SELECT coalesce(count(*),0) FROM workflow_attempts WHERE node_id=?1 AND mode='rework'",
            [key.nid],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0);
    let project_root = effects::project_root_of(c, key.sid);
    let project_id=c.query_row("SELECT project_id FROM sessions WHERE id=?1",[key.sid],|r|r.get::<_,Option<i64>>(0)).optional()?.flatten();
    let m = if is_verify {
        None
    } else {
        Some(model(c, key.sid, wire)?)
    };
    let mut events = Events::new(&snap);
    let now = now(c)?;
    let mode = match text(&n["pending"]["mode"]) {
        "checkpoint" => "checkpoint",
        "rework" => "rework",
        _ => "fresh",
    };
    let inputs = list(&f["nodes"])
        .iter()
        .filter(|other| list(&n["inputs"]).contains(&other["key"]))
        .map(|other| json!({"step":other["key"],"output":other["output"]}))
        .collect::<Vec<_>>();
    let mut prompt = json!({"goal":snap["run"]["goal"],"step":n["key"],"role":n["role"],"task":n["task"],"acceptance":n["acceptance"],"inputs":inputs,"feedback":n["pending"]["feedback"]});
    if let Some(ref mdl) = m {
        inputs::attach(&snap, f, n, &mut prompt, mdl.limit)?;
    }
    let ws_label = project_root
        .as_ref()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    // plan-fix24-11：explore / review / execute 节点均按角色注入对应工作区工具说明，避免探索节点误判无权限。
    let sys_prompt = if matches!(kind.as_str(), "execute" | "implement") && !write_scope.is_empty() {
        format!(
            "你是工作流执行节点（工作区：{ws_label}），仅允许在以下 write_scope 范围内修改文件：{}。可直接调用 fs_list/fs_read/grep/glob_files/codebase_search/symbol_search/outline/git_status/git_diff 核查文件，调用 fs_write/editor_apply_diff/multi_edit 修改授权文件，按需调用 terminal_exec 验证；完成后清晰汇报改动文件与验证结果。若不调用工具，也可输出 JSON 对象：{{\"summary\":\"简述\",\"files\":[{{\"path\":\"相对路径\",\"content\":\"完整文件内容\"}}]}}。",
            write_scope.join(", ")
        )
    } else if kind == "review" && project_root.is_some() {
        format!(
            "你是工作流评估节点（工作区：{ws_label}）。你拥有工作区只读工具（fs_list/fs_read/grep/glob_files/codebase_search/symbol_search/outline/git_status/git_diff），请先核实磁盘上的实际产物与事实，禁止修改文件；并在分析末尾输出 JSON 评估结论：{{\"decision\":\"pass|rework|escalate\",\"summary\":\"摘要\",\"criteria\":[{{\"id\":\"...\",\"result\":\"met|unmet|unverified\",\"evidence\":\"...\"}}],\"issues\":[{{\"severity\":\"blocker|major|minor\",\"file\":\"...\",\"line\":1,\"problem\":\"...\",\"fix_hint\":\"...\"}}]}}。"
        )
    } else if kind == "review" {
        "你是工作流评估节点。请在分析末尾输出 JSON 评估结论：{\"decision\":\"pass|rework|escalate\",\"summary\":\"摘要\",\"criteria\":[{\"id\":\"...\",\"result\":\"met|unmet|unverified\",\"evidence\":\"...\"}],\"issues\":[{\"severity\":\"blocker|major|minor\",\"file\":\"...\",\"line\":1,\"problem\":\"...\",\"fix_hint\":\"...\"}]}。".into()
    } else if project_root.is_some() {
        format!(
            "你是工作流只读探索节点（工作区：{ws_label}）。你拥有工作区只读工具（fs_list/fs_read/grep/glob_files/codebase_search/symbol_search/outline/git_status/git_diff），禁止写入文件。请主动调用工具遍历和读取真实文件以完成盘点或调研，输出可核查的结构化结论；不得臆造未读取的文件路径、大小或内容。"
        )
    } else {
        "仅处理提供的文本资料，不执行外部操作或声称已读文件。输出本步骤的审阅结果。".into()
    };
    let mut messages = vec![
        json!({"role":"system","content":sys_prompt}),
        json!({"role":"user","content":prompt.to_string()}),
    ];
    if mode == "checkpoint" {
        let prior_id = checkpoint_source(c, key.sid, key.nid)?;
        let prior = rows(c, r#"SELECT kind,payload_json AS "body#json" FROM workflow_messages
            WHERE attempt_id=? AND kind IN ('answer','note') ORDER BY seq LIMIT 26"#,
            [prior_id])?;
        for item in prior {
            let role = if item["kind"] == "note" {
                "user"
            } else {
                "assistant"
            };
            messages.push(json!({"role":role,"content":item["body"]["content"]}));
        }
        messages.push(json!({"role":"user","content":"请保留已完成的文本进度，继续剩余工作。"}));
    }
    let next = n["attempt_no"].as_i64().unwrap_or_default() + 1;
    let tid = snap["run"]["last_turn_id"].as_i64();
    let agent_mode = if matches!(kind.as_str(), "execute" | "implement") && !write_scope.is_empty() {
        "workspace-write"
    } else {
        "readonly"
    };
    let mid = m.as_ref().map(|x| x.id);
    one(c.execute("INSERT INTO agents(kind,name,model_id,session_id,turn_id,workflow_node_id,status,subagent_mode)
         VALUES('sub',?,?,?,?,?,'running',?)",params![text(&n["title"]),mid,key.sid,tid,key.nid,agent_mode])?)?;
    let aid = c.last_insert_rowid();
    one(c.execute("INSERT INTO workflow_attempts(node_id,attempt_no,mode,agent_id,status,started_at) VALUES(?,?,?,?,'running',?)",
        params![key.nid,next,mode,aid,now])?)?;
    let owner = AttemptOwner { aid, attempt: c.last_insert_rowid(), number: next, turn: tid };
    let _ = c.execute(
        "INSERT INTO workflow_messages(attempt_id,seq,kind,payload_json) VALUES(?,0,'prompt',?)",
        params![owner.attempt, json!({"content": n["task"].as_str().unwrap_or(""), "title": n["title"].as_str().unwrap_or("")})],
    );
    let wf_prompt = [n["title"].as_str().unwrap_or(""), n["task"].as_str().unwrap_or("")].into_iter().filter(|s| !s.trim().is_empty()).collect::<Vec<_>>().join("\n\n");
    exec_trace::persist_in_tx(c, key.sid, tid, aid, "user", "text", &wf_prompt);
    one(c.execute("UPDATE workflow_nodes SET agent_id=?,attempt_no=?,status='running',pending_json=NULL,error_json=NULL,started_at=?,finished_at=NULL,reason=NULL
        WHERE id=? AND run_id=? AND updated_seq=? AND status='queued'",params![aid,next,now,key.nid,key.fid,key.seq])?)?;
    require_owner(c, key, owner)?;
    events.node(c, f, n, "running")?;
    events.flush(c)?;
    Ok((
        Task {
            m,
            owner,
            kind,
            isolation,
            flow_key,
            project_root,project_id,
            write_scope,
            commands,
            rework_to,
            rework_round,
            max_rework,
            messages,
            last: 0,
            calls: 0,
        },
        events,
    ))
}

fn record(
    c: &Connection,
    key: Key,
    mut task: Task,
    answer: Reply,
    elapsed: i64,
) -> Result<(Option<Task>, Events)> {
    let snap = workflows::snapshot(c, key.pid)?;
    verify_now(c, &snap, key, "running")?;
    let (f, n) = current(&snap, key)?;
    let owner = task.owner;
    require_owner(c, key, owner)?;
    let prompt = answer.usage["prompt_tokens"]
        .as_i64()
        .unwrap_or_default()
        .clamp(0, 1_000_000_000);
    let completion = answer.usage["completion_tokens"]
        .as_i64()
        .unwrap_or_default()
        .clamp(0, 1_000_000_000);
    let used = prompt + completion;
    let tid = owner.turn;
    if answer.usage.is_object()
        && let Some(ref mdl) = task.m
    {
        c.execute("INSERT INTO usage_records(session_id,turn_id,agent_id,model_id,model_name,provider_name,prompt_tokens,completion_tokens,
            usage_source,first_token_ms,gen_ms) VALUES(?,?,?,?,?,?,?,?,'api',?,?)",
            params![key.sid,tid,owner.aid,mdl.id,mdl.name,mdl.provider,prompt,completion,answer.first,answer.first.map(|j|(elapsed-j).max(1))])?;
    }
    let now = now(c)?;
    c.execute(
        "UPDATE workflow_runs SET token_used=token_used+?,updated_at=? WHERE id IN (?,?)",
        params![used, now, key.pid, key.fid],
    )?;
    c.execute(
        "UPDATE workflow_nodes SET token_used=token_used+?,last_heartbeat_at=? WHERE id=?",
        params![used, now, key.nid],
    )?;
    let mut events = Events::new(&snap);
    let notes = rows(
        c,
        r#"SELECT seq,payload_json AS "body#json" FROM workflow_messages WHERE attempt_id=? AND kind='note' AND seq>? ORDER BY seq"#,
        params![owner.attempt, task.last],
    )?;
    task.last = notes
        .last()
        .and_then(|v| v["seq"].as_i64())
        .unwrap_or(task.last)
        + 1;
    // Same transaction and exact attempt as completion. Only the final readonly
    // review answer carries an annotation. Checkpoint prompts still read content alone.
    let mut body=json!({"content":answer.text});
    if notes.is_empty() && n["kind"]=="review" && n["rework_to"].is_null() {
        body["native_review_v1"]=workflows::review::record(
            [key.sid,key.pid,key.fid,key.nid,owner.aid,owner.attempt,owner.number,task.last],&answer.text);
    }
    one(c.execute(
        "INSERT INTO workflow_messages(attempt_id,seq,kind,payload_json) VALUES(?,?,'answer',?)",
        params![owner.attempt, task.last, body],
    )?)?;
    exec_trace::persist_in_tx(c, key.sid, owner.turn, owner.aid, "agent", "text", &answer.text);
    if !notes.is_empty() {
        task.messages
            .push(json!({"role":"assistant","content":answer.text}));
        for note in notes {
            let note_text = note["body"]["content"].as_str().unwrap_or("");
            exec_trace::persist_in_tx(c, key.sid, owner.turn, owner.aid, "user", "text", note_text);
            task.messages
                .push(json!({"role":"user","content":note["body"]["content"]}));
        }
        return Ok((Some(task), events));
    }
    let mut output = json!({"summary":answer.text});
    // plan-ui08-1 评估节点结合检查结果与 verdict 裁决自动返工、开人工闸门或放行。
    if notes.is_empty() && task.kind == "review" {
        let checks_ok = answer.usage["checks_passed"].as_bool().unwrap_or(true);
        if effects::finish_review_transition(
            c, &mut events, f, n, key, owner.aid, owner.attempt, &now,
            &task.flow_key, &answer.text, checks_ok, task.rework_to.as_deref(),
            task.rework_round, task.max_rework, &mut output,
        )? {
            return Ok((None, events));
        }
    }
    if let Some(msg) = answer.usage.get("gate_reason").and_then(V::as_str) {
        one(c.execute("UPDATE workflow_attempts SET status='done',ended_at=? WHERE id=? AND node_id=? AND status='running'",
            params![now,owner.attempt,key.nid])?)?;
        one(c.execute("UPDATE agents SET status='done' WHERE id=? AND session_id=? AND status='running'",
            params![owner.aid,key.sid])?)?;
        one(c.execute("UPDATE workflow_nodes SET output_json=? WHERE id=?", params![output, key.nid])?)?;
        events.open_gate(c, f, n, msg)?;
        events.flush(c)?;
        return Ok((None, events));
    }
    one(c.execute("UPDATE workflow_nodes SET status='done',output_json=?,finished_at=?
        WHERE id=? AND run_id=? AND status='running' AND updated_seq=?",
        params![output,now,key.nid,key.fid,key.seq])?)?;
    one(c.execute("UPDATE workflow_attempts SET status='done',ended_at=?
        WHERE id=? AND node_id=? AND agent_id=? AND attempt_no=? AND status='running'",
        params![now,owner.attempt,key.nid,owner.aid,owner.number])?)?;
    one(c.execute("UPDATE agents SET status='done'
        WHERE id=? AND session_id=? AND workflow_node_id=? AND status='running'",
        params![owner.aid,key.sid,key.nid])?)?;
    events.node(c, f, n, "done")?;
    events.advance(c)?;
    Ok((None, events))
}
fn fail_step(c: &Connection, key: Key, started: Option<AttemptOwner>, fault: &Fault) -> Result<Events> {
    let snap = workflows::snapshot(c, key.pid)?;
    let (f, n) = current(&snap, key)?;
    let status = if started.is_some() { "running" } else { "queued" };
    verify_now(c, &snap, key, status)?;
    if let Some(owner) = started {
        require_owner(c, key, owner)?;
    } else {
        check_no_running_actor(c, key.nid)?;
    }
    let reason = fault.1["message"].as_str().unwrap_or("本机模型处理失败");
    let now = now(c)?;
    one(c.execute("UPDATE workflow_nodes SET status='failed',finished_at=?,reason=?,error_json=?
        WHERE id=? AND run_id=? AND status=? AND updated_seq=?",
        params![now,reason,json!({"message":reason}),key.nid,key.fid,status,key.seq])?)?;
    if let Some(owner) = started {
        let next_seq: i64 = c.query_row(
            "SELECT coalesce(max(seq),0)+1 FROM workflow_messages WHERE attempt_id=?",
            [owner.attempt],
            |r| r.get(0),
        ).unwrap_or(1);
        let _ = c.execute(
            "INSERT INTO workflow_messages(attempt_id,seq,kind,payload_json) VALUES(?,?,'error',?)",
            params![owner.attempt, next_seq, json!({"content": reason})],
        );
        exec_trace::persist_in_tx(c, key.sid, owner.turn, owner.aid, "agent", "error", reason);
        one(c.execute("UPDATE workflow_attempts SET status='failed',reason=?,ended_at=?
            WHERE id=? AND node_id=? AND agent_id=? AND attempt_no=? AND status='running'",
            params![reason,now,owner.attempt,key.nid,owner.aid,owner.number])?)?;
        one(c.execute("UPDATE agents SET status='terminated'
            WHERE id=? AND session_id=? AND workflow_node_id=? AND status='running'",
            params![owner.aid,key.sid,key.nid])?)?;
    }
    let mut events = Events::new(&snap);
    events.node(c, f, n, "failed")?;
    events.log(c, reason, true)?;
    events.advance(c)?;
    Ok(events)
}
enum WorkerEnd {
    Completed,
    HostStopping,
}

// Optional, non-I/O ownership proof exclusively for an already committed native workbench job.
pub(crate) type WorkbenchClaim=Arc<dyn Fn(&Connection,&crate::session_life::SessionBook)->Result<()>+Send+Sync>;
#[cfg(feature="concentrated-session-stop-preview")]
type WorkerLease=Option<crate::workflow_pool::Lease>;
#[cfg(not(feature="concentrated-session-stop-preview"))]
type WorkerLease=();

#[cfg(feature="concentrated-session-stop-preview")]
fn lease_attempt(owner:AttemptOwner)->crate::workflow_pool::Attempt{
    crate::workflow_pool::Attempt{aid:owner.aid,attempt:owner.attempt,number:owner.number,turn:owner.turn}
}
#[cfg(feature="concentrated-session-stop-preview")]
pub(crate) fn exact_pool_running(c:&Connection,sid:i64,node:i64,want:crate::workflow_pool::Attempt)->Result<bool>{
    Ok(lease_attempt(running_owner(c,sid,node)?)==want)
}

async fn execute(
    app: &App,
    key: Key,
    closing: &mut watch::Receiver<bool>,
    started: &mut Option<AttemptOwner>,
    check: Option<WorkbenchClaim>,
    _lease: WorkerLease,
    trace_ticket:watch::Receiver<bool>,
) -> Result<WorkerEnd> {
    let trace_life=app.db.session_book().get(crate::session_life::EntityKey::Session(key.sid));
    // A native workbench claim is one-shot and verify-only; it must never authorize execution tools.
    let trace_verify_only=check.is_some();
    let slots = app.engine.slots.clone();
    let permit = tokio::select! {
        biased;
        _=closing.wait_for(|closed| *closed)=>return Ok(WorkerEnd::HostStopping),
        permit=slots.acquire_owned()=>permit,
    };
    if app.supervisor.is_closing() {
        return Ok(WorkerEnd::HostStopping);
    }
    let permit = permit.map_err(|_| stale())?;
    let mut task = {
        let _lock = app.workflow.serial.lock().await;
        if app.supervisor.is_closing() {
            return Ok(WorkerEnd::HostStopping);
        }
        let wire = app.engine.wire.clone();
        let host = app.supervisor.clone();
        // The database lane may have queued this after our outer check. Do
        // not abandon a submitted write on host shutdown: let this closure
        // decide admission and await its original commit/publication.
        let admitted = Arc::new(AtomicBool::new(false));
        let entering = admitted.clone();
        #[cfg(feature="concentrated-session-stop-preview")]
        let checked_lease=(app.workflow.clone(),_lease.clone());
        let begun = app.db.run_sessions(true, move |c,book,_| {
            #[cfg(feature="concentrated-session-stop-preview")]
            if checked_lease.1.as_ref().is_some_and(|lease| !checked_lease.0.before_leased_begin(lease)) { return Ok(None); }
            if host.is_closing() || check.as_ref().is_some_and(|proof|proof(c,book).is_err()) {
                return Ok(None);
            }
            entering.store(true, Ordering::SeqCst);
            begin(c, key, &wire).map(Some)
        }).await;
        let (task, events) = match begun {
            Ok(Some(value)) => value,
            Ok(None) => return Ok(WorkerEnd::HostStopping),
            Err(_) if app.supervisor.is_closing() && !admitted.load(Ordering::SeqCst) => {
                // A closed host can outlast the write-lane wait. Don't mark an
                // unadmitted node failed or advance the DAG from that receipt.
                return Ok(WorkerEnd::HostStopping);
            }
            Err(fault) => return Err(fault),
        };
        *started=Some(task.owner);
        #[cfg(feature="concentrated-session-stop-preview")]
        if _lease.as_ref().is_some_and(|lease| !app.workflow.paired_attempt(lease,lease_attempt(task.owner))) { return Err(stale()); }
        events.deliver(app);
        task
    };
    // plan-ui08-1 若子工作流声明 worktree 隔离，准备独立工作树与分支。
    let active_wt = if task.isolation == "worktree"
        && let Some(ref root) = task.project_root
    {
        match crate::workflow_isolation::prepare(root, key.pid, &task.flow_key).await {
            Ok(wt) => Some(wt),
            Err(err) => {
                let reason = err.1["message"].as_str().unwrap_or("无法创建工作树隔离");
                return Err(fail(409, reason));
            }
        }
    } else {
        None
    };
    let workdir = active_wt
        .as_ref()
        .map(|w| w.path.clone())
        .or_else(|| task.project_root.clone());

    // plan-fix24-11：尽量对规范化后的项目根做目录句柄固定，但不因 Windows 盘符/大小写/带点目录名（如 .worktrees 或临时目录）误拒合法工作区；
    // 每次工具读写均在 workflow_exec_tools 中逐级核验工作区边界与重解析点。
    #[cfg(windows)]
    let _pinned_tools_root = if !trace_verify_only
        && matches!(task.kind.as_str(), "explore" | "review" | "execute" | "implement")
        && let Some(root) = workdir.as_ref()
    {
        let canonical = crate::agent_tools_fs::canonical_best_effort(root);
        crate::room_relay_owner::PinnedProjectRoot::open(&crate::files::plain(&canonical))
    } else {
        None
    };

    if matches!(task.kind.as_str(), "verify" | "check") {
        let Some(ref dir) = workdir else {
            return Err(fail(409, "验证节点缺少可用项目目录"));
        };
        let cmds = task.commands.clone();
        let policy = app
            .db
            .run(false, move |c| {
                let mut ask = false;
                for cmd in &cmds {
                    let (verdict, reason) = crate::workflow_checks::decide_command_policy(c, key.sid, cmd)?;
                    if verdict == "deny" {
                        return Err(fail(403, format!("命令「{cmd}」被拦截：{reason}")));
                    }
                    if verdict == "ask" {
                        ask = true;
                    }
                }
                Ok(ask)
            })
            .await?;
        let mut answer = Reply::start(Format::Chat);
        if policy {
            answer.text = format!("以下验证命令需人工确认后执行：{}", task.commands.join(" ; "));
            answer.usage = json!({"gate_reason": answer.text});
        } else {
            let (ok, results) = crate::workflow_checks::run_checks(dir, &task.commands).await;
            answer.text = json!({"checks_passed": ok, "checks": results}).to_string();
            answer.usage = json!({"checks_passed": ok});
            if !ok {
                return Err(fail(409, format!("确定性检查未通过：{}", answer.text)));
            }
        }
        let _lock = app.workflow.serial.lock().await;
        let (_, events) = app
            .db
            .run(true, move |c| record(c, key, task, answer, 0))
            .await?;
        events.deliver(app);
        drop(permit);
        return Ok(WorkerEnd::Completed);
    }

    loop {
        if app.supervisor.is_closing() {
            return Ok(WorkerEnd::HostStopping);
        }
        task.calls += 1;
        if task.calls > 64 {
            return Err(fail(409, "步骤补充轮数达到上限，已保留进度"));
        }
        let (model_name, model_limit, model_format) = {
            let mdl = task.m.as_ref().ok_or_else(stale)?;
            (mdl.name.clone(), mdl.limit, mdl.format)
        };
        let source = json!({"model":model_name,"stream":true,"stream_options":{"include_usage":true},"messages":task.messages});
        crate::agent_compact::budget::check_outbound(&source,model_limit)?;
        let limits = crate::global::limits();
        let owner = task.owner;
        let used = app
            .db
            .run(false, move |c| {
                require_owner(c, key, owner)?;
                c.query_row(
                    "SELECT r.token_used FROM workflow_runs r JOIN sessions s ON s.id=r.session_id
                     JOIN workflow_runs f ON f.parent_run_id=r.id AND f.session_id=r.session_id
                     JOIN workflow_nodes n ON n.run_id=f.id
                     WHERE r.id=?1 AND r.session_id=?2 AND r.kind='program' AND r.parent_run_id IS NULL
                       AND r.status='running' AND s.status!='archived' AND f.id=?3 AND f.kind='flow'
                       AND n.id=?4 AND n.updated_seq=?5 AND n.status='running'",
                    params![key.pid,key.sid,key.fid,key.nid,key.seq],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?
                .ok_or_else(stale)
            })
            .await?;
        let mut request = source;
        if limits.budget > 0 && used >= limits.budget {
            let mut fault=fail(409, "工作流 token 预算已用完");
            fault.1["workflow_budget"]=json!(true);
            return Err(fault);
        }
        let mut max = if limits.output > 0 {
            limits.output
        } else {
            8192
        };
        if limits.budget > 0 {
            max = max.min(limits.budget - used);
        }
        request["max_tokens"] = json!(max);
        request["temperature"] = json!(limits.temperature);
        // plan-subagent-flow-1：绑定子代理线程 Hub，实时推送工作流节点增量给右面板且不串入主会话。
        let feed = Feed {
            room: None,
            hub: app.hub.for_thread(task.owner.aid, task.owner.turn),
            session: key.sid,
            agent: task.owner.aid,
            started: Instant::now(),
        };
        // plan-fix24-11：explore/review 节点默认启用只读工作区工具，execute/implement 节点在 write_scope 范围内可写。
        let can_write = !trace_verify_only
            && matches!(task.kind.as_str(), "execute" | "implement")
            && workdir.is_some()
            && !task.write_scope.is_empty();
        let allow_tools = !trace_verify_only
            && matches!(task.kind.as_str(), "explore" | "review" | "execute" | "implement")
            && workdir.is_some();
        let trace=exec_trace::Scope{key,owner:task.owner,batch:task.calls,verify_only:trace_verify_only,
            project:task.project_id,root:task.project_root.clone(),window:model_limit,
            life:trace_life.clone(),lease:_lease.clone(),ticket:trace_ticket.clone()};
        let (mut answer, tool_written) = match exec_tools::run_step(
            app,&trace,
            closing,
            &mut request,
            &task.messages,
            model_format,
            task.m.as_ref().and_then(|m|m.ta3.clone()).map(|b|(b.for_step(task.owner.aid,task.owner.attempt,allow_tools,can_write),task.owner.attempt)),
            task.m.as_ref().and_then(|m|m.binding.clone()).map(|b|(b,task.owner.attempt)),
            task.m.as_ref().and_then(|m|m.external.clone()),
            &feed,
            allow_tools,
            can_write,
            workdir.as_deref(),
            if can_write { &task.write_scope } else { &[] },
        )
        .await?
        {
            exec_tools::StepEnd::HostStopping => return Ok(WorkerEnd::HostStopping),
            exec_tools::StepEnd::Done(ans, written) => (ans, written),
        };
        if answer.text.len() > 256 * 1024 {
            return Err(fail(413, "步骤文本超过 256 KiB"));
        }
        // plan-ui08-1 经授权写入作用域与后置检查，独立工作树验证通过后尝试无损并入主工作区。
        if matches!(task.kind.as_str(), "execute" | "implement") && !task.write_scope.is_empty() {
            let Some(ref dir) = workdir else {
                return Err(fail(409, "写入节点缺少可用工作目录"));
            };
            if tool_written.is_empty() {
                let (summary, changes) = effects::parse_write_changes(&answer.text);
                let written = crate::workflow_checks::apply_scoped_writes(dir, &task.write_scope, &changes)?;
                if !written.is_empty() {
                    answer.text = format!("{summary}\n\n已写入授权文件：{}", written.join(", "));
                }
            } else {
                answer.text = format!("{}\n\n已通过工具写入授权文件：{}", answer.text, tool_written.join(", "));
            }
        }
        if !task.commands.is_empty() && matches!(task.kind.as_str(), "review" | "execute" | "implement") {
            if let Some(ref dir) = workdir {
                let (ok, results) = crate::workflow_checks::run_checks(dir, &task.commands).await;
                if answer.usage.is_object() {
                    answer.usage["checks_passed"] = json!(ok);
                } else {
                    answer.usage = json!({"checks_passed": ok});
                }
                if !ok && task.kind != "review" {
                    return Err(fail(409, format!("步骤命令检查未通过：{}", json!(results))));
                }
            }
        }
        if task.kind == "review"
            && let Some(ref wt) = active_wt
            && let Some(ref root) = task.project_root
        {
            let checks_ok = answer.usage["checks_passed"].as_bool().unwrap_or(true);
            if let Some(msg) = effects::integrate_reviewed_worktree(
                root, wt, &answer.text, checks_ok, task.rework_round, task.max_rework,
            ).await {
                if answer.usage.is_object() {
                    answer.usage["gate_reason"] = json!(msg);
                } else {
                    answer.usage = json!({"gate_reason": msg});
                }
            }
        }
        let elapsed = feed.started.elapsed().as_millis() as i64;
        let _lock = app.workflow.serial.lock().await;
        let (next, events) = app
            .db
            .run(true, move |c| record(c, key, task, answer, elapsed))
            .await?;
        events.deliver(app);
        if let Some(more) = next {
            task = more;
        } else {
            break;
        }
    }
    drop(permit);
    Ok(WorkerEnd::Completed)
}
struct Ticket {
    app:App,
    key:Key,
    #[cfg(feature="concentrated-session-stop-preview")]
    lease:WorkerLease,
}
impl Drop for Ticket {
    fn drop(&mut self) {
        #[cfg(feature="concentrated-session-stop-preview")]
        if let Some(lease) = self.lease.as_ref() {
            self.app.workflow.finish_leased(lease);
            return;
        }
        self.app.workflow.finish(self.key);
    }
}
pub fn launch(app: &App, key: Key) {
    launch_checked(app,key,None)
}
pub(crate) fn launch_checked(app:&App,key:Key,check:Option<WorkbenchClaim>) {
    if app.supervisor.is_closing() {
        return;
    }
    let Some(admission) = app.workflow.worker_lifecycle.reserve(&app.supervisor) else { return };
    let app = app.clone();
    #[cfg(feature="concentrated-session-stop-preview")]
    // Compiled-but-disabled runs use the pre-existing Pool path.
    let registered = if crate::schedule::native_stop::enabled(&app) {
        app.workflow.submit_leased(key).map(|(rx, lease)| (rx, Some(lease)))
    } else {
        app.workflow.submit(key).map(|rx| (rx, None))
    };
    #[cfg(not(feature="concentrated-session-stop-preview"))]
    let registered=app.workflow.submit(key).map(|rx|(rx,()));
    admission.spawn(async move {
        if registered
            .as_ref()
            .is_err_and(|fault| fault.0.as_u16() == 409)
        {
            return;
        }
        let _ticket=registered.as_ref().ok().map(|(_rx,_lease)|Ticket{app:app.clone(),
                    key,
                    #[cfg(feature="concentrated-session-stop-preview")]
                    lease:_lease.clone(),
                });
        let mut started = None;
        let result = match registered {
            Ok((mut rx,_lease)) => {
                let mut closing = app.supervisor.subscribe();
                let ready = tokio::select! {
                    biased;
                    _=closing.wait_for(|closed| *closed)=>false,
                    ready=app.workflow.ready(&mut rx)=>ready,
                };
                if !ready {
                    return;
                }
                // Retain existing explicit pause/cancel semantics. Unlike its
                // ticket, host shutdown is not an outer cancellation of DB work.
                let trace_ticket=rx.clone();
                tokio::select! {
                    biased;
                    _=rx.changed()=>return,
                    result=execute(&app,key,&mut closing,&mut started,check,_lease,trace_ticket)=>result,
                }
            }
            // Pool admission can lose to shutdown while waiting on its lock.
            // Only an unregistered node is classified here, not a worker fault.
            Err(_) if app.supervisor.is_closing() => Ok(WorkerEnd::HostStopping),
            Err(e) => Err(e),
        };
        if let Err(fault) = result {
            if let Some(owner)=started && (fault.1["before_connect"]==true || fault.1["workflow_budget"]==true) {
                recovery::pause(&app,key,owner,fault.1["before_connect"]==true).await;
                return;
            }
            let _lock = app.workflow.serial.lock().await;
            if let Ok(events) = app.db.run(true, move |c| fail_step(c, key, started, &fault)).await {
                events.deliver(&app)
            }
        }
    });
}

#[cfg(all(test,feature="concentrated-session-stop-preview"))]
pub(crate) async fn fixture_begin_lease(app:&App,key:Key,lease:crate::workflow_pool::Lease)->Result<crate::workflow_pool::Attempt>{
    let _serial=app.workflow.serial.lock().await;
    let wire=app.engine.wire.clone();
    let pool=app.workflow.clone();let original=lease.clone();
    let owner=app.db.run(true,move|c|{
        if !pool.before_leased_begin(&original){return Err(stale())}
        begin(c,key,&wire).map(|(task,_)|task.owner)
    }).await?;
    let attempt=lease_attempt(owner);
    if !app.workflow.paired_attempt(&lease,attempt){return Err(stale())}
    Ok(attempt)
}

include!("workflow_model_owner_tests.rs");
