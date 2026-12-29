//! 本地协作消息，以房间为单位串行提交；数据库事务只涵盖验证和写入，模型与提问在事务外运行。
#[path = "room_tools.rs"]
pub(crate) mod room_tools;
use crate::{
    App,
    input::{Input, invalid},
    prefix::list,
    protocol::Format,
    questions::DriveEnd,
    roles,
    room_live::{Active, key},
    room_relay_cold::{self, ColdBatch, FreshStart, Receipt},
    room_relay_lifecycle::{Admission, Commit, Committed, Round, Worker},
    room_relay_owner::WriterIdentity,
    store::*,
    supervisor::Supervisor,
    wire::{Feed, Reply, Transport},
};
use rusqlite::{MAIN_DB, TransactionState};
use std::{sync::Arc, time::Instant};
use tokio::sync::OwnedSemaphorePermit;

pub fn handles(path: &str) -> bool {
    path.starts_with("/api/collaboration/rooms/{room_id}/")
        && [
            "/send",
            "/queue",
            "/{item_id}",
            "/flush",
            "/answer",
            "/stop",
        ]
        .iter()
        .any(|s| path.ends_with(s))
}
// First result remains the actual cold recovery permission. The second is
// only the already-observed physical main database, not relay authorization.
pub(crate) async fn recover_cold(app: &App) -> (Option<WriterIdentity>,Option<WriterIdentity>) {
    // Only the locked, dedicated desktop profile receives this capability.
    if !app.isolated {
        return (None,None);
    }
    let expected = app.db.path.clone();
    let recovery = app
        .db
        .run(true, move |writer| {
            let Some(owner) = WriterIdentity::observe(writer, &expected) else {
                return Ok(None);
            };
            // This is a supplement to the locked Profile and actual file
            // identity, not authority on its own. Check the real writer once.
            const DESKTOP_APP_ID: i64 = 0x43435231;
            let application_id: i64 = writer.query_row("PRAGMA main.application_id", [], |r| r.get(0))?;
            if application_id != DESKTOP_APP_ID {
                return Ok(None);
            }
            crate::schema_copy::verify_desktop_tables(writer)
                .map_err(|_| fail(500, "本机协作恢复不可用"))?;
            let batch = room_relay_cold::stage_cold_stops(writer, &owner)?;
            Ok(Some((owner, batch)))
        })
        .await;
    // This runs after Db::run has committed. An Err unwinds the entire batch;
    // no SQL details or private receipt data are sent to callers or to stderr.
    match recovery {
        Ok(Some((owner, ColdBatch::Scanned { considered, staged_stopped }))) => {
            eprintln!("{}", json!({"event":"native_relay.cold_recovery","status":"committed",
                "considered":considered,"stopped":staged_stopped}));
            (Some(owner),Some(owner))
        }
        Ok(Some((owner, ColdBatch::Unconfirmed))) => {
            eprintln!("{}", json!({"event":"native_relay.cold_recovery","status":"unconfirmed"}));
            (None,Some(owner))
        }
        Ok(Some((owner, ColdBatch::Unavailable))) => (None,Some(owner)),
        Ok(None) => (None,None),
        Err(_) => {
            eprintln!("{}", json!({"event":"native_relay.cold_recovery","status":"unavailable"}));
            (None,None)
        }
    }
}

fn outer_write_alive(c: &Connection) -> Result<bool> {
    Ok(!c.is_autocommit() && c.transaction_state(Some(MAIN_DB))? == TransactionState::Write)
}

// The one fixed name is private to this optional, non-nested branch. The
// surrounding Db::run transaction already owns the normal relay writes.
fn with_optional_receipt<T>(c: &Connection, action: impl FnOnce() -> Result<T>) -> Result<Option<T>> {
    const RELEASE: &str = "RELEASE SAVEPOINT chatcoder_native_relay_receipt";
    if !outer_write_alive(c)? {
        return Err(fail(500, "数据库读写异常"));
    }
    c.execute_batch("SAVEPOINT chatcoder_native_relay_receipt")?;
    let result = action().and_then(|value| {
        c.execute_batch(RELEASE)?;
        Ok(value)
    });
    match result {
        Ok(value) if outer_write_alive(c)? => Ok(Some(value)),
        Ok(_) => Err(fail(500, "数据库读写异常")),
        Err(error) => {
            // Certain SQLite failures roll back more than the current statement.
            // Continue the original write only after proven local rollback and
            // release, while the same original MAIN write transaction survives.
            if outer_write_alive(c).unwrap_or(false)
                && c.execute_batch("ROLLBACK TO SAVEPOINT chatcoder_native_relay_receipt").is_ok()
                && c.execute_batch(RELEASE).is_ok()
                && outer_write_alive(c).unwrap_or(false)
            {
                return Ok(None);
            }
            Err(error)
        }
    }
}

struct Prepared {
    tools: Option<crate::agent_tools::ToolContext>,
    value: V,
    request: V,
    format: Format,
    identity: Option<RoundIdentity>,
}
// Chosen at admission, never inferred from editable/result JSON or room preferences.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ContextWrite { ContinueRoom, OneShot }

// Exact initial row emitted by this transaction, not a marker to adopt historical rows.
struct RoundIdentity {
    room: i64,
    row: i64,
    started: i64,
    jobs_text: String,
    receipt: Option<Receipt>,
    context_write: ContextWrite,
}
struct Task {
    tools: Option<crate::agent_tools::ToolContext>,
    active: Arc<Active>,
    identity: Arc<RoundIdentity>,
    request: V,
    format: Format,
    slot: OwnedSemaphorePermit,
    permit: OwnedSemaphorePermit,
}
pub(crate) fn messages(c: &Connection, rid: i64, ctx: &str, prompt: &str, budget: usize) -> Result<Vec<V>> {
    let mut remaining = budget
        .checked_sub(prompt.len())
        .ok_or_else(|| fail(413, "消息超过本机模型上下文预算"))?;
    let mut turns = vec![json!({"role":"user","content":prompt})];
    let mut stmt = c.prepare_cached(
        "SELECT r.prompt,json_extract(j.value,'$.text') FROM collaboration_rounds r, json_each(r.jobs) j
 WHERE r.room_id=?1 AND NOT r.running AND json_extract(j.value,'$.context_id')=?2
 AND json_extract(j.value,'$.state')='done' AND json_extract(j.value,'$.agent')='chatcoder'
 AND coalesce(json_extract(j.value,'$.step_id'),'')<>'plan'
 ORDER BY r.id DESC, j.key DESC LIMIT 40",
    )?;
    let mut lines = stmt.query(params![rid, ctx])?;
    while let Some(row) = lines.next()? {
        let user = row.get::<_, String>(0)?;
        let Some(text) = row.get::<_, Option<String>>(1)? else {
            break;
        };
        let Some(left) = remaining.checked_sub(user.len() + text.len()) else {
            break;
        };
        remaining = left;
        turns.push(json!({"role":"assistant","content":text}));
        turns.push(json!({"role":"user","content":user}));
    }
    turns.reverse();
    Ok(turns)
}
fn closed() -> Fault {
    fail(503, "工作台正在关闭")
}

fn admit(host: &Supervisor) -> Result<()> {
    if host.is_closing() { Err(closed()) } else { Ok(()) }
}

struct Start<'a> {
    host: &'a Supervisor,
    admission: &'a mut Admission,
    writer: Option<WriterIdentity>,
    fresh_text:bool,
}

// None means the native relay start was refused by shutdown, not a database fault.
// Passing no start guard is the existing read-only queue preparation.
fn prepare(
    c: &Connection,
    wire: &Transport,
    rid: i64,
    body: &V,
    start: Option<Start<'_>>,
) -> Result<Option<Prepared>> {
    let room = single(
        rows(
            c,
            r#"SELECT r.project_id,r.default_mode,r.members AS "members#json",r.contexts AS "contexts#json",p.path
 FROM collaboration_rooms r LEFT JOIN projects p ON p.id=r.project_id AND NOT p.archived
 WHERE r.id=? AND NOT r.archived"#,
            [rid],
        )?,
        "协作会话不存在或已归档",
    )?;
    if !room["path"]
        .as_str()
        .is_some_and(|p| std::path::Path::new(p).is_dir())
    {
        return Err(fail(409, "项目已归档或工作目录不存在"));
    }
    if start.is_some()
        && c.query_row(
            "SELECT EXISTS(SELECT 1 FROM collaboration_rounds WHERE room_id=? AND running)",
            [rid],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(fail(409, "请等待本轮结束"));
    }
    let targets = list(&body["targets"]);
    let members = list(&room["members"]);
    if targets.len() > 1
        || targets
            .iter()
            .any(|t| !members.iter().any(|m| m["agent"] == *t))
    {
        return Err(fail(422, "接收成员无效"));
    }
    if members.len() != 1 && (targets.len() != 1 || targets[0] != "chatcoder") {
        return Err(fail(409, "请选择一个可用成员"));
    }
    let spec = members
        .iter()
        .find(|m| m["agent"] == "chatcoder")
        .ok_or_else(|| fail(409, "请选择可用的本机成员"))?;
    let mode = body["mode"]
        .as_str()
        .or(room["default_mode"].as_str())
        .unwrap_or("relay");
    if !matches!(mode, "relay" | "parallel") {
        return Err(fail(409, "本机文本模式不支持编排"));
    }
    if ["attachments", "extensions", "project_paths", "session_refs"]
        .iter()
        .any(|k| !list(&body[*k]).is_empty())
    {
        return Err(fail(409, "本机文本模式不支持附加资源"));
    }
    let mid = spec["model"]
        .as_str()
        .and_then(|s| s.parse::<i64>().ok())
        .ok_or_else(|| fail(409, "请先重新选择模型"))?;
    let tools = room_tools::prepare(&room, body, rid, mid)?;
    if tools.is_some() && !body["project_read"]["revision"].is_null() {
        return Err(fail(409, "协作模型通道已变化，请刷新后再试"));
    }
    let selected=single(rows(c,"SELECT m.name,m.api_format,m.context_window,coalesce(nullif(m.base_url,''),p.base_url,'') AS base
 FROM models m LEFT JOIN providers p ON p.id=m.provider_id
 WHERE m.id=? AND m.is_active AND (m.provider_id IS NULL OR p.is_active)",[mid])?,"未找到已启用的兼容模型")?;
    let format = wire
        .select(
            selected["api_format"].as_str().unwrap_or_default(),
            selected["base"].as_str().unwrap_or_default(),
        )
        .ok_or_else(|| fail(409, "模型协议或地址与指定的本机接口不一致"))?;
    let prompt = body["prompt"]
        .as_str()
        .ok_or_else(|| fail(422, "请输入消息"))?;
    let budget = selected["context_window"]
        .as_u64()
        .unwrap_or(65536)
        .clamp(1, 256 * 1024) as usize;
    if prompt.len() > budget {
        return Err(fail(413, "消息超过本机模型上下文预算"));
    }
    let stamp = roles::stamp();
    let Some(Start { host, admission, writer, fresh_text }) = start else {
        return Ok(Some(Prepared {
            tools: None,
            value: json!({"id":&key()?[..12],"prompt":prompt,"targets":["chatcoder"],"mode":"relay",
    "resources":null,"created":stamp,"flushing":false}),
            format,
            request: V::Null,
            identity: None,
        }));
    };
    let prefix = format!("local:{rid}:{mid}:");
    let existing = room["contexts"]["chatcoder"]
        .as_str()
        .filter(|s| !fresh_text && s.starts_with(&prefix));
    let ctx = if let Some(s) = existing {
        s.to_owned()
    } else {
        format!("{prefix}{}", key()?)
    };
    let mut history = if existing.is_some() {
        messages(c, rid, &ctx, prompt, budget)?
    } else {
        vec![json!({"role":"user","content":prompt})]
    };
    let system=crate::room_multi::system_prompt(c,spec)?;
    if !system.is_empty() {
        history.insert(0,json!({"role":"system","content":system}));
    }
    let limits = crate::global::limits();
    let mut request = json!({"model":selected["name"],"messages":history,"temperature":limits.temperature,
    "stream":true,"stream_options":{"include_usage":true}});
    if limits.output > 0 {
        request["max_tokens"] = json!(limits.output)
    }
    if spec["effort"].as_str().is_some_and(|s| !s.is_empty()) {
        request["reasoning_effort"] = spec["effort"].clone()
    }
    if tools.is_some() {
        request["tools"] = room_tools::schemas();
    } else if !fresh_text&&format == Format::Chat && std::env::var("CHATCODER_LOCAL_QUESTIONS").as_deref() == Ok("1") {
        request["tools"] = json!([crate::questions::schema()]);
        request["parallel_tool_calls"] = json!(false)
    }
    let mut jobs = json!([{"agent":"chatcoder","model":spec["model"],"model_name":spec["name"],"effort":spec["effort"],
     "state":"queued","stage":"","text":"","thinking":"","tools":[],"plan":[],"files":[],"continued":existing.is_some(),
     "context_id":ctx,"compacted":false,"window":selected["context_window"],"shared":false}]);
    if tools.is_some() { jobs[0]["timeline"] = json!([]); }
    let jobs_text = jobs.to_string();
    // Final authorization inside the real write closure, immediately before the
    // same pair of writes. This is not a commit or dispatch observation.
    if !admission.writing(host)? {
        return Ok(None);
    }
    c.execute("UPDATE collaboration_rooms SET updated=?1,title=CASE WHEN title='' AND NOT EXISTS(SELECT 1 FROM collaboration_rounds WHERE room_id=?2) THEN substr(?3,1,36) ELSE title END WHERE id=?2",
    params![stamp,rid,prompt])?;
    c.execute("INSERT INTO collaboration_rounds(room_id,prompt,jobs,started,running,mode) VALUES(?,?,?,?,1,'relay')",
    params![rid,prompt,jobs_text,stamp])?;
    // The audit insert also changes SQLite's last_insert_rowid; capture the
    // actual relay row ID before minting, and only for a newly generated context.
    let row = c.last_insert_rowid();
    let receipt = if existing.is_none()
        && let Some(owner) = writer
    {
        let issued = FreshStart {
            room: rid,
            round: row,
            started: stamp,
            new_context: &ctx,
            prompt,
            jobs: &jobs,
        };
        with_optional_receipt(c, || room_relay_cold::mint_fresh(c, &owner, issued))?.flatten()
    } else {
        None
    };
    let value = json!({"id":row,"prompt":prompt,"started":stamp,"jobs":jobs,"resources":null,
    "mode":"relay","running":true,"plan":null});
    Ok(Some(Prepared {
        tools,
        value,
        format,
        request,
        identity: Some(RoundIdentity {
            room: rid,
            row,
            started: stamp,
            jobs_text,
            receipt,
            context_write: if fresh_text { ContextWrite::OneShot } else { ContextWrite::ContinueRoom },
        }),
    }))
}
// Same model, project directory and plain-text checks as Send, without a start ticket or worker.
pub(crate) fn probe_workbench(c:&Connection,wire:&Transport,rid:i64)->Result<()>{
    prepare(c,wire,rid,&json!({"targets":["chatcoder"],"mode":"parallel","prompt":"本机纯文本入口核对"}),None)?
        .map(|_|()).ok_or_else(||fail(409,"当前房间未通过本机普通工作台检查"))
}

async fn begin(app: &App, rid: i64, body: V) -> Result<Option<(Task, Committed)>> {
    begin_guarded(app,rid,body,None).await
}
async fn begin_guarded(app: &App, rid: i64, body: V, workbench:Option<crate::rooms::workbench_entry::Binding>) -> Result<Option<(Task, Committed)>> {
    let Some(mut admission) = app.native_relay.reserve(&app.supervisor)? else {
        return Ok(None);
    };
    let slot = app.rooms.slot()?;
    let permit = app
        .engine
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| fail(429, "本机模型并发已满"))?;
    let wire = app.engine.wire.clone();
    let host = app.supervisor.clone();
    let writer = app.native_relay_owner;
    let started = app
        .db
        .run_then(
            true,
            move |c| {
                if let Some(bound)=&workbench { bound.verify(c)?; }
                let start = Start { host: &host, admission: &mut admission, writer, fresh_text:workbench.is_some() };
                let Some(mut job) = prepare(c, &wire, rid, &body, Some(start))? else {
                    return Ok(None);
                };
                let identity = job
                    .identity
                    .take()
                    .ok_or_else(|| fail(500, "协作请求意外中断"))?;
                Ok(Some((job, identity, admission)))
            },
            |start| start.map(|(job, identity, ticket)| (job, identity, ticket.committed())),
        )
        .await?;
    let Some((job, identity, committed)) = started else {
        return Ok(None);
    };
    // Committed work keeps its existing live and worker handoff, even if the host closed meanwhile.
    let active = Active::new(app.hub.clone(), rid, job.value);
    app.rooms.launch(active.clone());
    app.hub
        .notify(&format!("r{rid}"), "round.snapshot", &active.current());
    crate::room_live::notify(&app.hub, rid);
    Ok(Some((
        Task {
            tools: job.tools,
            active,
            identity: Arc::new(identity),
            request: job.request,
            format: job.format,
            slot,
            permit,
        },
        committed,
    )))
}
fn save(
    c: &Connection,
    initial: &RoundIdentity,
    jobs: &V,
    writer: Option<WriterIdentity>,
) -> Result<()> {
    if c.execute(
        "UPDATE collaboration_rounds SET jobs=?1, running=0 WHERE room_id=?2 AND id=?3 AND running=1
         AND started=?4 AND mode='relay' AND jobs COLLATE BINARY=?5",
        params![jobs, initial.room, initial.row, initial.started, initial.jobs_text],
    )? != 1
    {
        return Err(fail(409, "协作轮次已变更"));
    }
    // 一次性工作台的回执只属于本轮；完成/失败/回退都不能把普通续聊切到这条分支。
    if initial.context_write==ContextWrite::ContinueRoom && jobs[0]["state"] == "done" {
        c.execute("UPDATE collaboration_rooms SET contexts=json_set(coalesce(contexts,'{}'),'$.chatcoder',?1),updated=?2 WHERE id=?3",
       params![jobs[0]["context_id"].as_str(),roles::stamp(),initial.room])?;
    }
    if let (Some(receipt), Some(owner)) = (&initial.receipt, writer) {
        // Only the actual writer can consume this private receipt. A non-match
        // or rolled-back optional operation cannot spoil the normal result.
        let _ = with_optional_receipt(c, || {
            room_relay_cold::consume_after_terminal(c, &owner, receipt, jobs)
        })?;
    }
    Ok(())
}

async fn persist(
    app: &App,
    identity: Arc<RoundIdentity>,
    jobs: V,
    round: Round,
    commit: Commit,
) -> Result<()> {
    let writer = app.native_relay_owner;
    app.db
        .run_then(
            true,
            move |c| save(c, &identity, &jobs, writer),
            move |()| round.committed(commit),
        )
        .await
}

enum End {
    Done,
    ManualStop,
    HostClosing,
    ModelError(Fault),
}

async fn run(app: App, mut task: Task, worker: Worker, mut round: Round) {
    loop {
        let active = task.active;
        let rid = active.rid;
        let row = active.row;
        let mut abort = active.running();
        let mut closing = app.supervisor.subscribe();
        let feed = Feed {
            room: Some(active.clone()),
            hub: app.hub.clone(),
            session: 0,
            agent: 0,
            started: Instant::now(),
        };
        let mut reply = Reply::start(task.format);
        let outcome = if app.supervisor.is_closing() {
            End::HostClosing
        } else {
            active.start();
            if *abort.borrow() {
                End::ManualStop
            } else {
                tokio::select! {
                    biased;
                    _=abort.changed()=>End::ManualStop,
                    _=closing.wait_for(|v| *v)=>End::HostClosing,
                    outcome=async {
                        if let Some(mut ctx) = task.tools {
                            ctx.tid = row;
                            let mut polled = false;
                            crate::agent_loop::drive_agent(&app,&app.engine.wire,&ctx,task.request,
                                &mut reply,&feed,row,task.permit,&active.running(),&mut polled,0,Vec::new(),0).await
                        } else {
                            crate::questions::drive_relay(&app,&app.engine.wire,task.request,&mut reply,&feed,row,task.permit).await
                        }
                    }=>match outcome {
                        Ok(DriveEnd::Complete) => End::Done,
                        Ok(DriveEnd::HostClosing) => End::HostClosing,
                        Err(err) => End::ModelError(err),
                    },
                }
            }
        };
        if matches!(&outcome, End::HostClosing) {
            // Do not let finalize's tool-result update re-enter the live generating stage.
            active.quiesce_for_host_close();
        }
        reply.dialogue.finalize(&feed, row, &mut reply.usage);
        let _guard = app.rooms.guard(rid).await;
        let outcome = match outcome {
            End::HostClosing => End::HostClosing,
            _ if *abort.borrow() => End::ManualStop,
            other => other,
        };
        let host_closing = matches!(&outcome, End::HostClosing);
        let stopped = matches!(&outcome, End::ManualStop);
        let jobs = match outcome {
            End::HostClosing | End::ManualStop => active.finish("stopped", None),
            End::ModelError(err) => active.finish("failed", err.1["message"].as_str()),
            End::Done => active.finish("done", None),
        };
        let saved = persist(
            &app, task.identity.clone(), jobs, round.clone(), Commit::Primary,
        ).await;
        if saved.is_err() {
            let jobs = active.finish("failed", Some("保存协作结果失败，请检查数据库"));
            let _ = persist(
                &app, task.identity.clone(), jobs, round.clone(), Commit::Fallback,
            ).await;
        }
        // Live cleanup/events keep their existing semantics; they do not certify a DB result.
        app.rooms.remove(rid);
        active.final_event();
        drop(task.slot);
        let accounted = worker.finish_round(&round);
        if !accounted || saved.is_err() || host_closing || app.supervisor.is_closing() {
            break;
        }
        let Some(next) = app.rooms.first(rid, stopped) else {
            break;
        };
        let id = next["id"].as_str().unwrap().to_owned();
        if next.get("queued_revision").is_some(){
            // plan-ui07-1 单成员接力期间切到编排，队列交给对应执行器，失败保留原条目。
            match crate::room_multi::dispatch(&app,next,rid).await {
                Ok(_)=>{let _=app.rooms.discard(rid,&app.hub,&id);}
                Err(err)=>{
                    let _=clear(&app,rid,None);
                    app.hub.notify(&format!("r{rid}"),"room.queue_error",
                        &json!({"room_id":rid,"item_id":id,"message":err.1["message"]}));
                }
            }
            break;
        }
        let next = begin(&app, rid, next).await.and_then(|next| {
            next.map(|(next, committed)| {
                // Internal handoff has no public event. If it fails, keep the selected item.
                let round = worker.attach_next(committed)?;
                let _ = app.rooms.discard(rid, &app.hub, &id);
                Ok((next, round))
            })
            .transpose()
        });
        match next {
            Ok(Some((next, next_round))) => {
                task = next;
                round = next_round;
            }
            Ok(None) => break,
            Err(err) => {
                if app.supervisor.is_closing() {
                    break;
                }
                let _ = clear(&app, rid, None);
                app.hub.notify(
                    &format!("r{rid}"),
                    "room.queue_error",
                    &json!({"room_id":rid,"item_id":id,"message":err.1["message"]}),
                );
                break;
            }
        }
    }
}
pub(crate) fn clear(app: &App, rid: i64, chosen: Option<&str>) -> Result<bool> {
    app.rooms.change(rid, &app.hub, |q| {
        let mut changed = false;
        for item in q {
            let flush = chosen.is_some_and(|key| item["id"] == key);
            if item["flushing"] != flush {
                item["flushing"] = json!(flush);
                changed = true
            }
        }
        Ok(changed)
    })
}
fn check(i: &Input) -> Result<()> {
    i.required("prompt")?;
    roles::field(i, "prompt", 1, 40000)?;
    for name in [
        "targets",
        "attachments",
        "project_paths",
        "session_refs",
        "extensions",
    ] {
        if let Some(v) = i.body.get(name)
            && !v.is_array()
        {
            return Err(invalid("body", name, "list_type", v.clone()));
        }
    }
    Ok(())
}
async fn dispatch(app: App, i: Input, rid: i64) -> Result {
    let _guard = app.rooms.guard(rid).await;
    let workbench = crate::rooms::workbench_entry::for_send(&app,&i,rid)?;
    let current = app.rooms.get(rid);
    if i.route.ends_with("/stop") {
        let id = i.int("round_id")?;
        if let Some(active) = current
            && id.is_none_or(|n| n == active.row)
        {
            clear(&app, rid, None)?;
            active.stop()
        }
        return Ok(json!(true));
    }
    if i.route.ends_with("/answer") {
        let key = i.required("id")?;
        let approved = i
            .boolean("approved")?
            .ok_or_else(|| invalid("body", "approved", "missing", i.body.clone()))?;
        return current.ok_or_else(|| fail(409, "本轮已结束"))?.answer_with_local_admission(
            key,
            approved,
            &i.body["answers"],
            || admit(&app.supervisor),
        );
    }
    let item = i.ids.get("item_id").map(String::as_str);
    let body = if let Some(key) = item {
        if i.method == "DELETE" {
            let removed = app.rooms.discard(rid, &app.hub, key)?;
            return Ok(json!({"removed":removed,"queue":app.rooms.list(rid)}));
        }
        let message = app
            .rooms
            .list(rid)
            .into_iter()
            .find(|it| it["id"] == key)
            .ok_or_else(|| fail(404, "排队消息不存在或已发送"))?;
        if let Some(active) = current {
            if active.is_local_relay() {
                admit(&app.supervisor)?;
            }
            clear(&app, rid, Some(key))?;
            active.stop();
            return Ok(json!({"started":false,"flushing":true,"queue":app.rooms.list(rid)}));
        }
        message
    } else {
        check(&i)?;
        if i.body.get("project_read").is_some() && (!i.route.ends_with("/send") || current.is_some()) {
            return Err(fail(409, "只读项目授权仅用于本轮直接发送"));
        }
        if current.is_some() {
            if i.route.ends_with("/send") {
                return Err(fail(409, "本轮仍在执行"));
            }
            let wire = app.engine.wire.clone();
            let dispatch_team=current.as_ref().is_some_and(|a|a.current()["jobs"][0]["dispatch"]=="team-v1");
            let message = app
                .db
                .run(false, move |c| {
                    if dispatch_team || crate::room_multi::can_handle_multi(c,&wire,rid,&i.body) {
                        return crate::room_multi::queued(c,&wire,rid,&i.body);
                    }
                    prepare(c,&wire,rid,&i.body,None)?.map(|v|v.value)
                        .ok_or_else(||fail(500,"协作队列准备未返回"))
                }).await?;
            admit(&app.supervisor)?;
            return app.rooms.push(rid, &app.hub, message);
        }
        i.body
    };
    if workbench.is_none() && current.is_none()
        && (i.route.ends_with("/send") || i.route.ends_with("/queue") || item.is_some())
    {
        let wire = app.engine.wire.clone();
        let probe_body = body.clone();
        let use_multi = app
            .db
            .run(false, move |c| {
                Ok(crate::room_multi::can_handle_multi(c, &wire, rid, &probe_body))
            })
            .await
            .unwrap_or(false);
        if use_multi || body.get("queued_revision").is_some() {
            let snap = crate::room_multi::dispatch(&app, body, rid).await?;
            if let Some(key) = item {
                app.rooms.discard(rid, &app.hub, key)?;
                return Ok(json!({"started":true,"round":snap,"queue":app.rooms.list(rid)}));
            }
            if i.route.ends_with("/queue") {
                return Ok(json!({"queued":false,"round":snap,"queue":app.rooms.list(rid)}));
            }
            return Ok(snap);
        }
    }
    if body.get("queued_revision").is_some() || body.get("provider_revision").is_some() {
        return Err(fail(409,"排队后模型通道已变化，请重新确认"));
    }
    let (task, committed) = begin_guarded(&app, rid, body, workbench).await?.ok_or_else(closed)?;
    let snap = task.active.current();
    if let Some(key) = item {
        app.rooms.discard(rid, &app.hub, key)?;
    }
    let running_app = app.clone();
    committed.spawn(move |worker, round| run(running_app, task, worker, round))?;
    if i.route.ends_with("/queue") {
        return Ok(json!({"queued":false,"round":snap,"queue":app.rooms.list(rid)}));
    }
    if item.is_some() {
        return Ok(json!({"started":true,"round":snap,"queue":app.rooms.list(rid)}));
    }
    Ok(snap)
}
pub async fn handle(app: &App, i: Input) -> Result {
    let n = i.id("room_id")?;
    // 断开 HTTP 不得在数据库提交和异步任务接管之间留下孤立 running 记录。
    tokio::spawn(dispatch(app.clone(), i, n))
        .await
        .map_err(|_| fail(500, "协作请求意外中断"))?
}
