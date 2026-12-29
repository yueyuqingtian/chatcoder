//! plan-20261219-native-master：异步 Singleflight 读请求合并器（00-ARCHITECTURE.md §4.2）。
//! 以规范化 `(route, scope, sorted_query)` 为键消除冷启动与切换风暴（Thundering Herd）：
//! 1. 共享任务独立 `tokio::spawn` 运行，任一等待者取消或超时不会中断其他等待者共享的查询；
//! 2. 任务结束（含 `Err` 与 panic）前先按 `flight_id` 移除登记项，绝不发生错误投毒；
//! 3. 支持按路由/全局/代次失效，配合 `WriteBatcher` 提交代次杜绝脏读。

use std::{
    collections::HashMap,
    future::Future,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::sync::watch;

/// 规范化读合并键；采用长度前缀编码，防止路由或参数中出现分隔符导致键碰撞。
#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub struct SingleflightKey {
    canonical: Arc<str>,
    route: Arc<str>,
}

impl SingleflightKey {
    /// 构建规范化键：查询参数自动按 `(key, value)` 字典序排序，确保 `?b=2&a=1` 与 `?a=1&b=2` 命中同一槽位。
    pub fn new(
        route: impl AsRef<str>,
        scope: impl AsRef<str>,
        query: impl IntoIterator<Item = (impl AsRef<str>, impl AsRef<str>)>,
    ) -> Self {
        let route_str = route.as_ref();
        let scope_str = scope.as_ref();
        let mut pairs: Vec<(String, String)> = query
            .into_iter()
            .map(|(k, v)| (k.as_ref().to_owned(), v.as_ref().to_owned()))
            .collect();
        pairs.sort();

        let mut buf = String::with_capacity(
            route_str.len() + scope_str.len() + pairs.len().saturating_mul(16) + 24,
        );
        push_segment(&mut buf, route_str);
        push_segment(&mut buf, scope_str);
        buf.push_str(&pairs.len().to_string());
        buf.push('|');
        for (k, v) in pairs {
            push_segment(&mut buf, &k);
            push_segment(&mut buf, &v);
        }
        Self {
            canonical: Arc::from(buf),
            route: Arc::from(route_str),
        }
    }

    /// 无查询参数时的快捷构造。
    pub fn simple(route: impl AsRef<str>, scope: impl AsRef<str>) -> Self {
        Self::new(route, scope, std::iter::empty::<(&str, &str)>())
    }

    pub fn as_str(&self) -> &str {
        &self.canonical
    }

    pub fn route(&self) -> &str {
        &self.route
    }
}

fn push_segment(buf: &mut String, part: &str) {
    buf.push_str(&part.len().to_string());
    buf.push(':');
    buf.push_str(part);
    buf.push('|');
}

/// 合并器自身异常（与业务错误 `E` 区分）。
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CoalesceError<E> {
    /// 业务查询返回错误（未缓存、未投毒，下次请求会重新执行）。
    Inner(E),
    /// 领导者任务发生 panic，已安全清理登记项。
    LeaderPanicked,
    /// 当前在途键数量达到上限，拒绝继续登记以防内存膨胀。
    CapacityExceeded,
    /// 共享结果通道在结束前异常关闭。
    ChannelClosed,
}

/// 单次调用的来源标记，便于遥测与单测验证。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FlightRole {
    Leader,
    Coalesced,
}

/// 单次合并调用结果。
#[derive(Clone, Debug)]
pub struct FlightOutcome<V> {
    pub value: V,
    pub role: FlightRole,
}

/// Singleflight 遥测快照（对接 `/api/diagnostics/performance`）。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SingleflightMetrics {
    pub requests: u64,
    pub leader_executions: u64,
    pub coalesced_hits: u64,
    pub errors: u64,
    pub panics: u64,
    pub invalidations: u64,
    pub capacity_rejections: u64,
    pub in_flight: usize,
}

impl SingleflightMetrics {
    /// 请求折叠率：`coalesced_hits / requests`（0.0–1.0）。
    pub fn coalesce_ratio(&self) -> f64 {
        if self.requests == 0 {
            0.0
        } else {
            self.coalesced_hits as f64 / self.requests as f64
        }
    }
}

type SharedResult<V, E> = Result<V, CoalesceError<E>>;

struct InFlight<V, E> {
    id: u64,
    rx: watch::Receiver<Option<SharedResult<V, E>>>,
}

struct Inner<V, E> {
    map: Mutex<HashMap<SingleflightKey, InFlight<V, E>>>,
    next_id: AtomicU64,
    max_in_flight: usize,
    requests: AtomicU64,
    leader_executions: AtomicU64,
    coalesced_hits: AtomicU64,
    errors: AtomicU64,
    panics: AtomicU64,
    invalidations: AtomicU64,
    capacity_rejections: AtomicU64,
}

/// 当领导者任务提前析构或发生 panic 时，按 `flight_id` 安全移除自身条目，不误删后续新任务。
struct FlightGuard<V: Clone + Send + Sync + 'static, E: Clone + Send + Sync + 'static> {
    inner: Arc<Inner<V, E>>,
    key: SingleflightKey,
    id: u64,
    tx: Option<watch::Sender<Option<SharedResult<V, E>>>>,
}

impl<V: Clone + Send + Sync + 'static, E: Clone + Send + Sync + 'static> FlightGuard<V, E> {
    fn complete(mut self, result: SharedResult<V, E>) {
        // 严格顺序：先从 map 移除（仅当 id 仍匹配），再唤醒等待者。
        // 这样唤醒瞬间新到达的请求一定会发起新查询，绝不会拿到旧结果或失败结果。
        self.remove_entry();
        if let Some(tx) = self.tx.take() {
            let _ = tx.send_replace(Some(result));
        }
    }

    fn remove_entry(&self) {
        let mut map = self.inner.map.lock().unwrap_or_else(|e| e.into_inner());
        if map.get(&self.key).is_some_and(|entry| entry.id == self.id) {
            map.remove(&self.key);
        }
    }
}

impl<V: Clone + Send + Sync + 'static, E: Clone + Send + Sync + 'static> Drop for FlightGuard<V, E> {
    fn drop(&mut self) {
        // 正常 complete() 会 take() tx；若任务在完成前意外 unwind，确保移除条目并通知所有等待者。
        if let Some(tx) = self.tx.take() {
            self.remove_entry();
            self.inner.panics.fetch_add(1, Ordering::Relaxed);
            self.inner.errors.fetch_add(1, Ordering::Relaxed);
            let _ = tx.send_replace(Some(Err(CoalesceError::LeaderPanicked)));
        }
    }
}

/// 并发安全的泛型异步读合并器。
pub struct Singleflight<V, E> {
    inner: Arc<Inner<V, E>>,
}

impl<V, E> Clone for Singleflight<V, E> {
    fn clone(&self) -> Self {
        Self {
            inner: self.inner.clone(),
        }
    }
}

impl<V, E> Default for Singleflight<V, E>
where
    V: Clone + Send + Sync + 'static,
    E: Clone + Send + Sync + 'static,
{
    fn default() -> Self {
        Self::new(4_096)
    }
}

impl<V, E> Singleflight<V, E>
where
    V: Clone + Send + Sync + 'static,
    E: Clone + Send + Sync + 'static,
{
    /// 创建带最大在途键上限的合并器。
    pub fn new(max_in_flight: usize) -> Self {
        Self {
            inner: Arc::new(Inner {
                map: Mutex::new(HashMap::new()),
                next_id: AtomicU64::new(1),
                max_in_flight: max_in_flight.max(1),
                requests: AtomicU64::new(0),
                leader_executions: AtomicU64::new(0),
                coalesced_hits: AtomicU64::new(0),
                errors: AtomicU64::new(0),
                panics: AtomicU64::new(0),
                invalidations: AtomicU64::new(0),
                capacity_rejections: AtomicU64::new(0),
            }),
        }
    }

    /// 合并执行只读异步工作。若同键已有在途任务，直接订阅共享结果；否则作为领导者独立 spawn。
    pub async fn execute<F, Fut>(
        &self,
        key: SingleflightKey,
        work: F,
    ) -> Result<FlightOutcome<V>, CoalesceError<E>>
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = Result<V, E>> + Send + 'static,
    {
        self.inner.requests.fetch_add(1, Ordering::Relaxed);
        let (role, mut rx) = {
            let mut map = self.inner.map.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = map.get(&key) {
                self.inner.coalesced_hits.fetch_add(1, Ordering::Relaxed);
                (FlightRole::Coalesced, existing.rx.clone())
            } else {
                if map.len() >= self.inner.max_in_flight {
                    self.inner
                        .capacity_rejections
                        .fetch_add(1, Ordering::Relaxed);
                    return Err(CoalesceError::CapacityExceeded);
                }
                let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
                let (tx, rx) = watch::channel(None);
                map.insert(
                    key.clone(),
                    InFlight {
                        id,
                        rx: rx.clone(),
                    },
                );
                self.inner.leader_executions.fetch_add(1, Ordering::Relaxed);
                let inner_for_task = self.inner.clone();
                let key_for_task = key;
                // 独立 spawn，使单个等待者取消（如 HTTP 超时/断连）绝不中断其他等待者的共享查询。
                tokio::spawn(async move {
                    let guard = FlightGuard {
                        inner: inner_for_task.clone(),
                        key: key_for_task,
                        id,
                        tx: Some(tx),
                    };
                    let outcome = work().await;
                    match outcome {
                        Ok(value) => guard.complete(Ok(value)),
                        Err(err) => {
                            inner_for_task.errors.fetch_add(1, Ordering::Relaxed);
                            guard.complete(Err(CoalesceError::Inner(err)));
                        }
                    }
                });
                (FlightRole::Leader, rx)
            }
        };

        let result = rx
            .wait_for(|slot| slot.is_some())
            .await
            .map_err(|_| CoalesceError::ChannelClosed)?;
        match (*result).clone() {
            Some(Ok(value)) => Ok(FlightOutcome { value, role }),
            Some(Err(err)) => Err(err),
            None => Err(CoalesceError::ChannelClosed),
        }
    }

    /// 精确失效某个在途键（写提交后调用）：新请求立刻绕开旧任务发起强读，旧等待者仍安全收尾。
    pub fn invalidate_key(&self, key: &SingleflightKey) -> bool {
        let removed = self
            .inner
            .map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(key)
            .is_some();
        if removed {
            self.inner.invalidations.fetch_add(1, Ordering::Relaxed);
        }
        removed
    }

    /// 失效指定路由模板下的全部在途键。
    pub fn invalidate_route(&self, route: &str) -> usize {
        let mut map = self.inner.map.lock().unwrap_or_else(|e| e.into_inner());
        let before = map.len();
        map.retain(|k, _| k.route() != route);
        let removed = before - map.len();
        if removed > 0 {
            self.inner
                .invalidations
                .fetch_add(removed as u64, Ordering::Relaxed);
        }
        removed
    }

    /// 失效全部在途键（如数据库刷新或全局缓存清空）。
    pub fn invalidate_all(&self) -> usize {
        let mut map = self.inner.map.lock().unwrap_or_else(|e| e.into_inner());
        let removed = map.len();
        map.clear();
        if removed > 0 {
            self.inner
                .invalidations
                .fetch_add(removed as u64, Ordering::Relaxed);
        }
        removed
    }

    /// 获取监控指标快照。
    pub fn metrics(&self) -> SingleflightMetrics {
        let in_flight = self
            .inner
            .map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        SingleflightMetrics {
            requests: self.inner.requests.load(Ordering::Relaxed),
            leader_executions: self.inner.leader_executions.load(Ordering::Relaxed),
            coalesced_hits: self.inner.coalesced_hits.load(Ordering::Relaxed),
            errors: self.inner.errors.load(Ordering::Relaxed),
            panics: self.inner.panics.load(Ordering::Relaxed),
            invalidations: self.inner.invalidations.load(Ordering::Relaxed),
            capacity_rejections: self.inner.capacity_rejections.load(Ordering::Relaxed),
            in_flight,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::sync::Notify;

    #[test]
    fn canonical_key_sorts_query_and_prevents_delimiter_collision() {
        let k1 = SingleflightKey::new("/api/sessions", "proj:1", [("b", "2"), ("a", "1")]);
        let k2 = SingleflightKey::new("/api/sessions", "proj:1", [("a", "1"), ("b", "2")]);
        assert_eq!(k1, k2);

        let left = SingleflightKey::simple("/api/a|b", "c");
        let right = SingleflightKey::simple("/api/a", "b|c");
        assert_ne!(left, right);
    }

    #[tokio::test]
    async fn coalesces_concurrent_reads_into_single_execution() {
        let sf: Singleflight<String, String> = Singleflight::default();
        let runs = Arc::new(AtomicU64::new(0));
        let gate = Arc::new(Notify::new());
        let key = SingleflightKey::simple("/api/models", "desktop");

        let mut handles = Vec::new();
        for _ in 0..8 {
            let sf = sf.clone();
            let runs = runs.clone();
            let gate = gate.clone();
            let key = key.clone();
            handles.push(tokio::spawn(async move {
                sf.execute(key, move || async move {
                    runs.fetch_add(1, Ordering::SeqCst);
                    gate.notified().await;
                    Ok("catalog-v1".to_owned())
                })
                .await
                .unwrap()
            }));
        }

        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        gate.notify_waiters();

        let mut leaders = 0;
        let mut coalesced = 0;
        for h in handles {
            let out = h.await.unwrap();
            assert_eq!(out.value, "catalog-v1");
            match out.role {
                FlightRole::Leader => leaders += 1,
                FlightRole::Coalesced => coalesced += 1,
            }
        }
        assert_eq!(leaders, 1);
        assert_eq!(coalesced, 7);
        let m = sf.metrics();
        assert_eq!(m.in_flight, 0);
        assert!((m.coalesce_ratio() - 0.875).abs() < 1e-6);
    }

    #[tokio::test]
    async fn cancelled_waiter_does_not_abort_shared_work() {
        let sf: Singleflight<i32, String> = Singleflight::default();
        let gate = Arc::new(Notify::new());
        let key = SingleflightKey::simple("/api/projects", "default");

        let sf1 = sf.clone();
        let g1 = gate.clone();
        let k1 = key.clone();
        let leader = tokio::spawn(async move {
            sf1.execute(k1, move || async move {
                g1.notified().await;
                Ok(42)
            })
            .await
        });
        tokio::time::sleep(Duration::from_millis(15)).await;

        let sf2 = sf.clone();
        let k2 = key.clone();
        let follower = tokio::spawn(async move {
            sf2.execute(k2, || async { Ok(99) }).await
        });
        tokio::time::sleep(Duration::from_millis(15)).await;

        // 取消领导者等待句柄，不应打断共享任务，也不应影响跟随者拿到 42。
        leader.abort();
        let _ = leader.await;
        gate.notify_waiters();

        let res = follower.await.unwrap().unwrap();
        assert_eq!(res.value, 42);
        assert_eq!(res.role, FlightRole::Coalesced);
        assert_eq!(sf.metrics().in_flight, 0);
    }

    #[tokio::test]
    async fn errors_and_panics_are_never_poisoned() {
        let sf: Singleflight<u32, String> = Singleflight::default();
        let key = SingleflightKey::simple("/api/usage", "p1");

        let first = sf
            .execute(key.clone(), || async { Err("db_busy".to_owned()) })
            .await;
        assert_eq!(first.unwrap_err(), CoalesceError::Inner("db_busy".to_owned()));

        let panicked = sf
            .execute(key.clone(), || async {
                panic!("boom");
            })
            .await;
        assert_eq!(panicked.unwrap_err(), CoalesceError::LeaderPanicked);

        let recovered = sf.execute(key, || async { Ok(7) }).await.unwrap();
        assert_eq!(recovered.value, 7);
        assert_eq!(recovered.role, FlightRole::Leader);
        let m = sf.metrics();
        assert_eq!(m.panics, 1);
        assert_eq!(m.errors, 2);
        assert_eq!(m.in_flight, 0);
    }

    #[tokio::test]
    async fn invalidation_allows_fresh_read_without_corrupting_old_waiter() {
        let sf: Singleflight<u32, String> = Singleflight::default();
        let old_gate = Arc::new(Notify::new());
        let key = SingleflightKey::simple("/api/sessions", "p1");

        let sf_old = sf.clone();
        let og = old_gate.clone();
        let k_old = key.clone();
        let old_req = tokio::spawn(async move {
            sf_old
                .execute(k_old, move || async move {
                    og.notified().await;
                    Ok(1)
                })
                .await
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(15)).await;

        assert_eq!(sf.invalidate_route("/api/sessions"), 1);
        let fresh = sf.execute(key, || async { Ok(2) }).await.unwrap();
        assert_eq!(fresh.value, 2);

        old_gate.notify_waiters();
        assert_eq!(old_req.await.unwrap().value, 1);
        assert_eq!(sf.metrics().in_flight, 0);
        assert_eq!(sf.metrics().invalidations, 1);
    }
}
