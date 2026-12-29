//! plan-20261217-kernel：把大文件与交互分开限流，停止/审批不排在导入之后。
//! 入口只使用已验证路径与宿主创建的身份。追踪不接受客户端伪造的请求头。
use crate::{
    kernel::{Group, Route},
    store::*,
};
use axum::{
    extract::Request,
    http::{HeaderValue, Method},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, TryAcquireError, watch};

#[derive(Clone)]
pub struct Supervisor(Arc<Runtime>);
struct Runtime {
    lanes: BTreeMap<Group, Lane>,
    health: crate::health_ctrl::HealthController,
    serial: AtomicU64,
    admission_closed: Arc<AtomicBool>,
    closing: watch::Sender<bool>,
}
fn lane_group(group: Group) -> crate::health_ctrl::LaneGroup {
    use crate::health_ctrl::LaneGroup;
    match group {
        Group::Control => LaneGroup::Control,
        Group::Interactive => LaneGroup::Interactive,
        Group::Analytics => LaneGroup::Analytics,
        Group::Transfer => LaneGroup::Transfer,
        Group::Index => LaneGroup::Index,
        Group::Probe => LaneGroup::Probe,
        Group::Stream => LaneGroup::Stream,
    }
}
impl Drop for Runtime {
    fn drop(&mut self) {
        // A detached blocking context must fail closed if the host disappears.
        self.admission_closed.store(true, Ordering::SeqCst);
    }
}
struct Lane {
    slots: Arc<Semaphore>,
    rejected: AtomicU64,
    expired: AtomicU64,
}
impl Default for Supervisor {
    fn default() -> Self {
        let lanes = Group::ALL
            .into_iter()
            .map(|group| {
                (
                    group,
                    Lane {
                        slots: Arc::new(Semaphore::new(group.capacity())),
                        rejected: AtomicU64::default(),
                        expired: AtomicU64::default(),
                    },
                )
            })
            .collect();
        Self(Arc::new(Runtime {
            lanes,
            health: crate::health_ctrl::HealthController::default(),
            serial: AtomicU64::new(1),
            admission_closed: Arc::new(AtomicBool::new(false)),
            closing: watch::channel(false).0,
        }))
    }
}

#[derive(Clone)]
pub struct RequestContext {
    pub id: u64,
    pub route: &'static str,
    pub plugin: &'static str,
    pub deadline: Option<tokio::time::Instant>,
    admission_closed: Arc<AtomicBool>,
}
tokio::task_local! {static CONTEXT:RequestContext;}
pub fn active() -> Option<RequestContext> {
    CONTEXT.try_with(Clone::clone).ok()
}
#[cfg(test)]
pub(crate) async fn scoped_read<F: std::future::Future>(host: &Supervisor, work: F) -> F::Output {
    let ctx = RequestContext {
        id: 1,
        route: "/api/turns/sessions/{session_id}/messages/search",
        plugin: "test",
        deadline: Some(tokio::time::Instant::now() + Duration::from_secs(30)),
        admission_closed: host.0.admission_closed.clone(),
    };
    CONTEXT.scope(ctx, work).await
}
impl RequestContext {
    // 单调关闭信号。不在 SQLite 执行回调中等待异步锁。
    pub(crate) fn is_closing(&self) -> bool {
        self.admission_closed.load(Ordering::SeqCst)
    }
    pub fn check(&self) -> Result<()> {
        if self.is_closing() {
            return Err(fail(503, "工作台正在关闭"));
        }
        if self
            .deadline
            .is_some_and(|d| d <= tokio::time::Instant::now())
        {
            return Err(fail(504, "查询已超过请求期限"));
        }
        Ok(())
    }
}
impl Supervisor {
    pub fn close(&self) {
        // This store seals admission; the original async notification follows it.
        self.0.admission_closed.store(true, Ordering::SeqCst);
        self.0.closing.send_replace(true);
    }

    pub(crate) fn is_closing(&self) -> bool {
        self.0.admission_closed.load(Ordering::SeqCst)
    }
    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.0.closing.subscribe()
    }
    pub fn snapshot(&self) -> V {
        V::Array(self.0.lanes.iter().map(|(group,lane)|json!({
            "group":group.name(),"capacity":group.capacity(),"active":group.capacity()-lane.slots.available_permits(),
            "rejected":lane.rejected.load(Ordering::Relaxed),"expired":lane.expired.load(Ordering::Relaxed)
        })).collect())
    }
    pub fn health_snapshot(&self) -> V {
        self.0.health.snapshot().to_diagnostics_value()
    }
    fn enter(&self, group: Group) -> Result<OwnedSemaphorePermit> {
        if self.is_closing() {
            return Err(fail(503, "工作台正在关闭"));
        }
        let lane = &self.0.lanes[&group];
        self.finish_admission(lane, lane.slots.clone().try_acquire_owned())
    }

    fn finish_admission(
        &self,
        lane: &Lane,
        candidate: std::result::Result<OwnedSemaphorePermit, TryAcquireError>,
    ) -> Result<OwnedSemaphorePermit> {
        // The second load is the admit/saturation decision. If close won, a
        // tentative permit drops here and this is not a saturation rejection.
        if self.is_closing() {
            return Err(fail(503, "工作台正在关闭"));
        }
        candidate.map_err(|_| {
            lane.rejected.fetch_add(1, Ordering::Relaxed);
            fail(503, "该类操作繁忙，请稍后重试")
        })
    }
    pub fn stream(&self) -> Result<OwnedSemaphorePermit> {
        self.enter(Group::Stream)
    }
    pub async fn serve(&self, route: Route, mut request: Request, next: Next) -> Response {
        let deadline = if matches!(*request.method(), Method::GET | Method::HEAD) {
            route
                .read_deadline_ms()
                .map(|ms| tokio::time::Instant::now() + Duration::from_millis(ms))
        } else {
            None
        };
        let ctx = RequestContext {
            id: self.0.serial.fetch_add(1, Ordering::Relaxed),
            route: route.path,
            plugin: route.plugin,
            deadline,
            admission_closed: self.0.admission_closed.clone(),
        };
        let id = format!("{}-{}-{}", std::process::id(), ctx.plugin, ctx.id);
        request.extensions_mut().insert(ctx.clone());
        let mut response = match self.enter(route.group) {
            Err(err) => err.into_response(),
            Ok(_permit) => match self.0.health.try_acquire(lane_group(route.group)) {
                Err(gate) => {
                    self.0.lanes[&route.group].rejected.fetch_add(1, Ordering::Relaxed);
                    let mut reply = fail(gate.status, "该类操作繁忙或保护中，请稍后重试").into_response();
                    if let Ok(val) = HeaderValue::from_str(&gate.retry_after_secs.to_string()) {
                        reply.headers_mut().insert(axum::http::header::RETRY_AFTER, val);
                    }
                    reply
                }
                Ok(health_permit) => {
                    let work = CONTEXT.scope(ctx, next.run(request));
                    let reply = match deadline {
                        None => work.await,
                        Some(end) => match tokio::time::timeout_at(end, work).await {
                            Ok(reply) => reply,
                            Err(_) => {
                                self.0.lanes[&route.group]
                                    .expired
                                    .fetch_add(1, Ordering::Relaxed);
                                fail(504, "查询超时，请缩小范围后重试").into_response()
                            }
                        },
                    };
                    let latency = health_permit.elapsed();
                    let status = reply.status().as_u16();
                    // 503 可能来自可选能力未配置（如未装 Git）、插件停用或局部限流；
                    // 仅将真实服务端异常（500/502/504 等非 503 的 5xx）计入通道熔断器，
                    // 防止单个子域缺依赖误熔断整条 Interactive 通道。
                    let healthy = status < 500 || status == 503;
                    health_permit.finish(healthy, latency);
                    reply
                }
            },
        };
        if let Ok(value) = HeaderValue::from_str(&id) {
            response
                .headers_mut()
                .insert("x-chatcoder-request-id", value);
        }
        response
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn independent_limits_and_shutdown() {
        let host = Supervisor::default();
        let mut signal = host.subscribe();
        let permits = (0..Group::Transfer.capacity())
            .map(|_| host.enter(Group::Transfer).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(host.enter(Group::Transfer).unwrap_err().0, 503);
        assert!(host.enter(Group::Control).is_ok());
        drop(permits);
        assert!(host.enter(Group::Transfer).is_ok());
        host.close();
        signal.changed().await.unwrap();
        assert!(*signal.borrow());
        assert!(host.stream().is_err());
    }
    #[test]
    fn reports_do_not_starve_control_or_interactive_work() {
        let host = Supervisor::default();
        let reports = (0..Group::Analytics.capacity()).map(|_|host.enter(Group::Analytics).unwrap()).collect::<Vec<_>>();
        assert_eq!(host.enter(Group::Analytics).unwrap_err().0, 503);
        assert!(host.enter(Group::Control).is_ok());
        assert!(host.enter(Group::Interactive).is_ok());
        drop(reports);
        assert!(host.enter(Group::Analytics).is_ok());
    }
    #[test]
    fn closing_during_permit_acquisition_is_not_saturation_or_admission() {
        let host = Supervisor::default();
        let lane = &host.0.lanes[&Group::Control];
        let held = (0..Group::Control.capacity() - 1)
            .map(|_| host.enter(Group::Control).unwrap())
            .collect::<Vec<_>>();
        let obtained = lane.slots.clone().try_acquire_owned();
        let exhausted = lane.slots.clone().try_acquire_owned();
        assert!(obtained.is_ok() && exhausted.is_err());
        host.close();
        assert_eq!(host.finish_admission(lane, obtained).unwrap_err().0, 503);
        assert_eq!(host.finish_admission(lane, exhausted).unwrap_err().0, 503);
        // The tentative permit is returned; already admitted work owns its permits.
        assert_eq!(lane.slots.available_permits(), 1);
        assert_eq!(lane.rejected.load(Ordering::Relaxed), 0);
        assert!(host.stream().is_err());
        assert!(*host.subscribe().borrow());
        drop(held);
        assert_eq!(lane.slots.available_permits(), Group::Control.capacity());
    }

    #[test]
    fn late_read_context_observes_sticky_stop_and_host_drop_fails_closed() {
        let host = Supervisor::default();
        host.close();
        let context = RequestContext {
            id: 1,
            route: "/api/health",
            plugin: "test",
            deadline: Some(tokio::time::Instant::now()),
            admission_closed: host.0.admission_closed.clone(),
        };
        assert!(context.is_closing());
        assert_eq!(context.check().unwrap_err().0, 503);
        let early_host = Supervisor::default();
        let early = RequestContext {
            deadline: None,
            admission_closed: early_host.0.admission_closed.clone(),
            ..context
        };
        assert!(early.check().is_ok());
        drop(early_host);
        assert!(early.is_closing());
        assert_eq!(early.check().unwrap_err().0, 503);
    }

    #[tokio::test]
    async fn expired_context_does_not_enter_database() {
        let host = Supervisor::default();
        let context = RequestContext {
            id: 1,
            route: "/api/health",
            plugin: "test",
            admission_closed: host.0.admission_closed.clone(),
            deadline: Some(tokio::time::Instant::now()),
        };
        CONTEXT
            .scope(context, async {
                assert_eq!(active().unwrap().check().unwrap_err().0, 504);
            })
            .await;
        assert!(active().is_none());
    }

    #[test]
    fn domain_503_does_not_trip_interactive_circuit_breaker() {
        let host = Supervisor::default();
        for _ in 0..8 {
            let permit = host.0.health.try_acquire(lane_group(Group::Interactive)).unwrap();
            let status = 503u16;
            permit.finish(status < 500 || status == 503, Duration::from_millis(2));
        }
        assert!(host.0.health.try_acquire(lane_group(Group::Interactive)).is_ok());
    }
}
