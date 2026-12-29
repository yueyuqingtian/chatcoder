//! 符号状态与较慢的提取、检索独立：不占用主库连接等待解析、进程、网络或文件锁。
use crate::{
    input::{Input, invalid},
    kernel::{AsyncDomain, AsyncHost},
    store::*,
    symbol_worker as worker,
    ws::Hub,
};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{Semaphore, oneshot, watch},
    time::{Instant, timeout},
};

pub(crate) mod session_jobs;
mod lifecycle;
mod managed_job;
use lifecycle::{Kind, Lifecycle, WorkerProof};
use managed_job::{ChildJob, USER_STOP};
use session_jobs::{Owner, SessionOwner};

const ROUTES: crate::kernel::Routes = &[
    ("GET", "/api/symbol-index/workspaces"),
    ("GET", "/api/symbol-index/search"),
    ("GET", "/api/symbol-index/outline"),
    ("POST", "/api/symbol-index/enable"),
    ("POST", "/api/symbol-index/disable"),
    ("POST", "/api/symbol-index/rebuild"),
    ("GET", "/api/diagnostics/symbol-index"),
    ("POST", "/api/diagnostics/symbol-index/rebuild"),
];
pub const PLUGIN: AsyncDomain = AsyncDomain {
    id: "symbol_index", requires: &["workspace"], routes: ROUTES, handle: request,
};

// Only this domain owns these receipts. JOBS remains the session/workspace view;
// removing a workspace entry does not release its ownership of a live worker.
static LIFE: LazyLock<Arc<Lifecycle>> = LazyLock::new(|| Arc::new(Lifecycle::new()));
const DRAIN_BUDGET: Duration = Duration::from_secs(6);
pub(crate) struct Runtime(Arc<Lifecycle>);
pub(crate) struct Drain {
    scope: Arc<Lifecycle>,
    started: Instant,
}

pub(crate) fn start_runtime(db: Db, hub: Hub) -> Runtime {
    LIFE.open();
    auto::launch(db, hub);
    Runtime(LIFE.clone())
}

impl Runtime {
    pub(crate) fn begin_shutdown(self) -> Drain {
        let started = Instant::now();
        self.0.close();
        Drain { scope: self.0, started }
    }
}

impl Drain {
    pub(crate) async fn wait(self) -> V {
        self.scope.wait_report_from(self.started, DRAIN_BUDGET).await
    }
}

fn admitting() -> bool {
    LIFE.accepting()
}

fn closed() -> Fault {
    fail(503, "索引服务未开放接收新任务")
}

fn tracked_blocking<T: Send + 'static>(
    scope: &Arc<Lifecycle>,
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<tokio::task::JoinHandle<Result<T>>> {
    let ticket = scope.reserve(Kind::Blocking).ok_or_else(closed)?;
    Ok(tokio::task::spawn_blocking(move || {
        // The ticket lives with the running I/O, not the cancelable HTTP future.
        let outcome = work();
        ticket.finish();
        outcome
    }))
}

#[derive(Copy, Clone)]
enum StopReason { User, Workspace, Shutdown }
#[derive(Copy, Clone)]
struct Exit { code: Option<i32>, requested: bool, confirmed: bool }
struct Job {
    id: u64,
    stop: Option<oneshot::Sender<StopReason>>,
    done: watch::Receiver<Option<Exit>>,
    owner: Option<Owner>,
    spawned: Arc<AtomicBool>,
}
type Active = HashMap<PathBuf, Job>;
static JOBS: LazyLock<Mutex<Active>> = LazyLock::new(Default::default);
static NEXT: AtomicU64 = AtomicU64::new(1);
static WORKERS: Semaphore = Semaphore::const_new(2);
static QUERIES: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(6)));
pub fn info() -> V {
    let n = JOBS.try_lock().ok().map(|jobs| jobs.len());
    json!({"mode":"native-process","active":2-WORKERS.available_permits(),"pending":n.map(|v|v.saturating_sub(2)),"workers":[]})
}
fn lookup(ws: &Path) -> Result<HashMap<String, String>> {
    let mut db = worker::open(ws, true, false)?;
    if db.is_none() {
        db = worker::open(ws, false, false)?;
    }
    let Some(c) = db else {
        return Ok(HashMap::new());
    };
    if !c.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='index_state')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(HashMap::new());
    }
    Ok(
        c.prepare("SELECT key,coalesce(value,'') FROM index_state LIMIT 100")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?,
    )
}
fn state(ws: &Path) -> Result {
    let map = lookup(ws)?;
    let val = |k: &str| map.get(k).map(String::as_str).filter(|v| !v.is_empty());
    let num = |k: &str| val(k).and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
    let enabled = val("enabled") == Some("1");
    let status = val("status").unwrap_or(if enabled { "ready" } else { "off" });
    let busy = matches!(status, "scanning" | "parsing" | "queued");
    Ok(
        json!({"workspace":ws,"enabled":enabled,"status":status,"files":num("files"),"symbols":num("symbols"),
 "last_updated":val("last_updated").and_then(|s|s.parse::<f64>().ok()),"progress":num("progress"),"error":val("error"),
 "files_scanned":if busy{num("files_scanned")}else{0},"files_total":if busy{num("files_total")}else{0}}),
    )
}
fn save(ws: &Path, patch: V, check: Option<u64>) -> Result {
    let previous = if !ws.join(".chatcoder/index_state.db").exists() {
        lookup(ws)?
    } else {
        HashMap::new()
    };
    let mut c = worker::open(ws, true, true)?.ok_or_else(|| fail(409, "索引状态无法写入"))?;
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    for (k, v) in previous {
        tx.execute(
            "INSERT OR IGNORE INTO index_state VALUES(?,?)",
            params![k, v],
        )?;
    }
    if let Some(id) = check {
        let job = tx
            .query_row(
                "SELECT value FROM index_state WHERE key='job_id'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        if job != Some(id.to_string()) {
            return Err(fail(409, "任务已停止"));
        }
    }
    for (k, v) in patch.as_object().unwrap() {
        let s = v
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| v.to_string());
        tx.execute("INSERT INTO index_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![k,s])?;
    }
    tx.commit()?;
    state(ws)
}
pub(crate) fn search_workspace(ws: &Path, q: &str, limit: usize) -> Result<Vec<V>> {
    let Some(c) = worker::open(ws, false, false)? else {
        return Ok(Vec::new());
    };
    let mut items = rows(
        &c,
        "SELECT file_path,kind,name,qualified_name,line_start,line_end,signature,doc FROM symbols
         WHERE (name LIKE ?1 OR qualified_name LIKE ?1) LIMIT 300",
        params![format!("%{q}%")],
    )?;
    let prefix = q.to_lowercase();
    items.sort_by_cached_key(|it| {
        let name = it["name"].as_str().unwrap_or("");
        let rank = if name == q {
            0
        } else if name.to_lowercase().starts_with(&prefix) {
            1
        } else {
            2
        };
        (
            rank,
            name.chars().count(),
            it["file_path"].as_str().unwrap_or("").to_owned(),
        )
    });
    items.truncate(limit.clamp(1, 100));
    Ok(items)
}
fn search(ws: &Path, i: &Input, q: &str) -> Result {
    let limit = i.int("limit")?.unwrap_or(30).clamp(1, 100) as usize;
    let Some(c) = worker::open(ws, false, false)? else {
        return Ok(json!({"hits":[]}));
    };
    let kind = i.query.get("kind").filter(|s| !s.is_empty());
    let file = i
        .query
        .get("file_glob")
        .filter(|s| !s.is_empty())
        .map(|s| s.replace("**", "%").replace('*', "%"));
    let mut items=rows(&c,"SELECT file_path,kind,name,qualified_name,line_start,line_end,signature,doc FROM symbols
  WHERE (name LIKE ?1 OR qualified_name LIKE ?1) AND (?2 IS NULL OR kind=?2) AND (?3 IS NULL OR file_path LIKE ?3) LIMIT 300",
  params![format!("%{q}%"),kind,file])?;
    let prefix = q.to_lowercase();
    items.sort_by_cached_key(|it| {
        let name = it["name"].as_str().unwrap_or("");
        let rank = if name == q {
            0
        } else if name.to_lowercase().starts_with(&prefix) {
            1
        } else {
            2
        };
        (
            rank,
            name.chars().count(),
            it["file_path"].as_str().unwrap_or("").to_owned(),
        )
    });
    items.truncate(limit);
    Ok(json!({"hits":items}))
}
fn outline(ws: &Path, p: &str) -> Result {
    let Some(c) = worker::open(ws, false, false)? else {
        return Ok(json!({"symbols":[]}));
    };
    let items = rows(
        &c,
        "SELECT id,kind,name,qualified_name,line_start,line_end,signature,doc,parent_id FROM symbols WHERE file_path=? OR file_path=? ORDER BY line_start",
        params![p.replace('\\', "/"), p],
    )?;
    Ok(json!({"symbols":items}))
}
fn list(projects: &[(String, String)]) -> Result {
    let mut entries = vec![];
    let mut unreadable = false;
    let mut seen = HashSet::new();
    for (path, name) in projects {
        if path.is_empty() || !seen.insert(path) {
            continue;
        }
        let ws = Path::new(path);
        // One unreadable workspace must not hide the other projects' indexes.
        // An unknown state is not an off row: do not offer activation for it.
        let Ok(mut item) = state(ws) else {
            unreadable = true;
            continue;
        };
        item["name"] = V::from(if name.is_empty() {
            ws.file_name().and_then(|s| s.to_str()).unwrap_or("")
        } else {
            name
        });
        item["exists"] = V::from(ws.is_dir());
        entries.push(item);
    }
    if unreadable && entries.is_empty() {
        return Err(fail(503, "无法读取已登记项目的索引状态"));
    }
    Ok(json!({"workspaces":entries}))
}
async fn event(ws: &Path, id: u64, patch: V, hub: &Hub) -> Result<()> {
    let dir = ws.to_owned();
    let mut v = tracked_blocking(&LIFE, move || save(&dir, patch, Some(id)))?
        .await
        .map_err(|_| fail(500, "索引状态异常"))??;
    v["job_id"] = json!(id.to_string());
    hub.notify("global", "symbol_index.progress", &v);
    Ok(())
}
async fn perform(proc: &mut tokio::process::Child, input: &mut tokio::process::ChildStdin,
                 output:&mut tokio::process::ChildStdout, ws: &Path, id: u64, force: bool, hub: &Hub) -> Result<i32> {
    let broken = |_: std::io::Error| fail(503, "索引进程异常");
    input.write_all(format!("{}\n",json!([ws,force])).as_bytes()).await.map_err(broken)?;
    let mut out = BufReader::new(output).lines();
    let mut ready = None;
    while let Some(v) = timeout(Duration::from_secs(180), out.next_line())
        .await.map_err(|_| fail(504,"索引任务超时"))?.map_err(broken)?
    {
        let patch: V = serde_json::from_str(&v).map_err(|_|fail(502,"索引进度格式错误"))?;
        if patch["status"] == "ready" { ready=Some(patch); break; }
        event(ws,id,patch,hub).await?;
    }
    let status = timeout(Duration::from_secs(5),proc.wait()).await
        .map_err(|_|fail(504,"索引进程未退出"))?.map_err(broken)?;
    if !status.success() {return Err(fail(500,"索引执行失败"));}
    let patch=ready.ok_or_else(||fail(500,"索引构建未完成"))?;
    event(ws,id,patch,hub).await?;
    Ok(status.code().unwrap_or(0))
}

async fn finish_child(
    proc: &mut tokio::process::Child,
    job: Option<&ChildJob>,
    requested: bool,
) -> (Exit, WorkerProof) {
    if let Ok(Some(status)) = proc.try_wait() {
        return (
            Exit { code: status.code(), requested: false, confirmed: true },
            if status.success() { WorkerProof::NaturalExit } else { WorkerProof::OtherExit },
        );
    }
    let accepted = if requested {
        job.is_some_and(ChildJob::cancel)
    } else {
        // Tokio only acts on the Child handle retained from our own spawn.
        proc.start_kill().is_ok()
    };
    match timeout(Duration::from_secs(5), proc.wait()).await {
        Ok(Ok(status)) => (
            Exit { code: status.code(), requested: requested && accepted
                && status.code() == Some(USER_STOP), confirmed: true },
            if accepted { WorkerProof::WaitedAfterCancel }
            else if status.success() { WorkerProof::NaturalExit }
            else { WorkerProof::OtherExit },
        ),
        _ => (
            Exit { code: None, requested: false, confirmed: false },
            WorkerProof::Unconfirmed,
        ),
    }
}

enum WorkerEnd {
    Done(Exit, Option<Fault>),
    Stop(Exit, StopReason),
}
async fn shutdown_requested(close: &mut watch::Receiver<bool>) {
    let _ = close.wait_for(|closed| *closed).await;
}

async fn child(ws: &Path,id: u64,force: bool,hub: &Hub,mut stop: oneshot::Receiver<StopReason>,
    mut close: watch::Receiver<bool>, visible:Option<&(Owner,Db)>, spawned:&AtomicBool,
) -> (WorkerEnd, WorkerProof) {
    let as_error=|e|(
        WorkerEnd::Done(Exit{code:None,requested:false,confirmed:true},Some(e)),
        WorkerProof::NotCreated,
    );
    let queued=|reason| (
        WorkerEnd::Stop(
            Exit{code:None, requested:!matches!(reason,StopReason::Shutdown), confirmed:true},
            reason,
        ),
        WorkerProof::QueuedCancelled,
    );
    let _permit=tokio::select! {
        biased;
        r=&mut stop=>return queued(r.unwrap_or(StopReason::Workspace)),
        _=shutdown_requested(&mut close)=>return queued(StopReason::Shutdown),
        permit=WORKERS.acquire()=>match permit {Ok(p)=>p,Err(_)=>return as_error(fail(503,"索引执行器不可用"))}
    };
    let broken=|_:std::io::Error| fail(503,"索引进程异常");
    let me=match std::env::current_exe(){Ok(path)=>path,Err(e)=>return as_error(broken(e))};
    let mut cmd=Command::new(me);
    cmd.arg("--symbol-worker").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
        .env_clear().kill_on_drop(true);
    for key in ["SystemRoot","TEMP","TMP","CHATCODER_SYMBOL_INDEX_MAX_FILES","CHATCODER_SYMBOL_INDEX_MAX_FILE_BYTES"] {
        if let Some(v)=std::env::var_os(key){cmd.env(key,v);}
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    if let Some((owner,db))=visible {
        let current=owner.checked_reply(db,V::Null).await;
        // User stop on the exact original Job may have arrived while checking
        // the queued owner. Respect that existing ticket before any spawn.
        match stop.try_recv() {
            Ok(reason)=>return queued(reason),
            Err(oneshot::error::TryRecvError::Closed)=>return queued(StopReason::Workspace),
            Err(oneshot::error::TryRecvError::Empty)=>{}
        }
        if let Err(err)=current { return as_error(err); }
        // Worker parameters already pass the existing project resolver.
        if !crate::worktree_guard::local(ws,true){return as_error(fail(403,"工作区不可作为本地索引目标"));}
    }
    // An earlier spawn authorization may race with close. We keep its ticket
    // and check again before feeding work; a real child then needs a real wait.
    if *close.borrow() { return queued(StopReason::Shutdown); }
    let mut proc=match cmd.spawn(){Ok(p)=>p,Err(e)=>return as_error(broken(e))};
    // The child receives no workspace until the kernel has bound it to this application's job.
    let job = if visible.is_some() {
        match ChildJob::bind(&proc) {
            Ok(job)=>Some(job),
            Err(_)=> {
                let (exit, proof)=finish_child(&mut proc,None,false).await;
                return (WorkerEnd::Done(exit,Some(fail(503,"无法建立本机索引进程所有权，未运行索引"))), proof);
            }
        }
    } else {None};
    let Some((mut input,mut output))=proc.stdin.take().zip(proc.stdout.take()) else {
        let (exit, proof)=finish_child(&mut proc,job.as_ref(),false).await;
        return (WorkerEnd::Done(exit,Some(fail(503,"索引管道未建立"))), proof);
    };
    spawned.store(true,Ordering::Release);
    if let Some((owner,db))=visible {
        let mut v=owner.row();
        v["phase"]=json!("process");
        // This is the last registered-project check after creating and binding
        // our child. An absent receipt must not permit the first workspace feed.
        if !owner.publish(db,hub.clone(),"bg.process.started",v).await || owner.live(db).is_err() {
            let reason=match stop.try_recv() {
                Ok(reason)=>Some(reason),
                Err(oneshot::error::TryRecvError::Closed)=>Some(StopReason::Workspace),
                Err(oneshot::error::TryRecvError::Empty) if *close.borrow()=>Some(StopReason::Shutdown),
                Err(oneshot::error::TryRecvError::Empty)=>None,
            };
            let (exit,proof)=finish_child(&mut proc,job.as_ref(),matches!(reason,Some(StopReason::User))).await;
            let end=match reason {
                Some(reason)=>WorkerEnd::Stop(exit,reason),
                None=>WorkerEnd::Done(exit,Some(fail(409,"会话索引归属已变更，未传入工作区"))),
            };
            return (end,proof);
        }
    }
    // No writer/Life gate extends over pipe I/O; already authorized bytes
    // cannot be taken back. Both handles stay alive through exact cancel/wait.
    let r=tokio::select! {
        biased;
        result=stop=>Err(result.unwrap_or(StopReason::Workspace)),
        _=shutdown_requested(&mut close)=>Err(StopReason::Shutdown),
        result=perform(&mut proc,&mut input,&mut output,ws,id,force,hub)=>Ok(result)
    };
    match r {
        Ok(Ok(code))=>(
            WorkerEnd::Done(Exit{code:Some(code),requested:false,confirmed:true},None),
            WorkerProof::NaturalExit,
        ),
        Ok(Err(e))=>{
            let (exit, proof)=finish_child(&mut proc,job.as_ref(),false).await;
            (WorkerEnd::Done(exit,Some(e)), proof)
        }
        Err(reason)=>{
            let (exit, proof)=finish_child(&mut proc,job.as_ref(),matches!(reason,StopReason::User)).await;
            (WorkerEnd::Stop(exit,reason), proof)
        }
    }
}

fn start(ws: PathBuf, force: bool, hub: Hub, rt: tokio::runtime::Handle, auto: bool, visible: Option<(Owner,Db)>) -> Result {
    if let Some((owner,db))=&visible { owner.live(db)?; }
    let owner=visible.as_ref().map(|(owner,_)|owner.clone());
    let mut jobs = JOBS.lock().unwrap();
    if !admitting() { return Err(closed()); }
    if let Some(job)=jobs.get(&ws){
        let owned=match (&owner,&job.owner){(Some(next),Some(prior)) if prior.same_scope(next)=>Some(prior.shell().to_owned()),
            (Some(_),_)=>return Err(fail(409,"工作区已有不属于本会话的索引任务")), _=>None};
        drop(jobs);
        let mut ans=state(&ws)?;
        if let Some(shell)=owned {ans["shell_id"]=json!(shell);}
        return Ok(ans);
    }
    if auto {
        let v=state(&ws)?;
        if v["enabled"]!=true {return Ok(v);}
    }
    if jobs.len()>=32 {return Err(fail(429,"索引队列已满"));}
    // Reserve before the first write, not when a workspace row or task appears.
    let ticket = LIFE.reserve(Kind::Worker).ok_or_else(closed)?;
    let close = LIFE.closing();
    if *close.borrow() {
        ticket.worker_proof(WorkerProof::QueuedCancelled);
        ticket.finish();
        return Err(closed());
    }
    let id=NEXT.fetch_add(1,Ordering::Relaxed);
    let (tx,rx)=oneshot::channel();
    let (signal,done)=watch::channel(None);
    let mut answer=match save(&ws,json!({"status":"indexing","enabled":1,"progress":0,"files_total":0,
        "files_scanned":0,"error":"","job_id":id}),None) {
        Ok(value) => value,
        Err(err) => {
            ticket.worker_proof(WorkerProof::NotCreated);
            ticket.finish();
            return Err(err);
        }
    };
    if let Some(owner)=&owner {
        answer["shell_id"]=json!(owner.shell());
    }
    let spawned=Arc::new(AtomicBool::new(false));
    jobs.insert(ws.clone(),Job{id,stop:Some(tx),done,owner,spawned:spawned.clone()});
    drop(jobs);
    let key = ticket.expecting_task();
    let task = rt.spawn(async move {
        let (result, proof)=child(&ws,id,force,&hub,rx,close,visible.as_ref(),&spawned).await;
        ticket.worker_proof(proof);
        let shutdown_queued = proof == WorkerProof::QueuedCancelled
            && matches!(&result, WorkerEnd::Stop(_, StopReason::Shutdown));
        let (exit,why)=match result {
            WorkerEnd::Done(end,e)=>{
                if let Some(e)=e {let _=event(&ws,id,json!({"status":"error","error":e.1["message"]}),&hub).await;}
                (end,None)
            },
            WorkerEnd::Stop(end,reason)=>{
                if matches!(reason,StopReason::User) {
                    let _=event(&ws,id,json!({"status":if end.confirmed&&end.requested{"stopped"}else{"error"},
                        "error":if end.requested{""}else{"索引没有确认由本次停止请求结束"},"worker_pid":""}),&hub).await;
                }
                (end,if end.requested && matches!(reason,StopReason::User){Some("user")}else{None})
            }
        };
        {
            let mut jobs=JOBS.lock().unwrap();
            let _=signal.send(Some(exit));
            if jobs.get(&ws).is_some_and(|job|job.id==id){jobs.remove(&ws);}
        }
        if let Some((owner,db))=visible {
            let mut row=owner.row();
            row["returncode"]=json!(exit.code);
            row["stopped_by"]=json!(why);
            let created=spawned.load(Ordering::Acquire);
            row["phase"]=json!(if created{"process"}else{"queued"});
            let kind = if shutdown_queued {
                // Cancellation by host shutdown is not a successful user stop.
                "bg.process.cancelled"
            } else {
                match (exit.confirmed,created,exit.requested) {
                    (false,_,_)=>"bg.process.unconfirmed",
                    (true,true,_)=>"bg.process.exited",
                    (true,false,true)=>"bg.process.cancelled",
                    (true,false,false)=>"bg.process.failed",
                }
            };
            let _=owner.publish(&db,hub,kind,row).await;
        }
        ticket.finish();
    });
    key.attach(task);
    Ok(answer)
}
fn same_workspace(a: &Path, b: &Path) -> bool {
    // 兼容 Windows 8.3 短路径（如 YUEYUQ~2）与长路径规范化差异
    a == b || matches!((a.canonicalize(), b.canonicalize()), (Ok(ca), Ok(cb)) if ca == cb)
}
fn stop(ws: &Path) -> Result {
    stop_workspace(&LIFE, &JOBS, ws)
}

fn stop_workspace(scope: &Arc<Lifecycle>, index: &Mutex<Active>, ws: &Path) -> Result {
    let mut jobs=index.lock().unwrap();
    if jobs.get(ws).is_some_and(|job|job.owner.is_some()){
        return Err(fail(409,"请在所属会话的后台任务面板停止索引"))
    }
    // Only the workspace view is removed; the controller still owns its task.
    let ticket = scope.reserve(Kind::Blocking).ok_or_else(closed)?;
    if let Some(mut job)=jobs.remove(ws) {
        if let Some(stop)=job.stop.take() {let _=stop.send(StopReason::Workspace);}
    }
    let result=save(ws,json!({"enabled":0,"status":"off","job_id":""}),None);
    ticket.finish();
    result
}
pub mod auto;
fn dispatch(
    projects: Vec<(String, String)>,
    i: Input,
    hub: Hub,
    rt: tokio::runtime::Handle,
    owner: Option<(Owner,Db)>,
) -> Result {
    if i.route.ends_with("/workspaces") {
        return list(&projects);
    }
    let diagnostic = i.route.starts_with("/api/diagnostics/");
    let query = |k: &str| {
        i.query
            .get(k)
            .map(|s| s.trim())
            .ok_or_else(|| invalid("query", k, "missing", V::Null))
    };
    let workspace = if diagnostic {
        if let Some(p) = i
            .query
            .get("workspace")
            .filter(|s| !s.is_empty())
            .or_else(|| projects.first().map(|v| &v.0))
        {
            p.as_str()
        } else {
            return Ok(if i.method == "GET" {
                json!({"ok":false,"error":"无可用工作区（请传 workspace 或先创建项目）","available":false})
            } else {
                json!({"ok":false,"error":"无可用工作区"})
            });
        }
    } else if i.method == "GET" {
        query("workspace")?
    } else {
        i.required("workspace")?.trim()
    };
    let action = i.route.rsplit('/').next().unwrap();
    let term = match action {
        "search" => query("query")?,
        "outline" => query("path")?,
        _ => "ok",
    };
    if workspace.is_empty() || term.is_empty() {
        return Err(fail(
            400,
            match action {
                "search" => "workspace 与 query 不能为空",
                "outline" => "workspace 与 path 不能为空",
                _ => "workspace 不能为空",
            },
        ));
    }
    let ws = Path::new(workspace);
    if !ws.is_absolute() || !projects.iter().any(|(p, _)| same_workspace(Path::new(p), ws)) {
        return Err(fail(403, "只允许操作已登记的工作区"));
    }
    match action {
        "search" => search(ws, &i, term),
        "outline" => outline(ws, term),
        "disable" => stop(ws),
        "symbol-index" => {
            let mut stats = if let Some(c) = worker::open(ws, false, false)? {
                worker::counts(&c)?
            } else {
                json!({"available":true,"files":0,"symbols":0,"last_updated":null})
            };
            stats["ok"] = V::from(true);
            stats["workspace"] = V::from(workspace);
            Ok(stats)
        }
        _ => {
            if owner.is_some()&&!crate::worktree_guard::local(ws,true) {
                return Err(fail(403,"只允许为本机已登记工程创建索引任务"));
            }
            let update = start(ws.to_owned(), action == "rebuild", hub, rt, false, owner)?;
            if diagnostic {
                return Ok(
                    json!({"ok":true,"workspace":workspace,"submitted":true,"status":update["status"],"message":"重建已提交到后台独立进程"}),
                );
            }
            Ok(update)
        }
    }
}
// plan-20261216-native-qa：只有工作区列表需要所有项目名与排序；其余只核对本次使用的目录。
enum ProjectScope {
    All,
    First,
    Exact(String),
}
impl ProjectScope {
    fn from_input(i: &Input) -> Self {
        if i.route.ends_with("/workspaces") {
            return Self::All;
        }
        if i.route.starts_with("/api/diagnostics/") {
            return i
                .query
                .get("workspace")
                .filter(|s| !s.is_empty())
                .cloned()
                .map_or(Self::First, Self::Exact);
        }
        let raw = if i.method == "GET" {
            i.query.get("workspace").map(String::as_str)
        } else {
            i.body["workspace"].as_str()
        };
        Self::Exact(raw.unwrap_or_default().trim().to_owned())
    }
    fn resolve(self, c: &Connection) -> Result<Vec<(String, String)>> {
        const LIST: &str =
            "SELECT path,name FROM projects WHERE archived=0 ORDER BY pinned DESC,updated_at DESC";
        match self{
            Self::All=>Ok(c.prepare_cached(LIST)?.query_map([],|r|Ok((r.get(0)?,r.get(1)?)))?.collect::<rusqlite::Result<_>>()?),
            Self::First=>Ok(c.prepare_cached("SELECT path FROM projects WHERE archived=0 ORDER BY pinned DESC,updated_at DESC LIMIT 1")?.query_row([],|r|Ok((r.get(0)?,String::new()))).optional()?.into_iter().collect()),
            Self::Exact(wanted)=>{
                let ws=Path::new(&wanted);
                if !ws.is_absolute(){return Ok(Vec::new());}
                // projects.path 是唯一键；常规调用无需扫描或排序全表。
                let exact=c.prepare_cached("SELECT path FROM projects WHERE path=?1 AND archived=0")?
                    .query_row([&wanted],|r|r.get::<_,String>(0)).optional()?;
                if let Some(key)=exact{return Ok(vec![(key,String::new())]);}
                // 保留 Path 的分隔符和末尾斜线语义，未命中时也不占用全表结果内存。
                let mut paths=c.prepare_cached("SELECT path FROM projects WHERE archived=0")?;
                let mut found=paths.query([])?;
                while let Some(row)=found.next()?{
                    let path=row.get_ref(0)?.as_str().map_err(|_|fail(500,"工作区路径格式异常"))?;
                    if same_workspace(Path::new(path), ws) { return Ok(vec![(path.to_owned(), String::new())]); }
                }
                Ok(Vec::new())
            }
        }
    }
}
fn request(host: AsyncHost<'_>, i: Input) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result> + Send + '_>> {
    Box::pin(handle(host.db, host.hub, host.isolated, i))
}

async fn handle(db: &Db, hub: &Hub, isolated: bool, i: Input) -> Result {
    if !admitting() { return Err(closed()); }
    if i.method != "GET" && !db.writable() {
        return Err(fail(403, "当前数据库为只读"));
    }
    let permit = QUERIES
        .clone()
        .try_acquire_owned()
        .map_err(|_| fail(503, "索引查询繁忙"))?;
    let scope = ProjectScope::from_input(&i);
    let owner=if i.body.get("session_id").is_some(){
        if !cfg!(windows) || !isolated || !db.writable() || !matches!(i.route,"/api/symbol-index/rebuild"|"/api/symbol-index/enable"){
            return Err(fail(403,"仅专用桌面会话可登记后台索引"));
        }
        if i.body.as_object().is_some_and(|v|v.keys().any(|k|!matches!(k.as_str(),"session_id"|"workspace"))){return Err(fail(422,"索引任务只接受会话和工作区字段"));}
        let sid=i.body["session_id"].as_i64().filter(|id|*id>0).ok_or_else(||fail(422,"无效会话标识"))?;
        Some(SessionOwner::admit(db,sid)?)
    }else{None};
    let (projects,owner) = db.run_sessions(false, move |c,book,_| {
        // Only track actual domain lookup, not the host's pool/transaction lease.
        let ticket = LIFE.reserve(Kind::Blocking).ok_or_else(closed)?;
        let resolved = (|| {
            let owner=if let Some(session)=owner {
                let registered=session.registered(c,book)?;
                if !matches!(&scope,ProjectScope::Exact(ws) if *ws==registered.path){
                    return Err(fail(403,"后台索引目标与会话所属工作区不匹配"));
                }
                Some(Owner::new(session,registered)?)
            } else { None };
            Ok((scope.resolve(c)?,owner))
        })();
        ticket.finish();
        resolved
    }).await?;
    let rt = tokio::runtime::Handle::current();
    let hub = hub.clone();
    let visible=owner.clone().map(|owner|(owner,db.clone()));
    let result=tracked_blocking(&LIFE, move || {
        let _permit = permit;
        dispatch(projects, i, hub, rt, visible)
    })?
    .await
    .map_err(|_| fail(500, "索引请求异常"))??;
    match owner {
        Some(owner)=>owner.checked_reply(db,result).await,
        None=>Ok(result)
    }
}

include!("symbols_tests.rs");
