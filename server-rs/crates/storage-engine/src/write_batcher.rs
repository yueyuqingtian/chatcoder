//! plan-20261219-native-master：SQLite WAL 单写者微批次事务合批器（00-ARCHITECTURE.md §4.2）。
//! 将可合并写操作收敛到唯一后台写线程，在 0–2ms 或最多 64 条微窗口内通过
//! `BEGIN IMMEDIATE ... COMMIT` 合批提交；每条请求仍经独立 `SAVEPOINT` 隔离并凭
//! `oneshot` 拿到精确回执。强一致原子操作走 `Strict` 独占事务，共享同一 FIFO 队列。

use rusqlite::{Connection, TransactionBehavior};
use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tokio::sync::{RwLock, mpsc, oneshot};

const ITEM_SAVEPOINT: &str = "__wb_item";

/// SQLite 同步级别；桌面 WAL 默认 `Normal`，关键凭据/归档提交可切换 `Full`。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SynchronousMode {
    Normal,
    Full,
}

impl SynchronousMode {
    fn as_pragma(self) -> &'static str {
        match self {
            Self::Normal => "NORMAL",
            Self::Full => "FULL",
        }
    }
}

/// SQLite WAL 连接调优参数。
#[derive(Clone, Debug)]
pub struct WalConfig {
    pub synchronous: SynchronousMode, pub cache_size_kib: i64, pub mmap_size_bytes: i64,
    pub busy_timeout: Duration, pub foreign_keys: bool, pub trusted_schema: bool,
    pub temp_store_memory: bool, pub prepared_stmt_cache: usize,
}

impl Default for WalConfig {
    fn default() -> Self {
        Self {
            synchronous: SynchronousMode::Normal, cache_size_kib: 8_192,
            mmap_size_bytes: 64 * 1024 * 1024, busy_timeout: Duration::from_millis(1_200),
            foreign_keys: true, trusted_schema: false, temp_store_memory: true,
            prepared_stmt_cache: 80,
        }
    }
}

/// 应用 WAL 并发参数，返回 SQLite 实际生效的 `journal_mode`（如 `"wal"` 或 `"memory"`）。
pub fn configure_wal_connection(conn: &Connection, cfg: &WalConfig) -> rusqlite::Result<String> {
    conn.busy_timeout(cfg.busy_timeout)?;
    conn.set_prepared_statement_cache_capacity(cfg.prepared_stmt_cache);
    let journal: String = conn.query_row("PRAGMA journal_mode = WAL;", [], |row| row.get(0))?;
    let mut sql = format!(
        "PRAGMA synchronous={};PRAGMA foreign_keys={};PRAGMA trusted_schema={};PRAGMA cache_size=-{};PRAGMA mmap_size={};",
        cfg.synchronous.as_pragma(),
        if cfg.foreign_keys { "ON" } else { "OFF" },
        if cfg.trusted_schema { "ON" } else { "OFF" },
        cfg.cache_size_kib.max(256),
        cfg.mmap_size_bytes.max(0),
    );
    if cfg.temp_store_memory {
        sql.push_str("PRAGMA temp_store=MEMORY;");
    }
    conn.execute_batch(&sql)?;
    Ok(journal)
}

/// 提交后回调（驱动缓存代次递增/失效）；禁止在回调内做阻塞 I/O 或重入写者。
pub type PostCommitHook = Arc<dyn Fn(u64, usize) + Send + Sync>;

/// 合批器配置。
#[derive(Clone)]
pub struct BatcherConfig {
    pub channel_capacity: usize, pub max_batch_size: usize,
    pub coalesce_window: Duration, pub enqueue_timeout: Duration,
    pub default_synchronous: SynchronousMode, pub post_commit: Option<PostCommitHook>,
}

impl Default for BatcherConfig {
    fn default() -> Self {
        Self {
            channel_capacity: 256, max_batch_size: 64,
            coalesce_window: Duration::from_millis(2), enqueue_timeout: Duration::from_millis(900),
            default_synchronous: SynchronousMode::Normal, post_commit: None,
        }
    }
}

/// 写操作分类：可合并写允许微批次共事务；严格写独占 `BEGIN IMMEDIATE ... COMMIT`。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WriteMode {
    Coalesceable,
    Strict { durable_full: bool },
}

/// 单条写操作业务/数据库错误（仅回滚自身保存点，不连累同批其他合法写入）。
#[derive(Debug)]
pub enum WriteOpError {
    Sqlite(rusqlite::Error),
    Rejected { code: &'static str, message: String },
    Custom { status: u16, code: String, message: String },
}

impl From<rusqlite::Error> for WriteOpError {
    fn from(err: rusqlite::Error) -> Self {
        Self::Sqlite(err)
    }
}

/// 调用方最终收到的精确回执错误。
#[derive(Debug)]
pub enum WriteError {
    Op(WriteOpError),
    OpPanic,
    CommitFailed(String),
    QueueTimeout,
    ShuttingDown,
    WriterClosed,
}

impl WriteError {
    pub fn status_hint(&self) -> u16 {
        match self {
            Self::Op(WriteOpError::Custom { status, .. }) => *status,
            Self::Op(WriteOpError::Rejected { .. }) => 409,
            Self::Op(WriteOpError::Sqlite(err)) => match err.sqlite_error_code() {
                Some(rusqlite::ErrorCode::ConstraintViolation) => 409,
                Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => 503,
                _ => 500,
            },
            Self::QueueTimeout | Self::ShuttingDown => 503,
            Self::OpPanic | Self::CommitFailed(_) | Self::WriterClosed => 500,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ShutdownReceipt {
    pub drained_batches: u64, pub drained_items: u64,
    pub committed_ops: u64, pub failed_ops: u64, pub final_epoch: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WriteBatcherMetrics {
    pub submitted: u64, pub committed_ops: u64, pub failed_ops: u64,
    pub rolled_back_items: u64, pub fatal_batch_rollbacks: u64,
    pub coalesced_batches: u64, pub strict_batches: u64,
    pub max_batch_seen: usize, pub queue_depth: usize, pub epoch: u64,
    pub rejected_backpressure: u64, pub rejected_shutdown: u64,
}

impl WriteBatcherMetrics {
    pub fn avg_batch_size(&self) -> f64 {
        let batches = self.coalesced_batches + self.strict_batches;
        if batches == 0 {
            0.0
        } else {
            self.committed_ops.saturating_add(self.rolled_back_items) as f64 / batches as f64
        }
    }
}

enum ItemOutcome {
    ReadyToCommit,
    AlreadyRepliedFailed,
}

struct WriteEnvelope {
    mode: WriteMode,
    execute: Box<dyn FnOnce(&Connection) -> ItemOutcome + Send + 'static>,
    commit_notify: Box<dyn FnOnce() + Send + 'static>,
    batch_fail_notify: Box<dyn FnOnce(String) + Send + 'static>,
}

struct PendingCommit {
    commit_fn: Box<dyn FnOnce() + Send + 'static>,
    fail_fn: Box<dyn FnOnce(String) + Send + 'static>,
}

impl PendingCommit {
    fn commit(self) { (self.commit_fn)(); }
    fn fail(self, reason: String) { (self.fail_fn)(reason); }
}

#[derive(Default)]
struct SharedState {
    epoch: AtomicU64, closing: AtomicBool,
    submitted: AtomicU64, committed_ops: AtomicU64, failed_ops: AtomicU64,
    rolled_back_items: AtomicU64, fatal_batch_rollbacks: AtomicU64,
    coalesced_batches: AtomicU64, strict_batches: AtomicU64,
    max_batch_seen: AtomicUsize, queue_depth: AtomicUsize,
    rejected_backpressure: AtomicU64, rejected_shutdown: AtomicU64,
}

impl SharedState {
    fn observe_batch_size(&self, len: usize) {
        let mut cur = self.max_batch_seen.load(Ordering::Relaxed);
        while len > cur {
            match self.max_batch_seen.compare_exchange_weak(cur, len, Ordering::Relaxed, Ordering::Relaxed) {
                Ok(_) => break,
                Err(actual) => cur = actual,
            }
        }
    }

    fn snapshot(&self) -> WriteBatcherMetrics {
        WriteBatcherMetrics {
            submitted: self.submitted.load(Ordering::Relaxed),
            committed_ops: self.committed_ops.load(Ordering::Relaxed),
            failed_ops: self.failed_ops.load(Ordering::Relaxed),
            rolled_back_items: self.rolled_back_items.load(Ordering::Relaxed),
            fatal_batch_rollbacks: self.fatal_batch_rollbacks.load(Ordering::Relaxed),
            coalesced_batches: self.coalesced_batches.load(Ordering::Relaxed),
            strict_batches: self.strict_batches.load(Ordering::Relaxed),
            max_batch_seen: self.max_batch_seen.load(Ordering::Relaxed),
            queue_depth: self.queue_depth.load(Ordering::Relaxed),
            epoch: self.epoch.load(Ordering::Acquire),
            rejected_backpressure: self.rejected_backpressure.load(Ordering::Relaxed),
            rejected_shutdown: self.rejected_shutdown.load(Ordering::Relaxed),
        }
    }

    fn receipt(&self, drained_batches: u64, drained_items: u64) -> ShutdownReceipt {
        ShutdownReceipt {
            drained_batches,
            drained_items,
            committed_ops: self.committed_ops.load(Ordering::Relaxed),
            failed_ops: self.failed_ops.load(Ordering::Relaxed),
            final_epoch: self.epoch.load(Ordering::Acquire),
        }
    }
}

struct WriterJob {
    batch: Vec<WriteEnvelope>,
    strict: bool,
    durable_full: bool,
    finished: oneshot::Sender<()>,
}

/// SQLite 单写者微批次合批器句柄。
#[derive(Clone)]
pub struct WriteBatcher {
    ingress: Arc<RwLock<Option<mpsc::Sender<WriteEnvelope>>>>,
    state: Arc<SharedState>,
    enqueue_timeout: Duration,
    coordinator: Arc<tokio::sync::Mutex<Option<tokio::task::JoinHandle<ShutdownReceipt>>>>,
    shutdown_receipt: Arc<Mutex<Option<ShutdownReceipt>>>,
}

impl WriteBatcher {
    pub fn spawn(conn: Connection, mut config: BatcherConfig) -> Self {
        config.channel_capacity = config.channel_capacity.max(1);
        config.max_batch_size = config.max_batch_size.clamp(1, 512);
        let (tx, rx) = mpsc::channel::<WriteEnvelope>(config.channel_capacity);
        let state = Arc::new(SharedState::default());
        let (job_tx, job_rx) = std::sync::mpsc::sync_channel::<WriterJob>(1);
        let writer_state = state.clone();
        let default_sync = config.default_synchronous;
        let post_commit = config.post_commit.clone();

        // 专用 OS 线程持有唯一 SQLite 写连接；深度 1 使新请求在 COMMIT 期间自然聚批。
        let writer_thread = thread::Builder::new()
            .name("chatcoder-sqlite-writer".into())
            .spawn(move || writer_loop(conn, job_rx, writer_state, default_sync, post_commit))
            .expect("无法启动 SQLite 单写者线程");

        let coord_state = state.clone();
        let max_batch_size = config.max_batch_size;
        let coalesce_window = config.coalesce_window;
        let handle = tokio::spawn(async move {
            let receipt = coordinator_loop(rx, job_tx, coord_state, max_batch_size, coalesce_window).await;
            let _ = writer_thread.join();
            receipt
        });

        Self {
            ingress: Arc::new(RwLock::new(Some(tx))),
            state,
            enqueue_timeout: config.enqueue_timeout,
            coordinator: Arc::new(tokio::sync::Mutex::new(Some(handle))),
            shutdown_receipt: Arc::new(Mutex::new(None)),
        }
    }

    pub fn epoch(&self) -> u64 { self.state.epoch.load(Ordering::Acquire) }
    pub fn metrics(&self) -> WriteBatcherMetrics { self.state.snapshot() }

    pub async fn submit<T, F>(&self, op: F) -> Result<T, WriteError>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, WriteOpError> + Send + 'static,
    {
        self.submit_with_mode(WriteMode::Coalesceable, op).await
    }

    pub async fn submit_strict<T, F>(&self, durable_full: bool, op: F) -> Result<T, WriteError>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, WriteOpError> + Send + 'static,
    {
        self.submit_with_mode(WriteMode::Strict { durable_full }, op).await
    }

    /// 入队后即使调用方取消 Future，也不打断在途事务，确保 SQLite 状态一致。
    pub async fn submit_with_mode<T, F>(&self, mode: WriteMode, op: F) -> Result<T, WriteError>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, WriteOpError> + Send + 'static,
    {
        if self.state.closing.load(Ordering::Acquire) {
            self.state.rejected_shutdown.fetch_add(1, Ordering::Relaxed);
            return Err(WriteError::ShuttingDown);
        }
        let (reply_tx, reply_rx) = oneshot::channel::<Result<T, WriteError>>();
        let tx_exec = Arc::new(Mutex::new(Some(reply_tx)));
        let tx_commit = tx_exec.clone();
        let tx_fail = tx_exec.clone();
        let value_exec = Arc::new(Mutex::new(None::<T>));
        let value_commit = value_exec.clone();

        let envelope = WriteEnvelope {
            mode,
            execute: Box::new(move |conn| match catch_unwind(AssertUnwindSafe(|| op(conn))) {
                Ok(Ok(value)) => {
                    *value_exec.lock().unwrap_or_else(|e| e.into_inner()) = Some(value);
                    ItemOutcome::ReadyToCommit
                }
                Ok(Err(op_err)) => {
                    if let Some(tx) = tx_exec.lock().unwrap_or_else(|e| e.into_inner()).take() {
                        let _ = tx.send(Err(WriteError::Op(op_err)));
                    }
                    ItemOutcome::AlreadyRepliedFailed
                }
                Err(_) => {
                    if let Some(tx) = tx_exec.lock().unwrap_or_else(|e| e.into_inner()).take() {
                        let _ = tx.send(Err(WriteError::OpPanic));
                    }
                    ItemOutcome::AlreadyRepliedFailed
                }
            }),
            commit_notify: Box::new(move || {
                let tx = tx_commit.lock().unwrap_or_else(|e| e.into_inner()).take();
                let val = value_commit.lock().unwrap_or_else(|e| e.into_inner()).take();
                if let (Some(tx), Some(val)) = (tx, val) {
                    let _ = tx.send(Ok(val));
                }
            }),
            batch_fail_notify: Box::new(move |reason| {
                if let Some(tx) = tx_fail.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    let _ = tx.send(Err(WriteError::CommitFailed(reason)));
                }
            }),
        };

        // 仅在入队阶段持有 read 锁，保证 shutdown 关闭入口前无遗漏写入。
        {
            let guard = self.ingress.read().await;
            let Some(sender) = guard.as_ref() else {
                self.state.rejected_shutdown.fetch_add(1, Ordering::Relaxed);
                return Err(WriteError::ShuttingDown);
            };
            match tokio::time::timeout(self.enqueue_timeout, sender.send(envelope)).await {
                Ok(Ok(())) => {
                    self.state.submitted.fetch_add(1, Ordering::Relaxed);
                    self.state.queue_depth.fetch_add(1, Ordering::Relaxed);
                }
                Ok(Err(_)) => return Err(WriteError::WriterClosed),
                Err(_) => {
                    self.state.rejected_backpressure.fetch_add(1, Ordering::Relaxed);
                    return Err(WriteError::QueueTimeout);
                }
            }
        }
        reply_rx.await.unwrap_or(Err(WriteError::WriterClosed))
    }

    /// 优雅关停：关闭入口并排空全部已入队写操作，幂等返回同一份回执。
    pub async fn shutdown(&self) -> ShutdownReceipt {
        self.state.closing.store(true, Ordering::Release);
        self.ingress.write().await.take();
        if let Some(handle) = self.coordinator.lock().await.take() {
            let receipt = handle.await.unwrap_or_else(|_| self.state.receipt(0, 0));
            *self.shutdown_receipt.lock().unwrap_or_else(|e| e.into_inner()) = Some(receipt);
            return receipt;
        }
        self.shutdown_receipt
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .unwrap_or_else(|| self.state.receipt(0, 0))
    }
}

fn push_or_defer(
    item: WriteEnvelope,
    batch: &mut Vec<WriteEnvelope>,
    pending_head: &mut Option<WriteEnvelope>,
) -> bool {
    if matches!(item.mode, WriteMode::Strict { .. }) {
        *pending_head = Some(item);
        false
    } else {
        batch.push(item);
        true
    }
}

async fn coordinator_loop(
    mut rx: mpsc::Receiver<WriteEnvelope>,
    job_tx: std::sync::mpsc::SyncSender<WriterJob>,
    state: Arc<SharedState>,
    max_batch_size: usize,
    coalesce_window: Duration,
) -> ShutdownReceipt {
    let mut pending_head: Option<WriteEnvelope> = None;
    let (mut drained_batches, mut drained_items) = (0u64, 0u64);
    loop {
        let first = match pending_head.take() {
            Some(item) => item,
            None => match rx.recv().await {
                Some(item) => {
                    state.queue_depth.fetch_sub(1, Ordering::Relaxed);
                    item
                }
                None => break,
            },
        };
        let (strict, durable_full) = match first.mode {
            WriteMode::Strict { durable_full } => (true, durable_full),
            WriteMode::Coalesceable => (false, false),
        };
        let mut batch = Vec::with_capacity(if strict { 1 } else { max_batch_size.min(16) });
        batch.push(first);

        if !strict {
            while batch.len() < max_batch_size {
                match rx.try_recv() {
                    Ok(item) => {
                        state.queue_depth.fetch_sub(1, Ordering::Relaxed);
                        if !push_or_defer(item, &mut batch, &mut pending_head) {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            if pending_head.is_none() && batch.len() < max_batch_size && !coalesce_window.is_zero() {
                let deadline = Instant::now() + coalesce_window;
                while batch.len() < max_batch_size {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    if rem.is_zero() {
                        break;
                    }
                    match tokio::time::timeout(rem, rx.recv()).await {
                        Ok(Some(item)) => {
                            state.queue_depth.fetch_sub(1, Ordering::Relaxed);
                            if !push_or_defer(item, &mut batch, &mut pending_head) {
                                break;
                            }
                        }
                        Ok(None) | Err(_) => break,
                    }
                }
            }
        }
        let count = batch.len() as u64;
        let (done_tx, done_rx) = oneshot::channel();
        if job_tx.send(WriterJob { batch, strict, durable_full, finished: done_tx }).is_err() {
            break;
        }
        let _ = done_rx.await;
        drained_batches += 1;
        drained_items += count;
    }
    state.receipt(drained_batches, drained_items)
}

fn writer_loop(
    mut conn: Connection,
    rx: std::sync::mpsc::Receiver<WriterJob>,
    state: Arc<SharedState>,
    default_sync: SynchronousMode,
    post_commit: Option<PostCommitHook>,
) {
    while let Ok(job) = rx.recv() {
        state.observe_batch_size(job.batch.len());
        if job.strict {
            state.strict_batches.fetch_add(1, Ordering::Relaxed);
        } else {
            state.coalesced_batches.fetch_add(1, Ordering::Relaxed);
        }
        // SQLite 要求在事务外部切换 synchronous 级别。
        let switched = job.durable_full && default_sync != SynchronousMode::Full;
        if switched {
            let _ = conn.execute_batch("PRAGMA synchronous = FULL;");
        }
        execute_batch(&mut conn, job.batch, job.strict, &state, post_commit.as_ref());
        if switched {
            let _ = conn.execute_batch(&format!("PRAGMA synchronous = {};", default_sync.as_pragma()));
        }
        let _ = job.finished.send(());
    }
}

fn ensure_autocommit(conn: &Connection) {
    if !conn.is_autocommit() {
        let _ = conn.execute_batch("ROLLBACK;");
    }
}

fn abort_batch(
    conn: &Connection,
    reason: String,
    ready: Vec<PendingCommit>,
    current: Option<PendingCommit>,
    rest: Vec<WriteEnvelope>,
    rolled_back: u64,
    state: &SharedState,
) {
    ensure_autocommit(conn);
    state.fatal_batch_rollbacks.fetch_add(1, Ordering::Relaxed);
    state.failed_ops.fetch_add(
        ready.len() as u64 + u64::from(current.is_some()) + rest.len() as u64 + rolled_back,
        Ordering::Relaxed,
    );
    for prev in ready { prev.fail(reason.clone()); }
    if let Some(cur) = current { cur.fail(reason.clone()); }
    for rem in rest { (rem.batch_fail_notify)(reason.clone()); }
}

fn execute_batch(
    conn: &mut Connection,
    batch: Vec<WriteEnvelope>,
    strict: bool,
    state: &SharedState,
    post_commit: Option<&PostCommitHook>,
) {
    let tx = match conn.transaction_with_behavior(TransactionBehavior::Immediate) {
        Ok(tx) => tx,
        Err(err) => {
            let reason = format!("开启写事务失败：{err}");
            state.fatal_batch_rollbacks.fetch_add(1, Ordering::Relaxed);
            state.failed_ops.fetch_add(batch.len() as u64, Ordering::Relaxed);
            for item in batch { (item.batch_fail_notify)(reason.clone()); }
            return;
        }
    };
    let mut ready: Vec<PendingCommit> = Vec::with_capacity(batch.len());
    let mut rolled_back = 0u64;
    let mut iter = batch.into_iter();
    while let Some(item) = iter.next() {
        let pending = PendingCommit { commit_fn: item.commit_notify, fail_fn: item.batch_fail_notify };
        if !strict {
            if let Err(err) = tx.execute_batch(&format!("SAVEPOINT {ITEM_SAVEPOINT};")) {
                let reason = format!("创建保存点失败：{err}");
                drop(tx);
                abort_batch(conn, reason, ready, Some(pending), iter.collect(), rolled_back, state);
                return;
            }
        }
        match (item.execute)(&tx) {
            ItemOutcome::ReadyToCommit => {
                if !strict {
                    if let Err(err) = tx.execute_batch(&format!("RELEASE SAVEPOINT {ITEM_SAVEPOINT};")) {
                        let reason = format!("释放保存点失败：{err}");
                        drop(tx);
                        abort_batch(conn, reason, ready, Some(pending), iter.collect(), rolled_back, state);
                        return;
                    }
                }
                ready.push(pending);
            }
            ItemOutcome::AlreadyRepliedFailed => {
                rolled_back += 1;
                if !strict {
                    let sql = format!("ROLLBACK TO SAVEPOINT {ITEM_SAVEPOINT};RELEASE SAVEPOINT {ITEM_SAVEPOINT};");
                    if let Err(err) = tx.execute_batch(&sql) {
                        let reason = format!("回滚保存点失败：{err}");
                        drop(tx);
                        abort_batch(conn, reason, ready, None, iter.collect(), rolled_back, state);
                        return;
                    }
                }
            }
        }
    }
    if ready.is_empty() {
        let _ = tx.rollback();
        ensure_autocommit(conn);
        if rolled_back > 0 {
            state.rolled_back_items.fetch_add(rolled_back, Ordering::Relaxed);
            state.failed_ops.fetch_add(rolled_back, Ordering::Relaxed);
        }
        return;
    }
    if let Err(err) = tx.commit() {
        ensure_autocommit(conn);
        let reason = format!("提交写事务失败：{err}");
        state.fatal_batch_rollbacks.fetch_add(1, Ordering::Relaxed);
        state.failed_ops.fetch_add(ready.len() as u64 + rolled_back, Ordering::Relaxed);
        for pending in ready { pending.fail(reason.clone()); }
        return;
    }
    let committed = ready.len() as u64;
    let new_epoch = state.epoch.fetch_add(1, Ordering::AcqRel) + 1;
    state.committed_ops.fetch_add(committed, Ordering::Relaxed);
    if rolled_back > 0 {
        state.rolled_back_items.fetch_add(rolled_back, Ordering::Relaxed);
        state.failed_ops.fetch_add(rolled_back, Ordering::Relaxed);
    }
    // 先触发提交后回调再唤醒调用方，确保看到 Ok 时缓存代次已更新。
    if let Some(hook) = post_commit { hook(new_epoch, committed as usize); }
    for pending in ready { pending.commit(); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_db(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!("chatcoder_wb_{name}_{}_{nanos}.sqlite3", std::process::id()))
    }
    fn setup(path: &PathBuf) -> Connection {
        let conn = Connection::open(path).unwrap();
        assert_eq!(configure_wal_connection(&conn, &WalConfig::default()).unwrap().to_ascii_lowercase(), "wal");
        conn.execute_batch("CREATE TABLE items(id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT UNIQUE NOT NULL, v INTEGER NOT NULL);").unwrap();
        conn
    }
    fn cleanup(path: &PathBuf) {
        for ext in ["", "-wal", "-shm"] { let _ = std::fs::remove_file(format!("{}{ext}", path.display())); }
    }

    #[test]
    fn wal_pragmas_are_applied_faithfully() {
        let path = temp_db("pragmas");
        let conn = setup(&path);
        assert_eq!(conn.query_row("PRAGMA synchronous;", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(conn.query_row("PRAGMA foreign_keys;", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(conn.query_row("PRAGMA trusted_schema;", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        drop(conn);
        cleanup(&path);
    }

    #[tokio::test]
    async fn coalesces_concurrent_writes_with_exact_receipts_and_hook() {
        let path = temp_db("coalesce");
        let hook_sum = Arc::new(AtomicUsize::new(0));
        let hook_ref = hook_sum.clone();
        let batcher = WriteBatcher::spawn(setup(&path), BatcherConfig {
            max_batch_size: 64,
            coalesce_window: Duration::from_millis(20),
            post_commit: Some(Arc::new(move |_, n| { hook_ref.fetch_add(n, Ordering::SeqCst); })),
            ..Default::default()
        });
        let mut handles = Vec::new();
        for i in 0..24 {
            let b = batcher.clone();
            handles.push(tokio::spawn(async move {
                let id = b.submit(move |c| {
                    c.execute("INSERT INTO items(k, v) VALUES(?1, ?2)", rusqlite::params![format!("k{i}"), i])?;
                    Ok(c.last_insert_rowid())
                }).await.unwrap();
                assert!(b.epoch() >= 1);
                id
            }));
        }
        let mut ids = Vec::new();
        for h in handles { ids.push(h.await.unwrap()); }
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), 24);
        let m = batcher.metrics();
        assert_eq!((m.committed_ops, m.failed_ops), (24, 0));
        assert!(m.coalesced_batches < 24 && m.max_batch_seen > 1);
        assert_eq!(hook_sum.load(Ordering::SeqCst), 24);
        assert_eq!(batcher.shutdown().await.committed_ops, 24);
        cleanup(&path);
    }

    #[tokio::test]
    async fn savepoint_isolates_failed_and_panicking_items_in_same_batch() {
        let path = temp_db("isolate");
        let conn = setup(&path);
        conn.execute("INSERT INTO items(k, v) VALUES('dup', 1)", []).unwrap();
        let b = WriteBatcher::spawn(conn, BatcherConfig { coalesce_window: Duration::from_millis(25), ..Default::default() });
        let (r1, r2, r3, r4) = tokio::join!(
            b.submit(|c| { c.execute("INSERT INTO items(k, v) VALUES('ok1', 10)", [])?; Ok("ok1") }),
            b.submit(|c| { c.execute("INSERT INTO items(k, v) VALUES('dup', 20)", [])?; Ok("bad") }),
            b.submit(|c| -> Result<&'static str, WriteOpError> {
                c.execute("INSERT INTO items(k, v) VALUES('panic_row', 30)", [])?;
                panic!("boom");
            }),
            b.submit(|c| { c.execute("INSERT INTO items(k, v) VALUES('ok2', 40)", [])?; Ok("ok2") }),
        );
        assert_eq!(r1.unwrap(), "ok1");
        assert!(matches!(r2.unwrap_err(), WriteError::Op(WriteOpError::Sqlite(_))));
        assert!(matches!(r3.unwrap_err(), WriteError::OpPanic));
        assert_eq!(r4.unwrap(), "ok2");
        let count: i64 = Connection::open(&path).unwrap().query_row("SELECT count(*) FROM items", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 3);
        let _ = b.shutdown().await;
        cleanup(&path);
    }

    #[tokio::test]
    async fn strict_runs_alone_and_restores_sync_mode() {
        let path = temp_db("strict");
        let b = WriteBatcher::spawn(setup(&path), BatcherConfig { coalesce_window: Duration::from_millis(10), ..Default::default() });
        let full = b.submit_strict(true, |c| {
            c.execute("INSERT INTO items(k, v) VALUES('s1', 1)", [])?;
            Ok(c.query_row("PRAGMA synchronous;", [], |r| r.get::<_, i64>(0))?)
        }).await.unwrap();
        let norm = b.submit(|c| Ok(c.query_row("PRAGMA synchronous;", [], |r| r.get::<_, i64>(0))?)).await.unwrap();
        assert_eq!((full, norm), (2, 1));
        assert_eq!((b.metrics().strict_batches, b.metrics().coalesced_batches), (1, 1));
        let _ = b.shutdown().await;
        cleanup(&path);
    }

    #[tokio::test]
    async fn deferred_commit_failure_rolls_back_all_and_recovers() {
        let path = temp_db("commit_fail");
        let conn = setup(&path);
        conn.execute_batch("CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(id INTEGER PRIMARY KEY, pid INTEGER NOT NULL REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED);").unwrap();
        let b = WriteBatcher::spawn(conn, BatcherConfig { coalesce_window: Duration::from_millis(20), ..Default::default() });
        let (r1, r2) = tokio::join!(
            b.submit(|c| { c.execute("INSERT INTO items(k, v) VALUES('ghost', 1)", [])?; Ok(()) }),
            b.submit(|c| { c.execute("INSERT INTO c(id, pid) VALUES(1, 999)", [])?; Ok(()) }),
        );
        assert!(matches!(r1.unwrap_err(), WriteError::CommitFailed(_)));
        assert!(matches!(r2.unwrap_err(), WriteError::CommitFailed(_)));
        assert_eq!(b.epoch(), 0);
        let ghosts: i64 = Connection::open(&path).unwrap().query_row("SELECT count(*) FROM items WHERE k='ghost'", [], |r| r.get(0)).unwrap();
        assert_eq!(ghosts, 0);
        b.submit(|c| { c.execute("INSERT INTO items(k, v) VALUES('after', 2)", [])?; Ok(()) }).await.unwrap();
        assert_eq!(b.epoch(), 1);
        let _ = b.shutdown().await;
        cleanup(&path);
    }

    #[tokio::test]
    async fn shutdown_drains_accepted_writes_and_rejects_new_ones() {
        let path = temp_db("shutdown");
        let b = WriteBatcher::spawn(setup(&path), BatcherConfig { coalesce_window: Duration::from_millis(2), ..Default::default() });
        let mut tasks = Vec::new();
        for i in 0..16 {
            let c = b.clone();
            tasks.push(tokio::spawn(async move {
                c.submit(move |conn| {
                    conn.execute("INSERT INTO items(k, v) VALUES(?1, ?2)", rusqlite::params![format!("d{i}"), i])?;
                    Ok(())
                }).await
            }));
        }
        tokio::task::yield_now().await;
        let receipt = b.shutdown().await;
        assert_eq!(receipt, b.shutdown().await);
        assert!(matches!(b.submit(|_| Ok(())).await.unwrap_err(), WriteError::ShuttingDown));
        let mut ok = 0u64;
        for t in tasks { if t.await.unwrap().is_ok() { ok += 1; } }
        let count: i64 = Connection::open(&path).unwrap().query_row("SELECT count(*) FROM items", [], |r| r.get(0)).unwrap();
        assert_eq!((ok, count as u64), (receipt.committed_ops, receipt.committed_ops));
        cleanup(&path);
    }
}
