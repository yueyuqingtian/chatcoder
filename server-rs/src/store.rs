//! plan-20261216-rust：异步线程不等待 SQLite 锁，读写两条队列各自有上限。
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use crate::session_life::{SessionBook, SessionDelta};
pub use rusqlite::{Connection, OptionalExtension, params};
use rusqlite::{OpenFlags, Params, TransactionBehavior, types::ValueRef};
pub use serde_json::{Value as V, json};
use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::Semaphore;
#[path = "read_cancellation.rs"]
mod cancel;
#[path = "workflow_stop_watch.rs"]
mod workflow_stop_watch;
#[cfg(feature = "ordinary-job-admission-preview")]
#[path = "ordinary_admission_read.rs"]
mod ordinary_admission_read;
#[cfg(any(windows,test))]
#[path = "project_incarnation.rs"]
mod project_incarnation;
#[cfg(windows)]
pub(crate) use project_incarnation::{ArmedProjectObserver, BoundProject, ProjectSessionSummary, project};
pub(crate) use workflow_stop_watch::{
    WorkflowStopWatch, WorkflowStopWatches, workflow_id_is_writer_rowid, writer_data_version,
};
pub type Result<T = V> = std::result::Result<T, Fault>;
#[derive(Debug)]
pub struct Fault(pub StatusCode, pub V);

pub fn fail(n: u16, msg: impl AsRef<str>) -> Fault {
    Fault(
        StatusCode::from_u16(n).unwrap(),
        json!({"code":format!("http_{n}"),"message":msg.as_ref()}),
    )
}
impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
impl From<rusqlite::Error> for Fault {
    fn from(e: rusqlite::Error) -> Self {
        use rusqlite::ErrorCode::*;
        match e.sqlite_error_code() {
            Some(OperationInterrupted) => fail(503, "查询已取消"),
            Some(DatabaseBusy | DatabaseLocked) => fail(503, "数据繁忙，请稍后重试"),
            Some(ConstraintViolation) => fail(409, "关联对象不存在或记录已重复"),
            _ => {
                eprintln!("数据库查询异常：{:?}", e.sqlite_error_code());
                fail(500, "数据库读写异常")
            }
        }
    }
}
#[derive(Clone)]
struct Lane {
    session_book: SessionBook,
    workflow_stop_watches: Option<WorkflowStopWatches>,
    connections: Arc<Mutex<Vec<Connection>>>,
    permits: Arc<Semaphore>,
}
impl Lane {
    fn new(connections: Vec<Connection>) -> Self {
        Self {
            permits: Arc::new(Semaphore::new(connections.len())),
            session_book: SessionBook::default(),
            workflow_stop_watches: None,
            connections: Arc::new(Mutex::new(connections)),
        }
    }
}
struct Lease(Lane, Option<Connection>);
impl Drop for Lease {
    fn drop(&mut self) {
        if let Some(db) = self.1.take() {
            self.0.connections.lock().unwrap().push(db)
        }
    }
}
// 只计等待数据库写许可的任务。取消、超时、关闭和成功都在同一处归还计数。
// 不把正在执行的那一笔、只读任务、HTTP 层排队或模型推理算成待写。
struct WaitingWrite<'a>(&'a AtomicUsize);
impl<'a> WaitingWrite<'a> {
    fn begin(count: &'a AtomicUsize) -> Self {
        count.fetch_add(1, Ordering::Relaxed);
        Self(count)
    }
}
impl Drop for WaitingWrite<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Clone)]
pub struct Db {
    pub metrics: crate::db_metrics::Metrics,
    pub read_cancellation: cancel::Counters,
    waiting_writes: Arc<AtomicUsize>,
    write_epoch: Arc<AtomicU64>,
    read: Lane,
    write: Option<Lane>,
    pub path: PathBuf,
    pub wal: bool,
}

pub(crate) const BASE: &str = include_str!("../sql/tables.sql");
pub(crate) const INDEXES: &str = include_str!("../sql/indexes.sql");
pub(crate) const HOT:&str="CREATE INDEX IF NOT EXISTS idx_rs_sessions_activity ON messages(session_id,deleted,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rs_workflow_states ON workflow_runs(session_id,parent_run_id,status);
CREATE INDEX IF NOT EXISTS idx_rs_usage_prev ON usage_records(session_id,turn_id,agent_id,id,created_at);
CREATE INDEX IF NOT EXISTS idx_rs_audit_session ON audit_logs(session_id,id DESC);
CREATE INDEX IF NOT EXISTS idx_rs_audit_claim ON audit_logs(session_id,turn_id,action)
 WHERE action='native.plan.proposed' OR action='native.plan.start' OR action='native.step.claim';
CREATE INDEX IF NOT EXISTS idx_rs_suggestion_pending ON task_suggestions(session_id,id DESC) WHERE status IN ('pending','accepting');
CREATE INDEX IF NOT EXISTS idx_rs_tasks_agent ON tasks(agent_id,id);
CREATE INDEX IF NOT EXISTS idx_rs_memory_rank ON memory_entries(usage_count DESC,generated_at DESC);
CREATE INDEX IF NOT EXISTS idx_rs_skills_source_name ON skills(source,name);
CREATE INDEX IF NOT EXISTS idx_rs_mcp_source_name ON mcp_servers(source,name);
CREATE INDEX IF NOT EXISTS idx_rs_recipe_rank ON desktop_recipes(usage_count DESC,coalesce(updated_at,created_at) DESC,id);";
fn open(path: &PathBuf, writable: bool) -> rusqlite::Result<Connection> {
    let flags = if writable {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let conn = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    conn.busy_timeout(Duration::from_millis(1200))?;
    conn.set_prepared_statement_cache_capacity(80);
    // plan-r0108-13：收紧 SQLite 连接池页缓存（4 MB）与 mmap（32 MB），显著降低常驻内存。
    conn.execute_batch("PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;PRAGMA temp_store=MEMORY;PRAGMA cache_size=-4096;PRAGMA mmap_size=33554432;")?;
    Ok(conn)
}
impl Db {
    #[cfg(test)]
    pub fn start(
        path: PathBuf,
        create: bool,
        writable: bool,
        index: bool,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        Self::start_scoped(path, create, writable, index, create)
    }

    pub(crate) fn start_scoped(
        path: PathBuf,
        create: bool,
        writable: bool,
        index: bool,
        managed_local: bool,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        if create {
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)?;
        }
        let mut c = open(&path, writable)?;
        if create {
            c.execute_batch("PRAGMA journal_mode=WAL;")?;
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute_batch(BASE)?;
            crate::team::seed(&tx).map_err(|_| "新库成员档案初始化失败")?;
            tx.execute_batch(INDEXES)?;
            tx.execute_batch(HOT)?;
            tx.commit()?;
        } else {
            // 未知表结构先拒绝启动，不自动改写或清理存量库。
            for sql in [
                "SELECT id,goal_text,side_kind,message_revision FROM sessions",
                "SELECT id,deleted,content,thread_id FROM messages",
                "SELECT id,archived,worktree_branch FROM projects",
                "SELECT id,started_at,plan_status FROM turns",
                "SELECT id,parent_run_id FROM workflow_runs",
            ] {
                c.prepare(sql)?;
            }
            if index {
                let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
                tx.execute_batch(INDEXES)?;
                tx.execute_batch(HOT)?;
                tx.commit()?;
            }
        }
        let wal = if writable {
            crate::write_batcher::configure_wal_connection(
                &c,
                &crate::write_batcher::WalConfig::default(),
            )? == "wal"
        } else {
            c.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))? == "wal"
        };
        // A catalog fingerprint proves shape, not exclusive writer ownership.
        // Only a guarded desktop profile or the new app-owned database is an
        // opt-in; ordinary legacy/read-only mode keeps its previous behavior.
        let session_book = if writable && managed_local {
            SessionBook::load(&c)?
        } else {
            SessionBook::default()
        };
        let write = if writable {
            let watches = WorkflowStopWatches::default();
            watches.install(&mut c)?;
            let mut lane = Lane::new(vec![c]);
            lane.workflow_stop_watches = Some(watches);
            Some(lane)
        } else {
            None
        };
        let readers = (0..4)
            .map(|_| open(&path, false))
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut read = Lane::new(readers);
        read.session_book = session_book;
        Ok(Self {
            metrics: Default::default(),
            read_cancellation: Default::default(),
            waiting_writes: Arc::default(),
            write_epoch: Arc::default(),
            write,
            read,
            path,
            wal,
        })
    }
    pub(crate) fn session_book(&self) -> SessionBook {
        self.read.session_book.clone()
    }
    pub(crate) fn workflow_stop_watches(&self) -> Option<WorkflowStopWatches> {
        self.write.as_ref()?.workflow_stop_watches.clone()
    }
    pub fn writable(&self) -> bool {
        self.write.is_some()
    }

    /// plan-r0108-13：低频空闲内存与 WAL 维护（非阻塞，繁忙时直接跳过，不输出正常日志）。
    pub(crate) async fn run_idle_maintenance(&self) {
        if self.pending() > 0 {
            return;
        }
        if let Some(write_lane) = self.write.clone()
            && let Ok(permit) = write_lane.permits.clone().try_acquire_owned()
        {
            let wal = self.wal;
            let _ = tokio::task::spawn_blocking(move || {
                let _slot = permit;
                let conn = write_lane.connections.lock().ok().and_then(|mut v| v.pop());
                let mut lease = Lease(write_lane, conn);
                if let Some(db) = lease.1.as_mut() {
                    if wal {
                        let _ = db.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
                    }
                    let _ = db.execute_batch("PRAGMA shrink_memory;");
                }
            })
            .await;
        }
        let read_lane = self.read.clone();
        if let Ok(permit) = read_lane.permits.clone().try_acquire_owned() {
            let _ = tokio::task::spawn_blocking(move || {
                let _slot = permit;
                if let Ok(mut conns) = read_lane.connections.lock() {
                    for db in conns.iter_mut() {
                        let _ = db.execute_batch("PRAGMA shrink_memory;");
                    }
                }
            })
            .await;
        }
    }

    /// plan-r0108-13：每 10 分钟空闲时执行一次非阻塞 WAL checkpoint 与内存收缩。
    pub(crate) fn start_maintenance(&self, supervisor: crate::supervisor::Supervisor) {
        let db = self.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(10 * 60));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await; // 跳过启动后首次立即触发
            loop {
                ticker.tick().await;
                if supervisor.is_closing() {
                    break;
                }
                db.run_idle_maintenance().await;
            }
        });
    }

    // The private, still-unarmed observer cannot obtain an arbitrary writer
    // callback. This one fixed projection borrows the original Immediate lane
    // and proves the actual connection before/after its <=4098 candidates.
    #[cfg(windows)]
    pub(crate) async fn bound_project_summary(
        &self, observer: &ArmedProjectObserver, ticket: &BoundProject, canonical: String,
    ) -> Result<ProjectSessionSummary> {
        let observer = observer.clone();
        let ticket = ticket.clone();
        self.run_owned_write_then(move |c, book, _| {
            if !book.tracked() {
                return Err(fail(409,"项目绑定已失效，请重新选择"));
            }
            observer.summary(c, &ticket, &canonical)
        }, |_| {}, |result| result).await
    }
    pub fn pending(&self) -> usize {
        self.waiting_writes.load(Ordering::Relaxed)
    }
    /// 每次成功提交写事务后递增，供 Singleflight 与缓存代次实现无锁零竞态失效。
    pub fn write_epoch(&self) -> u64 {
        self.write_epoch.load(Ordering::Acquire)
    }
    pub async fn run<T: Send + 'static>(
        &self,
        write: bool,
        action: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        self.run_then(write, action, |value| value).await
    }

    // plan-20261217-kernel：先提交事务归还连接，再在同一个阻塞线程进行大 JSON 编码。
    pub async fn run_then<T: Send + 'static, R: Send + 'static>(
        &self,
        write: bool,
        action: impl FnOnce(&Connection) -> Result<T> + Send + 'static,
        encode: impl FnOnce(T) -> R + Send + 'static,
    ) -> Result<R> {
        self.run_sessions_then(write, move |c, _, _| action(c), encode).await
    }

    pub(crate) async fn run_sessions<T: Send + 'static>(
        &self,
        write: bool,
        action: impl FnOnce(&Connection, &SessionBook, &mut SessionDelta) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        self.run_sessions_then(write, action, |value| value).await
    }

    pub(crate) async fn run_sessions_then<T: Send + 'static, R: Send + 'static>(
        &self,
        write: bool,
        action: impl FnOnce(&Connection, &SessionBook, &mut SessionDelta) -> Result<T> + Send + 'static,
        encode: impl FnOnce(T) -> R + Send + 'static,
    ) -> Result<R> {
        self.run_sessions_committing(write,|| Ok(()),action,|_| {},encode).await
    }

    // For a bounded, in-memory receipt only: no I/O, await, DB access or new work.
    // The single writer keeps ownership through this callback, but ordinary response
    // encoding still happens after returning the connection and writer permit.
    pub(crate) async fn run_owned_write_then<T: Send + 'static, R: Send + 'static>(
        &self,
        action: impl FnOnce(&Connection, &SessionBook, &mut SessionDelta) -> Result<T> + Send + 'static,
        committed: impl FnOnce(&mut T) + Send + 'static,
        encode: impl FnOnce(T) -> R + Send + 'static,
    ) -> Result<R> {
        self.run_sessions_committing(true,|| Ok(()),action,committed,encode).await
    }

    // 只供未来的私有宿主能力使用；普通 HTTP writer 不携带授权。
    // pin 必须有界、不等待 I/O。调用方用它保持已核权代次，直至真实提交或回滚。
    #[allow(dead_code)]
    pub(crate) async fn run_owned_write_pinned_then<T: Send + 'static, R: Send + 'static, Pin: Send + 'static>(
        &self,
        pin: impl FnOnce() -> Result<Pin> + Send + 'static,
        action: impl FnOnce(&Connection, &SessionBook, &mut SessionDelta) -> Result<T> + Send + 'static,
        committed: impl FnOnce(&mut T) + Send + 'static,
        encode: impl FnOnce(T) -> R + Send + 'static,
    ) -> Result<R> {
        self.run_sessions_committing(true,pin,action,committed,encode).await
    }

    async fn run_sessions_committing<T: Send + 'static, R: Send + 'static, Pin: Send + 'static>(
        &self,
        write: bool,
        pin: impl FnOnce() -> Result<Pin> + Send + 'static,
        action: impl FnOnce(&Connection, &SessionBook, &mut SessionDelta) -> Result<T> + Send + 'static,
        committed: impl FnOnce(&mut T) + Send + 'static,
        encode: impl FnOnce(T) -> R + Send + 'static,
    ) -> Result<R> {
        let sessions = self.session_book();
        let write_epoch = self.write_epoch.clone();
        let context = crate::supervisor::active();
        let mut span = self.metrics.begin(
            context.as_ref().map_or("background", |ctx| ctx.route),
            write,
        );
        if let Some(ctx) = &context {
            ctx.check()?;
        }
        let lane = if write {
            self.write
                .as_ref()
                .ok_or_else(|| fail(403, "当前数据库为只读"))?
        } else {
            &self.read
        }
        .clone();
        let mut waiting = None;
        let mut acquire = std::pin::pin!(lane.permits.clone().acquire_owned());
        let permit = tokio::time::timeout(
            Duration::from_millis(900),
            std::future::poll_fn(|cx| {
                let result = acquire.as_mut().poll(cx);
                if result.is_pending() && write && waiting.is_none() {
                    waiting = Some(WaitingWrite::begin(&self.waiting_writes));
                }
                result
            }),
        )
        .await
        .map_err(|_| fail(503, "请求排队超时"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
        drop(waiting);
        span.mark(0);
        // plan-20261217-kernel：取消挂在等待阻塞任务的 future 上，绝不打断写事务。
        let caller = self.read_cancellation.watch(write, context.as_ref());
        let observer = caller.as_ref().map(|c| c.0.clone());
        let result = tokio::task::spawn_blocking(move || {
            span.mark(1);
            let _slot = permit;
            let conn = lane.connections.lock().unwrap().pop();
            let mut lease = Lease(lane, conn);
            let db = lease
                .1
                .as_mut()
                .ok_or_else(|| fail(503, "数据库连接暂不可用"))?;
            // 等待连接或阻塞线程期间可能已超时。写事务开始后仍由领域完成提交或回滚。
            if let Some(ctx) = &context {
                ctx.check()?;
            }
            let recheck = observer.is_some();
            let scope = cancel::Scope::enter(db, observer, context.clone())?;
            // 声明在 tx 前使错误退出时先回滚事务，再释放真实授权 pin。
            let generation_pin;
            let tx = scope.db.transaction_with_behavior(if write {
                TransactionBehavior::Immediate
            } else {
                TransactionBehavior::Deferred
            })?;
            generation_pin = pin()?;
            span.mark(2);
            let mut delta = SessionDelta::new(write && sessions.tracked());
            let result = action(&tx, &sessions, &mut delta);
            // 即使 SQLite 先于外层定时器中断，也要保留网关的 504/503 语义。
            if recheck && let Some(ctx) = &context {
                ctx.check()?;
            }
            let mut result = result?;
            span.mark(3);
            // Freeze only affected live transports before COMMIT; they do not
            // hold registry locks while SQLite commits. Success or rollback is
            // published before this unique writer lease can be reassigned.
            let fence = if delta.is_empty() { None } else { Some(sessions.prepare(delta)?) };
            tx.commit()?;
            if write {
                write_epoch.fetch_add(1, Ordering::Release);
            }
            if let Some(fence) = fence {
                fence.committed();
            }
            span.mark(4);
            committed(&mut result);
            drop(generation_pin);
            drop(scope);
            drop(lease);
            drop(_slot);
            let output = encode(result);
            span.mark(5);
            span.finish();
            Ok(output)
        })
        .await;
        if let Some(caller) = caller {
            caller.complete();
        }
        result.map_err(|_| fail(500, "数据库任务中断"))?
    }
}

// 投影由各模块的常量定义，不接受客户端指定的表名、列名或排序片段。
#[derive(Copy, Clone)]
enum Field {
    Bool,
    Json,
    Plain,
}
pub fn rows(c: &Connection, sql: &str, args: impl Params) -> Result<Vec<V>> {
    rows_project(c, sql, args, Some)
}

// Project each decoded row before advancing the cursor. The callback has no
// connection and cannot produce a partial response if a later row is invalid.
pub(crate) fn rows_project(
    c: &Connection,
    sql: &str,
    args: impl Params,
    mut project: impl FnMut(V) -> Option<V>,
) -> Result<Vec<V>> {
    let mut stmt = c.prepare_cached(sql)?;
    let mut data = stmt.query(args)?;
    let mut result = vec![];
    // 空页无需分配任何列名。取到首行再解读 #bool/#json 等固定后缀，
    // 元数据仅在这次查询内复用，不保留参数、更不保留查询结果。
    let mut columns = None;
    while let Some(r) = data.next()? {
        let cols = columns.get_or_insert_with(|| {
            r.as_ref()
                .column_names()
                .map(|name| {
                    let (key, kind) = name.split_once('#').unwrap_or((name, ""));
                    let ty = match kind {
                        "bool" => Field::Bool,
                        "json" => Field::Json,
                        _ => Field::Plain,
                    };
                    (key.to_owned(), ty)
                })
                .collect::<Vec<_>>()
        });
        // serde_json 开启 preserve_order，已知列数时避免反复扩容和重算哈希。
        let mut obj = serde_json::Map::with_capacity(cols.len());
        for (i, (key, kind)) in cols.iter().enumerate() {
            let value = match r.get_ref(i)? {
                ValueRef::Null => V::Null,
                ValueRef::Integer(n) if matches!(kind, Field::Bool) => V::Bool(n != 0),
                ValueRef::Integer(n) => V::from(n),
                ValueRef::Real(n) => V::from(n),
                ValueRef::Text(raw) if matches!(kind, Field::Json) => {
                    serde_json::from_slice(raw).map_err(|_| fail(500, "历史记录格式异常"))?
                }
                ValueRef::Text(raw) => V::String(String::from_utf8_lossy(raw).into_owned()),
                ValueRef::Blob(_) => return Err(fail(500, "响应不支持二进制字段")),
            };
            obj.insert(key.clone(), value);
        }
        if let Some(value) = project(V::Object(obj)) {
            result.push(value);
        }
    }
    Ok(result)
}
pub fn single(mut vals: Vec<V>, msg: &str) -> Result {
    vals.pop().ok_or_else(|| fail(404, msg))
}
pub fn now(c: &Connection) -> Result<String> {
    Ok(c.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%f','now')||'+00:00'",
        [],
        |r| r.get(0),
    )?)
}

#[cfg(test)]
#[path = "store_queue_tests.rs"]
mod queue_tests;

#[cfg(test)]
#[path = "store_card_tests.rs"]
mod card_tests;

#[cfg(test)]
#[path = "store_commit_fence_tests.rs"]
mod store_commit_fence_tests;

#[cfg(test)]
mod memory_governance_tests {
    use super::*;

    #[tokio::test]
    async fn sqlite_pragmas_use_bounded_cache_and_maintenance_runs_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("mem_gov.db");
        let db = Db::start(db_path, true, true, false).unwrap();
        let (cache_size, mmap_size): (i64, i64) = db
            .run(false, |c| {
                let cs: i64 = c.query_row("PRAGMA cache_size", [], |r| r.get(0))?;
                let ms: i64 = c.query_row("PRAGMA mmap_size", [], |r| r.get(0))?;
                Ok((cs, ms))
            })
            .await
            .unwrap();
        assert_eq!(cache_size, -4096);
        assert_eq!(mmap_size, 33_554_432);
        db.run_idle_maintenance().await;
    }
}
