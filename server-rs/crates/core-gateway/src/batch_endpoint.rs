//! plan-20261219-native-master：只读白名单合批接口 `POST /api/batch`（00-ARCHITECTURE.md §4.3）。
//! 安全边界：仅放行显式登记的 GET/HEAD 白名单；每条子请求针对外层可信 `CallerScope` 独立校验权限；
//! 禁止 `/api/batch` 递归、`/api/debug/*`、路径穿越与编码绕过；单条失败/超时/panic 完全隔离。

use axum::{Json, http::StatusCode, response::{IntoResponse, Response}};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{sync::Semaphore, task::JoinSet};

pub const BATCH_ROUTE: &str = "/api/batch";
pub const DEFAULT_MAX_SUBREQUESTS: usize = 16;
pub const DEFAULT_MAX_CONCURRENCY: usize = 4;
pub const DEFAULT_SUBREQUEST_TIMEOUT_MS: u64 = 5_000;
pub const DEFAULT_BATCH_TIMEOUT_MS: u64 = 10_000;
pub const BATCH_BODY_LIMIT: usize = 64 * 1024;

/// 外部网关鉴权后构造的可信调用者作用域；子请求无权自行提升权限。
#[derive(Clone, Debug)]
pub struct CallerScope {
    pub request_id: String,
    pub origin_allowed: bool,
    pub desktop_authenticated: bool,
    pub scoped_authorized: bool,
    pub granted_capabilities: BTreeSet<String>,
}

impl CallerScope {
    pub fn has_capability(&self, name: &str) -> bool { self.granted_capabilities.contains(name) }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BatchRequest { pub requests: Vec<BatchSubRequest> }

/// 单条子请求描述（故意不接收任意 headers，杜绝越权头注入）。
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BatchSubRequest {
    pub id: String,
    #[serde(default = "default_get")]
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub query: BTreeMap<String, String>,
}

fn default_get() -> String { "GET".to_owned() }

#[derive(Clone, Debug)]
pub struct AuthorizedSubRequest {
    pub id: String,
    pub method: String,
    pub template: &'static str,
    pub path: String,
    pub ids: BTreeMap<String, String>,
    pub query: BTreeMap<String, String>,
    pub timeout: Duration,
}

#[derive(Clone, Debug)]
pub struct SubExecutionOutput {
    pub status: u16,
    pub body: Value,
    pub error: Option<BatchSubError>,
    pub retry_after_ms: Option<u64>,
}

impl SubExecutionOutput {
    pub fn ok(body: Value) -> Self { Self { status: 200, body, error: None, retry_after_ms: None } }
    pub fn failure(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { status, body: Value::Null, error: Some(BatchSubError { code: code.into(), message: message.into() }), retry_after_ms: None }
    }
    pub fn with_retry_after(mut self, retry_after_ms: u64) -> Self { self.retry_after_ms = Some(retry_after_ms); self }
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
pub struct BatchSubError { pub code: String, pub message: String }

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BatchSubResponse {
    pub id: String,
    pub status: u16,
    pub ok: bool,
    pub elapsed_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub body: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<BatchSubError>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BatchResponse {
    pub results: Vec<BatchSubResponse>,
    pub total_elapsed_ms: f64,
    pub succeeded: usize,
    pub failed: usize,
    pub rejected: usize,
    pub max_concurrency: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchValidationError { pub code: &'static str, pub message: String }

#[derive(Clone, Copy, Debug)]
pub struct AllowlistEntry {
    pub template: &'static str,
    pub allow_head: bool,
    pub requires_host_origin: bool,
    pub requires_scoped_auth: bool,
    /// 查询串含有该键时同样要求 `scoped_authorized`（对齐 `/api/profiles?session_id=...`）。
    pub scoped_if_query_key: Option<&'static str>,
    pub required_capability: Option<&'static str>,
    pub timeout_ms: u64,
}

const fn allow(template: &'static str, timeout_ms: u64) -> AllowlistEntry {
    AllowlistEntry { template, allow_head: true, requires_host_origin: false, requires_scoped_auth: false, scoped_if_query_key: None, required_capability: None, timeout_ms }
}

pub const DEFAULT_ALLOWLIST: &[AllowlistEntry] = &[
    allow("/api/health", 2_000),
    allow("/api/projects", 5_000),
    allow("/api/sessions", 5_000),
    allow("/api/sessions/{session_id}", 5_000),
    // plan-ui02-1 摘要只读四项复用原路由，禁止将控制回合或文件写入混入同批。
    AllowlistEntry { requires_host_origin: true, ..allow("/api/turns/sessions/{session_id}", 5_000) },
    AllowlistEntry { requires_host_origin: true, ..allow("/api/turns/sessions/{session_id}/tasks", 5_000) },
    AllowlistEntry { requires_host_origin: true, ..allow("/api/turns/sessions/{session_id}/products", 5_000) },
    AllowlistEntry { requires_host_origin: true, ..allow("/api/turns/sessions/{session_id}/subagents", 5_000) },
    allow("/api/models", 5_000),
    allow("/api/providers", 5_000),
    AllowlistEntry { scoped_if_query_key: Some("session_id"), ..allow("/api/profiles", 5_000) },
    AllowlistEntry { requires_scoped_auth: true, ..allow("/api/profiles/sessions/{session_id}/profile", 5_000) },
    allow("/api/approvals/pending", 3_000),
    allow("/api/sessions/unread", 3_000),
    AllowlistEntry { allow_head: false, requires_host_origin: true, ..allow("/api/diagnostics/performance", 3_000) },
];

#[derive(Clone, Debug)]
pub struct BatchConfig {
    pub allowlist: Vec<AllowlistEntry>,
    pub max_subrequests: usize,
    pub max_concurrency: usize,
    pub max_query_entries: usize,
    pub batch_timeout: Duration,
    pub default_subrequest_timeout: Duration,
}

impl Default for BatchConfig {
    fn default() -> Self {
        Self {
            allowlist: DEFAULT_ALLOWLIST.to_vec(),
            max_subrequests: DEFAULT_MAX_SUBREQUESTS,
            max_concurrency: DEFAULT_MAX_CONCURRENCY,
            max_query_entries: 24,
            batch_timeout: Duration::from_millis(DEFAULT_BATCH_TIMEOUT_MS),
            default_subrequest_timeout: Duration::from_millis(DEFAULT_SUBREQUEST_TIMEOUT_MS),
        }
    }
}

pub trait BatchExecutor: Send + Sync + 'static {
    fn execute(&self, req: AuthorizedSubRequest, caller: CallerScope) -> Pin<Box<dyn Future<Output = SubExecutionOutput> + Send>>;
}

pub fn validate_batch_envelope(req: &BatchRequest, cfg: &BatchConfig) -> Result<(), BatchValidationError> {
    if req.requests.len() > cfg.max_subrequests {
        return Err(BatchValidationError { code: "batch_too_large", message: format!("单次合批最多允许 {} 条子请求", cfg.max_subrequests) });
    }
    let mut seen = BTreeSet::new();
    for item in &req.requests {
        if item.id.is_empty() || item.id.len() > 64 || item.id.chars().any(char::is_control) {
            return Err(BatchValidationError { code: "invalid_subrequest_id", message: "子请求 id 必须为 1–64 字符且不含控制字符".into() });
        }
        if !seen.insert(item.id.as_str()) {
            return Err(BatchValidationError { code: "duplicate_subrequest_id", message: format!("重复的子请求 id：{}", item.id) });
        }
    }
    Ok(())
}

fn is_safe_path(path: &str) -> bool {
    if !path.starts_with("/api/")
        || path == BATCH_ROUTE
        || path.starts_with("/api/batch/")
        || path.starts_with("/api/debug/")
        || path.contains(['?', '#', '\\'])
        || path.contains("//")
        || path.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") {
        return false;
    }
    !path.split('/').any(|seg| seg == "." || seg == "..")
}

fn match_template(template: &str, path: &str) -> Option<BTreeMap<String, String>> {
    // plan-ui02-1 静态路径直接比对，动态路径逐段消费，避免每次候选匹配构造两个向量。
    if !template.contains('{') {
        return (template == path).then(BTreeMap::new);
    }
    let mut actual_segments = path.split('/');
    let mut ids = BTreeMap::new();
    for tpl in template.split('/') {
        let actual = actual_segments.next()?;
        if let Some(name) = tpl.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
            if actual.is_empty() || actual.len() > 256 { return None; }
            ids.insert(name.to_owned(), actual.to_owned());
        } else if tpl != actual {
            return None;
        }
    }
    if actual_segments.next().is_some() { return None; }
    Some(ids)
}

fn err_sub(id: String, status: u16, elapsed_ms: f64, template: Option<String>, code: &str, message: &str, retry_after_ms: Option<u64>) -> BatchSubResponse {
    BatchSubResponse { id, status, ok: false, elapsed_ms, template, body: Value::Null, error: Some(BatchSubError { code: code.into(), message: message.into() }), retry_after_ms }
}

fn authorize_subrequest(item: &BatchSubRequest, caller: &CallerScope, cfg: &BatchConfig) -> Result<AuthorizedSubRequest, BatchSubResponse> {
    let reject = |status: u16, code: &str, msg: &str| err_sub(item.id.clone(), status, 0.0, None, code, msg, None);
    let method = item.method.trim().to_ascii_uppercase();
    if method != "GET" && method != "HEAD" {
        return Err(reject(405, "batch_read_only", "合批接口仅允许只读 GET/HEAD 子请求"));
    }
    if item.query.len() > cfg.max_query_entries || item.query.iter().any(|(k, v)| k.is_empty() || k.len() > 128 || v.len() > 1024) {
        return Err(reject(400, "invalid_query", "子请求查询参数超出允许范围"));
    }
    if !is_safe_path(&item.path) {
        return Err(reject(403, "path_not_allowed", "子请求路径不在安全允许范围内"));
    }
    let Some((entry, ids)) = cfg.allowlist.iter().find_map(|e| match_template(e.template, &item.path).map(|ids| (*e, ids))) else {
        return Err(reject(403, "route_not_allowlisted", "该路由未纳入只读合批白名单"));
    };
    if method == "HEAD" && !entry.allow_head {
        return Err(reject(405, "method_not_allowed", "该子请求路由不支持 HEAD"));
    }
    if entry.requires_host_origin && !caller.origin_allowed {
        return Err(reject(403, "origin_forbidden", "请从本机工作台发起请求"));
    }
    let needs_scope = entry.requires_scoped_auth || entry.scoped_if_query_key.is_some_and(|k| item.query.contains_key(k));
    if needs_scope && !caller.scoped_authorized {
        return Err(reject(403, "scoped_auth_required", "缺少有效的宿主项目操作授权"));
    }
    if let Some(cap) = entry.required_capability {
        if !caller.has_capability(cap) {
            return Err(reject(403, "capability_missing", "缺少该接口所需授权能力"));
        }
    }
    let timeout = if entry.timeout_ms > 0 { Duration::from_millis(entry.timeout_ms) } else { cfg.default_subrequest_timeout };
    Ok(AuthorizedSubRequest { id: item.id.clone(), method, template: entry.template, path: item.path.clone(), ids, query: item.query.clone(), timeout })
}

/// 并发有界执行整批只读子请求，保持原始顺序并隔离子项失败。
pub async fn run_batch<E: BatchExecutor>(
    request: BatchRequest,
    caller: CallerScope,
    cfg: &BatchConfig,
    executor: Arc<E>,
) -> Result<BatchResponse, BatchValidationError> {
    let batch_started = Instant::now();
    validate_batch_envelope(&request, cfg)?;
    let max_concurrency = cfg.max_concurrency.max(1);
    let mut slots: Vec<Option<BatchSubResponse>> = vec![None; request.requests.len()];
    let mut rejected = 0usize;
    let semaphore = Arc::new(Semaphore::new(max_concurrency));
    let batch_deadline = tokio::time::Instant::now() + cfg.batch_timeout;
    let mut tasks: JoinSet<(usize, BatchSubResponse)> = JoinSet::new();

    for (idx, item) in request.requests.iter().enumerate() {
        match authorize_subrequest(item, &caller, cfg) {
            Err(denied) => { rejected += 1; slots[idx] = Some(denied); }
            Ok(auth_req) => {
                let (id, template, timeout) = (auth_req.id.clone(), auth_req.template.to_owned(), auth_req.timeout);
                let (sem, exec, caller) = (semaphore.clone(), executor.clone(), caller.clone());
                tasks.spawn(async move {
                    let started = Instant::now();
                    let permit = match tokio::time::timeout_at(batch_deadline, sem.acquire_owned()).await {
                        Ok(Ok(p)) => p,
                        _ => return (idx, err_sub(id, 504, started.elapsed().as_secs_f64() * 1000.0, Some(template), "batch_deadline_exceeded", "等待合批并发槽位超时", Some(500))),
                    };
                    let deadline = (tokio::time::Instant::now() + timeout).min(batch_deadline);
                    let result = tokio::time::timeout_at(deadline, exec.execute(auth_req, caller)).await;
                    drop(permit);
                    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
                    let sub = match result {
                        Ok(out) => BatchSubResponse { id, status: out.status, ok: (200..300).contains(&out.status), elapsed_ms, template: Some(template), body: out.body, error: out.error, retry_after_ms: out.retry_after_ms },
                        Err(_) => err_sub(id, 504, elapsed_ms, Some(template), "subrequest_timeout", "子请求执行超时", Some(1_000)),
                    };
                    (idx, sub)
                });
            }
        }
    }
    let fallback_ids: Vec<(usize, String)> = request.requests.iter().enumerate().filter(|(i, _)| slots[*i].is_none()).map(|(i, r)| (i, r.id.clone())).collect();
    while let Some(joined) = tasks.join_next().await {
        if let Ok((idx, sub)) = joined { slots[idx] = Some(sub); }
    }
    // 任务 panic 留在未填充槽位中，统一补 500，绝不影响兄弟结果顺序。
    for (idx, id) in fallback_ids {
        if slots[idx].is_none() {
            slots[idx] = Some(err_sub(id, 500, 0.0, None, "subrequest_panicked", "子请求执行异常中断", None));
        }
    }
    let results: Vec<BatchSubResponse> = slots.into_iter().flatten().collect();
    let succeeded = results.iter().filter(|r| r.ok).count();
    let failed = results.len() - succeeded;
    Ok(BatchResponse { results, total_elapsed_ms: batch_started.elapsed().as_secs_f64() * 1000.0, succeeded, failed, rejected, max_concurrency })
}

/// Axum HTTP 适配器辅助函数（Wave 2 挂载 `POST /api/batch` 时可直接调用）。
pub async fn handle_batch_http<E: BatchExecutor>(raw_body: &[u8], caller: CallerScope, cfg: &BatchConfig, executor: Arc<E>) -> Response {
    if raw_body.len() > BATCH_BODY_LIMIT {
        return (StatusCode::PAYLOAD_TOO_LARGE, Json(json!({"error":{"code":"batch_body_too_large","message":"合批请求体超出上限"}}))).into_response();
    }
    let parsed: BatchRequest = match serde_json::from_slice(raw_body) {
        Ok(req) => req,
        Err(_) => return (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({"error":{"code":"invalid_batch_json","message":"无法解析合批请求体"}}))).into_response(),
    };
    match run_batch(parsed, caller, cfg, executor).await {
        Ok(resp) => (StatusCode::OK, [(axum::http::header::CACHE_CONTROL, "no-store")], Json(resp)).into_response(),
        Err(err) => (StatusCode::BAD_REQUEST, Json(json!({"error":{"code":err.code,"message":err.message}}))).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct MockExec { in_flight: Arc<AtomicUsize>, peak: Arc<AtomicUsize> }
    impl BatchExecutor for MockExec {
        fn execute(&self, req: AuthorizedSubRequest, _caller: CallerScope) -> Pin<Box<dyn Future<Output = SubExecutionOutput> + Send>> {
            let cur = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            let mut prev = self.peak.load(Ordering::SeqCst);
            while cur > prev {
                match self.peak.compare_exchange_weak(prev, cur, Ordering::SeqCst, Ordering::SeqCst) {
                    Ok(_) => break,
                    Err(a) => prev = a,
                }
            }
            let inf = self.in_flight.clone();
            Box::pin(async move {
                let out = match req.path.as_str() {
                    "/api/projects" | "/api/models" | "/api/approvals/pending" => {
                        tokio::time::sleep(Duration::from_millis(12)).await;
                        SubExecutionOutput::ok(json!({"path": req.path}))
                    }
                    "/api/sessions/unread" => SubExecutionOutput::failure(503, "service_busy", "暂不可用").with_retry_after(1_500),
                    "/api/sessions/s1" => SubExecutionOutput::ok(json!({"id": req.ids.get("session_id")})),
                    _ => SubExecutionOutput::failure(404, "not_found", "不存在"),
                };
                inf.fetch_sub(1, Ordering::SeqCst);
                out
            })
        }
    }
    fn req_item(id: &str, method: &str, path: &str, query: BTreeMap<String, String>) -> BatchSubRequest {
        BatchSubRequest { id: id.into(), method: method.into(), path: path.into(), query }
    }
    fn caller(scoped: bool, origin: bool) -> CallerScope {
        CallerScope { request_id: "r1".into(), origin_allowed: origin, desktop_authenticated: true, scoped_authorized: scoped, granted_capabilities: BTreeSet::new() }
    }

    #[tokio::test]
    async fn isolates_503_and_enforces_read_only_and_scope_boundaries() {
        let exec = Arc::new(MockExec { in_flight: Arc::default(), peak: Arc::default() });
        let cfg = BatchConfig { max_concurrency: 2, ..Default::default() };
        let req = BatchRequest { requests: vec![
            req_item("proj", "GET", "/api/projects", BTreeMap::new()),
            req_item("busy", "GET", "/api/sessions/unread", BTreeMap::new()),
            req_item("write", "POST", "/api/projects", BTreeMap::new()),
            req_item("scope", "GET", "/api/profiles", BTreeMap::from([("session_id".into(), "42".into())])),
            req_item("trav", "GET", "/api/sessions/%2e%2e/secret", BTreeMap::new()),
            req_item("rec", "GET", "/api/batch", BTreeMap::new()),
            req_item("sess", "GET", "/api/sessions/s1", BTreeMap::new()),
            req_item("mod", "GET", "/api/models", BTreeMap::new()),
            req_item("app", "GET", "/api/approvals/pending", BTreeMap::new()),
        ] };
        let resp = run_batch(req, caller(false, true), &cfg, exec.clone()).await.unwrap();
        assert_eq!((resp.results.len(), resp.succeeded, resp.failed, resp.rejected), (9, 4, 5, 4));
        assert!(exec.peak.load(Ordering::SeqCst) <= 2);
        assert_eq!((resp.results[1].status, resp.results[1].retry_after_ms), (503, Some(1_500)));
        assert_eq!((resp.results[2].status, resp.results[3].status, resp.results[4].status, resp.results[5].status), (405, 403, 403, 403));
        assert_eq!(resp.results[6].body, json!({"id": "s1"}));
        let roundtrip: BatchResponse = serde_json::from_str(&serde_json::to_string(&resp).unwrap()).unwrap();
        assert_eq!(roundtrip.results[0].template.as_deref(), Some("/api/projects"));
    }

    #[tokio::test]
    async fn enforces_origin_timeout_and_duplicate_id_checks() {
        struct SlowExec;
        impl BatchExecutor for SlowExec {
            fn execute(&self, req: AuthorizedSubRequest, _caller: CallerScope) -> Pin<Box<dyn Future<Output = SubExecutionOutput> + Send>> {
                Box::pin(async move {
                    if req.path == "/api/models" { tokio::time::sleep(Duration::from_millis(80)).await; }
                    SubExecutionOutput::ok(json!({"path": req.path}))
                })
            }
        }
        let mut cfg = BatchConfig::default();
        for e in &mut cfg.allowlist { if e.template == "/api/models" { e.timeout_ms = 20; } }
        let exec = Arc::new(MockExec { in_flight: Arc::default(), peak: Arc::default() });
        let diag = BatchRequest { requests: vec![req_item("d", "GET", "/api/diagnostics/performance", BTreeMap::new())] };
        assert_eq!(run_batch(diag.clone(), caller(false, false), &cfg, exec.clone()).await.unwrap().results[0].status, 403);
        assert_eq!(run_batch(diag, caller(false, true), &cfg, exec).await.unwrap().results[0].status, 404);
        let resp = run_batch(BatchRequest { requests: vec![
            req_item("slow", "GET", "/api/models", BTreeMap::new()),
            req_item("fast", "GET", "/api/projects", BTreeMap::new()),
        ] }, caller(true, true), &cfg, Arc::new(SlowExec)).await.unwrap();
        assert_eq!((resp.results[0].status, resp.results[1].status), (504, 200));
        let dup = validate_batch_envelope(&BatchRequest { requests: vec![
            req_item("x", "GET", "/api/health", BTreeMap::new()),
            req_item("x", "GET", "/api/models", BTreeMap::new()),
        ] }, &cfg);
        assert_eq!(dup.unwrap_err().code, "duplicate_subrequest_id");
    }
}
