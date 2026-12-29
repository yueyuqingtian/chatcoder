//! 仅重试显式授权的本地只读文本步骤，不转发凭证，不继承文件/命令权限。
//! 活动登记与 SQLite 的操作以同一短锁串行化，网络请求永不占有锁或数据库连接。
use crate::{
    App, generation, global,
    input::Input,
    store::*,
    supervisor::Supervisor,
    workflow_ctrl::{SessionStopTally, StopItem},
    wire::{Feed, Reply, Transport},
    workflow_model::{Model, model},
};
use std::{collections::HashMap, sync::Arc, time::Instant};
use tokio::sync::{Mutex, OwnedSemaphorePermit, watch};

#[path = "step_retry_lifecycle.rs"]
mod lifecycle;
use lifecycle::{Admission, Attempt, Terminal};
pub(crate) use lifecycle::{Drain as WorkerDrain, Runtime as WorkerLifecycle};

const HOST_STOPPED: &str = "服务中断，未自动重发，请手动重试";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Key {
    sid: i64,
    tid: i64,
    task: i64,
    aid: i64,
}
#[derive(Default, Clone)]
pub struct Registry(Arc<Mutex<HashMap<i64, Active>>>, WorkerLifecycle);
impl Registry {
    pub(crate) fn worker_lifecycle(&self) -> WorkerLifecycle {
        self.1.clone()
    }
}
struct Active {
    key: Key,
    stop: watch::Sender<bool>,
    attempt: Attempt,
}
struct Job {
    key: Key,
    model: Model,
    request: V,
    name: String,
}
fn enabled() -> bool {
    std::env::var("CHATCODER_LOCAL_STEP_RETRY").as_deref() == Ok("1")
}
fn stale() -> Fault {
    fail(409, "该步骤状态已变化，请刷新后再试")
}
fn unsupported() -> Fault {
    fail(409, "本机只支持授权的只读纯文本重试，原步骤未更改")
}

fn claim(
    c: &Connection,
    tid: i64,
    task: i64,
    wire: &Transport,
    admission: &mut Admission,
    supervisor: &Supervisor,
) -> Result<Job> {
    let row=single(rows(c,"SELECT t.session_id AS sid,t.status,t.agent_id,t.title,t.description,t.depends_on AS \"deps#json\",
        s.status AS session_status,p.archived,u.inherited,u.id AS parent_id,
        a.id AS original,a.kind,a.status AS state,a.subagent_mode,a.model_id AS old_model,a.name,
        a.workflow_node_id,a.checkpoint_json IS NOT NULL AS checkpoint
        FROM tasks t LEFT JOIN turns u ON u.id=t.turn_id AND u.session_id=t.session_id
        LEFT JOIN sessions s ON s.id=t.session_id LEFT JOIN projects p ON p.id=s.project_id
        LEFT JOIN agents a ON a.id=t.agent_id AND a.session_id=t.session_id AND a.turn_id=t.turn_id
        WHERE t.id=? AND t.turn_id=? AND t.kind='step'",[task,tid])?,"步骤不存在")?;
    if !matches!(row["status"].as_str(), Some("failed" | "cancelled")) {
        return Err(fail(409, "仅失败或已取消的步骤可重试"));
    }
    if !enabled()
        || row["parent_id"] != tid
        || row["inherited"] != 0
        || row["archived"] != 0
        || row["session_status"] == "archived"
        || row["kind"] != "sub"
        || row["subagent_mode"] != "readonly"
        || !row["workflow_node_id"].is_null()
        || !matches!(
            row["state"].as_str(),
            Some("failed" | "cancelled" | "terminated")
        )
        || row["checkpoint"] != 0
        || (!row["deps"].is_null() && row["deps"] != json!([]))
    {
        return Err(unsupported());
    }
    let sid = row["sid"].as_i64().ok_or_else(unsupported)?;
    let m = model(c, sid, wire)?;
    if !row["old_model"].is_null() && row["old_model"] != m.id {
        return Err(unsupported());
    }
    let name = row["name"]
        .as_str()
        .unwrap_or("只读重试")
        .chars()
        .take(80)
        .collect::<String>();
    let desc = row["description"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or(row["title"].as_str())
        .ok_or_else(unsupported)?;
    if desc.trim().is_empty() || desc.len() > 32768 {
        return Err(unsupported());
    }
    let limits = global::limits();
    let max = if limits.output > 0 {
        limits.output.min(8192)
    } else {
        8192
    };
    let request = json!({"model":m.name,"stream":true,"stream_options":{"include_usage":true},
    "temperature":limits.temperature,"max_tokens":max,"messages":[
        {"role":"system","content":"只读文本审阅。仅依据给出的任务资料回答；你无法访问任何工具、目录或网络。不要声称已运行或修改文件。"},
        {"role":"user","content":desc}
    ]});
    if request.to_string().len() > m.limit {
        return Err(fail(413, "步骤超过可用输入预算"));
    }
    // The earlier write-closure check does not authorize a delayed first mutation.
    admission.writing(supervisor)?;
    c.execute("INSERT INTO agents(kind,name,model_id,session_id,turn_id,subagent_mode,status) VALUES('sub',?,?,?,?,'readonly','running')",
        params![name,m.id,sid,tid])?;
    let aid = c.last_insert_rowid();
    if c.execute(
        "UPDATE tasks SET status='running',agent_id=?,note=NULL,updated_at=CURRENT_TIMESTAMP
      WHERE id=? AND session_id=? AND turn_id=? AND status IN ('failed','cancelled')",
        [aid, task, sid, tid],
    )? != 1
    {
        return Err(stale());
    }
    c.execute("INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'native.step.claim',?)",
        params![sid,tid,json!({"agent_id":aid,"task_id":task})])?;
    Ok(Job {
        key: Key {
            sid,
            tid,
            task,
            aid,
        },
        model: m,
        request,
        name,
    })
}

fn settle(c: &Connection, key: Key, status: &str, note: &str) -> Result<()> {
    let Key {
        sid,
        aid,
        tid,
        task,
    } = key;
    if c.execute("UPDATE tasks SET status=?,note=?,updated_at=CURRENT_TIMESTAMP
           WHERE id=? AND session_id=? AND turn_id=? AND agent_id=? AND kind='step' AND status='running'",
           params![status,note,task,sid,tid,aid])?!=1{return Err(stale());}
    let state = if status == "cancelled" {
        "terminated"
    } else {
        status
    };
    if c.execute("UPDATE agents SET status=? WHERE id=? AND session_id=? AND turn_id=? AND status='running' AND kind='sub'",
           params![state,aid,sid,tid])?!=1{return Err(stale());}
    Ok(())
}
pub async fn recover(app: &App) -> Result<()> {
    if !enabled() || !app.db.writable() {
        return Ok(());
    }
    app.db.run(true,|c|{
        let mut stmt=c.prepare("SELECT t.session_id,t.turn_id,t.id,t.agent_id FROM tasks t JOIN agents a ON a.id=t.agent_id
          WHERE t.status='running' AND t.kind='step' AND a.status='running' AND a.kind='sub' AND a.workflow_node_id IS NULL
          AND a.session_id=t.session_id AND a.turn_id=t.turn_id AND EXISTS(SELECT 1 FROM audit_logs l WHERE l.session_id=t.session_id
             AND l.turn_id=t.turn_id AND l.action='native.step.claim'
             AND CASE WHEN json_valid(l.detail) THEN
               json_extract(l.detail,'$.agent_id')=a.id AND json_extract(l.detail,'$.task_id')=t.id
             ELSE 0 END)")?;
        let keys=stmt.query_map([],|r|Ok(Key{sid:r.get(0)?,tid:r.get(1)?,task:r.get(2)?,aid:r.get(3)?}))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for key in keys{settle(c,key,"cancelled",HOST_STOPPED)?;}
        Ok(())
    }).await
}
fn notify(hub: &crate::ws::Hub, key: Key, status: &str, note: &str) {
    hub.publish(
        key.sid,
        "task.updated",
        json!({"task_id":key.task,"turn_id":key.tid,"status":status,"note":note}),
    );
    hub.publish(
        key.sid,
        "agent.finished",
        json!({"agent_id":key.aid,"task_id":key.task,"turn_id":key.tid,"status":status}),
    );
}
fn save(
    c: &Connection,
    job: Job,
    reply: Result<Reply>,
    elapsed: i64,
) -> Result<(&'static str, String, Option<V>)> {
    let key = job.key;
    let Ok(reply) = reply else {
        settle(c, key, "failed", "模型调用未完成，请重试")?;
        return Ok(("failed", "模型调用未完成，请重试".into(), None));
    };
    if reply.text.trim().is_empty() || reply.text.len() > 64 * 1024 {
        settle(c, key, "failed", "返回不是受支持的文本")?;
        return Ok(("failed", "返回不是受支持的文本".into(), None));
    }
    let note = reply.text.chars().take(300).collect::<String>();
    settle(c, key, "done", &note)?;
    let prompt = reply.usage["prompt_tokens"]
        .as_i64()
        .unwrap_or_default()
        .clamp(0, 1_000_000_000);
    let completion = reply.usage["completion_tokens"]
        .as_i64()
        .unwrap_or_default()
        .clamp(0, 1_000_000_000);
    let tokens = prompt + completion;
    if reply.usage.is_object() {
        c.execute("INSERT INTO usage_records(session_id,turn_id,agent_id,model_id,model_name,provider_name,prompt_tokens,completion_tokens,
            usage_source,first_token_ms,gen_ms) VALUES(?,?,?,?,?,?,?,?,'api',?,?)",
              params![key.sid,key.tid,key.aid,job.model.id,job.model.name,job.model.provider,prompt,completion,
              reply.first,reply.first.map(|j|(elapsed-j).max(1))])?;
        c.execute(
            "UPDATE tasks SET token_usage=token_usage+? WHERE id=?",
            [tokens, key.task],
        )?;
    }
    c.execute("INSERT INTO messages(session_id,turn_id,thread_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
       VALUES(?,?,?,'agent',?,'text',?,?,0)",params![key.sid,key.tid,key.aid,key.aid,json!({"text":reply.text}),tokens])?;
    let message = generation::message(c, c.last_insert_rowid())?;
    c.execute(
        "UPDATE sessions SET message_revision=message_revision+1 WHERE id=?",
        [key.sid],
    )?;
    Ok(("done", note, Some(message)))
}

async fn run(
    app: App,
    job: Job,
    mut stop: watch::Receiver<bool>,
    _slot: OwnedSemaphorePermit,
    attempt: Attempt,
) {
    let key = job.key;
    let feed = Feed {
        room: None,
        hub: Default::default(),
        session: key.sid,
        agent: key.aid,
        started: Instant::now(),
    };
    let mut answer = Reply::start(job.model.format);
    let mut closing = app.supervisor.subscribe();
    let incoming = tokio::select! {
        biased;
        _=stop.changed()=>return,
        // A new subscriber also sees a shutdown that preceded task registration.
        _=closing.wait_for(|closed| *closed)=>None,
        reply=async {
            // The atomic gate closes before the watch broadcast; don't dispatch in that gap.
            if app.supervisor.is_closing() {
                None
            } else {
                Some(app.engine.wire.send(&job.request,&mut answer,&feed).await)
            }
        }=>reply,
    };
    let elapsed = feed.started.elapsed().as_millis() as i64;
    let mut active = app.steps.0.lock().await;
    if active.get(&key.aid).is_none_or(|entry| entry.key != key || !entry.attempt.same(&attempt)) {
        return;
    }
    let Some(incoming) = incoming else {
        // Only settle the exact claim we still own. This says nothing about upstream delivery.
        let cancelled = app.db.run_then(
            true,
            move |c| settle(c, key, "cancelled", HOST_STOPPED),
            move |()| attempt.committed(Terminal::Host),
        ).await;
        active.remove(&key.aid);
        if cancelled.is_ok() {
            notify(&app.hub, key, "cancelled", HOST_STOPPED);
        }
        return;
    };
    let result = incoming.map(|_| answer);
    let primary = attempt.clone();
    let output = app
        .db
        .run_then(
            true,
            move |c| save(c, job, result, elapsed),
            move |saved| {
                primary.committed(if saved.0 == "done" { Terminal::PrimaryDone } else { Terminal::PrimaryFailed });
                saved
            },
        )
        .await;
    active.remove(&key.aid);
    match output {
        Ok((status, note, message)) => {
            if let Some(msg) = message {
                app.hub
                    .publish(key.sid, "message.created", json!({"msg":msg}));
            }
            notify(&app.hub, key, status, &note);
        }
        Err(_) => {
            let note = "保存失败，请手动重试";
            if app
                .db
                .run_then(
                    true,
                    move |c| settle(c, key, "failed", note),
                    move |()| attempt.committed(Terminal::Fallback),
                )
                .await
                .is_ok()
            {
                notify(&app.hub, key, "failed", note);
            }
        }
    }
}

async fn retry(app: &App, tid: i64, task: i64) -> Result {
    let mut active = app.steps.0.lock().await;
    if app.supervisor.is_closing() {
        return Err(fail(503, "工作台正在关闭"));
    }
    if active.len() >= global::limits().cap as usize {
        return Err(fail(429, "已达子代理并发上限"));
    }
    let permit = app
        .engine
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| fail(429, "本机模型繁忙"))?;
    let mut admission = app.steps.1.reserve(&app.supervisor)?;
    let wire = app.engine.wire.clone();
    let supervisor = app.supervisor.clone();
    let (job, committed) = app
        .db
        .run_then(true, move |c| {
            // The host could close while this action is queued for the write lease.
            if supervisor.is_closing() {
                return Err(fail(503, "工作台正在关闭"));
            }
            let job = claim(c, tid, task, &wire, &mut admission, &supervisor)?;
            Ok((job, admission))
        }, |(job, admission)| (job, admission.committed()))
        .await?;
    let key = job.key;
    let attempt = committed.attempt();
    let (tx, rx) = watch::channel(false);
    active.insert(key.aid, Active { key, stop: tx, attempt: attempt.clone() });
    app.hub.publish(
        key.sid,
        "task.updated",
        json!({"task_id":task,"turn_id":tid,"status":"running"}),
    );
    app.hub.publish(
        key.sid,
        "agent.started",
        json!({"agent_id":key.aid,"kind":"sub","name":job.name,"turn_id":tid,
        "task_id":task,"subagent_mode":"readonly"}),
    );
    committed.spawn(run(app.clone(), job, rx, permit, attempt));
    Ok(json!({"ok":true}))
}

async fn cancel(app: &App, sid: i64, aid: Option<i64>) -> Result<usize> {
    let mut active = app.steps.0.lock().await;
    let selected = active
        .values()
        .filter(|v| v.key.sid == sid && aid.is_none_or(|a| a == v.key.aid))
        .map(|v| (v.key, v.attempt.clone()))
        .collect::<Vec<_>>();
    if selected.is_empty() {
        return Ok(0);
    }
    let keys = selected.iter().map(|(key, _)| *key).collect::<Vec<_>>();
    let list = keys.clone();
    app.db
        .run_then(true, move |c| {
            for key in list {
                settle(c, key, "cancelled", "已手动终止子代理")?;
            }
            Ok(())
        }, move |()| {
            // Only the successful, entire original batch may mark selected attempts.
            for (_, attempt) in selected {
                attempt.committed(Terminal::Manual);
            }
        })
        .await?;
    for &key in &keys {
        if let Some(a) = active.remove(&key.aid) {
            let _ = a.stop.send(true);
        }
        notify(&app.hub, key, "cancelled", "已手动终止子代理");
    }
    Ok(keys.len())
}
pub async fn stop(app: &App, sid: i64) -> Result<usize> {
    let app = app.clone();
    tokio::spawn(async move { cancel(&app, sid, None).await })
        .await
        .map_err(|_| fail(500, "停止步骤中断"))?
}
#[cfg(feature="concentrated-session-stop-preview")]
#[path="step_session_stop_native.rs"]
pub(crate) mod native_stop;

/// The initial runtime attempt and its key, not the recyclable task/agent id.
pub(crate) struct SessionStopSelection(Vec<(Key, Attempt)>);
impl SessionStopSelection {
    pub(crate) fn len(&self) -> usize {
        self.0.len()
    }
}

pub(crate) async fn session_stop_selection(steps: &Registry, sid: i64) -> SessionStopSelection {
    let mut selection = {
        let active = steps.0.lock().await;
        active.values().filter(|live| live.key.sid == sid)
            .map(|live| (live.key, live.attempt.clone())).collect::<Vec<_>>()
    };
    selection.sort_unstable_by_key(|(key, _)| (key.tid, key.task, key.aid));
    SessionStopSelection(selection)
}

async fn cancel_selected(
    steps: &Registry, db: &Db, hub: &crate::ws::Hub, key: Key, attempt: Attempt, version: i64,
) -> Result<StopItem<bool>> {
    let mut active = steps.0.lock().await;
    if active.get(&key.aid).is_none_or(|live| live.key != key || !live.attempt.same(&attempt)) {
        return Ok(StopItem::Done(false));
    }
    let effect = db.run_then(true, move |c| {
        if writer_data_version(c)? != version {
            return Ok(StopItem::SnapshotInvalid(stale()));
        }
        let exact = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM tasks t
             JOIN agents a ON a.id=t.agent_id AND a.session_id=t.session_id AND a.turn_id=t.turn_id
             JOIN turns u ON u.id=t.turn_id AND u.session_id=t.session_id
             JOIN sessions s ON s.id=t.session_id
             WHERE t.id=?1 AND t.session_id=?2 AND t.turn_id=?3 AND t.agent_id=?4
               AND t.kind='step' AND t.status='running' AND a.kind='sub' AND a.status='running'
               AND a.workflow_node_id IS NULL AND NOT u.inherited)",
            [key.task, key.sid, key.tid, key.aid], |r| r.get::<_, bool>(0),
        )?;
        if !exact {
            return Ok(StopItem::Local(stale()));
        }
        settle(c, key, "cancelled", "已手动终止子代理")?;
        Ok(StopItem::Done(()))
    }, move |effect| {
        if matches!(&effect, StopItem::Done(())) {
            attempt.committed(Terminal::Manual);
        }
        effect
    }).await?;
    effect.and_then(|()| {
        if let Some(live) = active.remove(&key.aid) {
            let _ = live.stop.send(true);
        }
        notify(hub, key, "cancelled", "已手动终止子代理");
        Ok(StopItem::Done(true))
    })
}

pub(crate) async fn stop_session_selected(
    steps: &Registry, db: &Db, hub: &crate::ws::Hub, selection: SessionStopSelection, version: i64,
) -> Result<SessionStopTally> {
    let (steps, db, hub) = (steps.clone(), db.clone(), hub.clone());
    // Existing detach limited to this old step phase, not the entire HTTP stop.
    tokio::spawn(async move {
        let mut tally = SessionStopTally::default();
        for (key, attempt) in selection.0 {
            if tally.halted() {
                tally.not_attempted(1);
                continue;
            }
            tally.record(cancel_selected(&steps, &db, &hub, key, attempt, version).await);
        }
        tally
    }).await.map_err(|_| fail(500, "停止步骤中断"))
}

fn heal(c: &Connection, sid: i64, aid: i64) -> Result<bool> {
    let scope=c.query_row("SELECT EXISTS(SELECT 1 FROM agents a WHERE a.id=? AND a.session_id=? AND a.kind='sub'
       AND a.workflow_node_id IS NULL AND NOT EXISTS(SELECT 1 FROM turns u WHERE u.id=a.turn_id AND (u.session_id!=a.session_id OR u.inherited)))",
       [aid,sid],|r|r.get::<_,bool>(0))?;
    if !scope {
        return Ok(false);
    }
    let x = c.execute(
        "UPDATE agents SET status='terminated' WHERE id=? AND session_id=? AND
       status NOT IN ('done','failed','terminated','cancelled','paused')",
        [aid, sid],
    )?;
    let y=c.execute("UPDATE tasks SET status='cancelled',note=coalesce(nullif(note,''),'已手动终止子代理')
        WHERE agent_id=? AND session_id=? AND status IN('proposed','pending','running','in_progress')",[aid,sid])?;
    Ok(x + y > 0)
}
pub async fn handle(app: &App, i: Input) -> Result {
    let app = app.clone();
    // HTTP 调用方中途断开时仍完成本次已承诺的状态迁移，避免“running 无任务”。
    tokio::spawn(async move {
        if i.route.ends_with("/retry") {
            return retry(&app, i.id("turn_id")?, i.id("task_id")?).await;
        }
        let sid = i.id("session_id")?;
        let aid = i.id("agent_id")?;
        if cancel(&app, sid, Some(aid)).await? > 0 {
            return Ok(json!({"result":"cancelled","healed":false}));
        }
        let healed = app.db.run(true, move |c| heal(c, sid, aid)).await?;
        Ok(json!({"result":"not_found","healed":healed}))
    })
    .await
    .map_err(|_| fail(500, "步骤操作中断"))?
}
