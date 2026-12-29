//! plan-20261217-kernel：只给有明确读期限的 HTTP 任务安装短寿命 SQLite 进度回调。
//! 中断只能作用在当前连接的当前借期；调用方消失后绝不对复用连接异步发 interrupt。
use super::{Connection, Result, V, fail, json};
use crate::supervisor::RequestContext;
use std::sync::{
    Arc,
    atomic::{AtomicU8, AtomicU64, Ordering},
};

const RUNNING: u8 = 0;
const ABANDONED: u8 = 1;
const INTERRUPTED: u8 = 2;
const FINISHED: u8 = 3;
const CHECK_OPS: i32 = 2048;

#[derive(Clone, Default)]
pub struct Counters(Arc<Counts>);
#[derive(Default)]
struct Counts {
    abandoned: AtomicU64,
    interrupted: AtomicU64,
    skipped: AtomicU64,
    unhook_errors: AtomicU64,
}
impl Counters {
    pub fn snapshot(&self) -> V {
        let c = &self.0;
        json!({
            "abandoned":c.abandoned.load(Ordering::Relaxed),
            "interrupted":c.interrupted.load(Ordering::Relaxed),
            "skipped":c.skipped.load(Ordering::Relaxed),
            "unhook_errors":c.unhook_errors.load(Ordering::Relaxed)
        })
    }
    pub fn watch(&self, write: bool, context: Option<&RequestContext>) -> Option<Caller> {
        if write || context?.deadline.is_none() {
            return None;
        }
        Some(Caller(Arc::new(State {
            phase: AtomicU8::new(RUNNING),
            metrics: self.clone(),
        })))
    }
}
pub struct State {
    phase: AtomicU8,
    metrics: Counters,
}
pub struct Caller(pub Arc<State>);
impl Caller {
    // 外层 future 正常返回（包括进事务前失败）时不计入 abandoned。
    pub fn complete(self) {
        self.0.phase.store(FINISHED, Ordering::Release);
    }
}
impl Drop for Caller {
    fn drop(&mut self) {
        // SQL 已结束时不计取消。等待许可时由原有信号量机制清理，无需操作数据库。
        if self
            .0
            .phase
            .compare_exchange(RUNNING, ABANDONED, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            self.0.metrics.0.abandoned.fetch_add(1, Ordering::Relaxed);
        }
    }
}
impl State {
    fn poll(&self, ctx: &RequestContext) -> bool {
        let phase = self.phase.load(Ordering::Acquire);
        if phase == FINISHED || phase == INTERRUPTED {
            return false;
        }
        if phase == ABANDONED
            || ctx.is_closing()
            || ctx
                .deadline
                .is_some_and(|end| end <= tokio::time::Instant::now())
        {
            self.phase.store(INTERRUPTED, Ordering::Release);
            self.metrics.0.interrupted.fetch_add(1, Ordering::Relaxed);
            return true;
        }
        false
    }
}

pub struct Scope<'a> {
    pub db: &'a mut Connection,
    state: Option<Arc<State>>,
}
impl<'a> Scope<'a> {
    pub fn enter(
        db: &'a mut Connection,
        observer: Option<Arc<State>>,
        ctx: Option<RequestContext>,
    ) -> Result<Self> {
        let mut scope = Self { db, state: None };
        if let (Some(state), Some(ctx)) = (observer, ctx) {
            if state.phase.load(Ordering::Acquire) == ABANDONED {
                state.metrics.0.skipped.fetch_add(1, Ordering::Relaxed);
                return Err(fail(503, "请求已取消"));
            }
            scope.state = Some(state.clone());
            scope
                .db
                .progress_handler(CHECK_OPS, Some(move || state.poll(&ctx)))?;
        }
        Ok(scope)
    }
}
impl Drop for Scope<'_> {
    fn drop(&mut self) {
        if let Some(state) = self.state.take() {
            // 错误、回滚和 panic 均先令闭包失效再归还租约，即便移除钩子失败也不会误杀下一笔读写。
            state.phase.store(FINISHED, Ordering::Release);
            if self.db.progress_handler(0, None::<fn() -> bool>).is_err() {
                state
                    .metrics
                    .0
                    .unhook_errors
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
    }
}
