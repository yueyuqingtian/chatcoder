//! plan-20261216-native-qa：桌面检测复用本次服务创建的子进程，操作请求另经白名单及窗口归属核验。
use crate::store::*;
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    path::PathBuf,
    process::Stdio,
    sync::{
        LazyLock, Mutex as StdMutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::windows::named_pipe::{ClientOptions, NamedPipeClient},
    process::{Child, Command},
    sync::Mutex,
    time::timeout,
};

// plan-r0108-2：放宽单帧上限至 4 MiB，避免大型 UIA 控件树快照触发连接中断误报。
const MAX_MESSAGE: u64 = 4 * 1024 * 1024;
// plan-r0108-13：desktop-core.exe 空闲 3 分钟自动优雅退出释放常驻内存，下次调用按需懒启动。
const IDLE_SHUTDOWN_AFTER: Duration = Duration::from_secs(180);
const IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(30);
static CORE: Mutex<Option<Core>> = Mutex::const_new(None);
// plan-core4-1228：启动后的首条观察可以等待预热，真实输入仍应互斥拒绝，避免过时的动作排队补发。
static PREWARM: Mutex<()> = Mutex::const_new(());
static CLOSING: AtomicBool = AtomicBool::new(false);
static LIVE: AtomicBool = AtomicBool::new(false);
static LAST_ACTIVITY: LazyLock<StdMutex<Option<Instant>>> = LazyLock::new(Default::default);
static IDLE_REAPER: OnceLock<()> = OnceLock::new();

fn touch_activity() {
    if let Ok(mut g) = LAST_ACTIVITY.lock() {
        *g = Some(Instant::now());
    }
}

fn ensure_idle_reaper() {
    IDLE_REAPER.get_or_init(|| {
        tokio::spawn(async {
            let mut ticker = tokio::time::interval(IDLE_CHECK_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                if CLOSING.load(Ordering::Acquire) {
                    break;
                }
                let idle = LAST_ACTIVITY
                    .lock()
                    .ok()
                    .and_then(|g| *g)
                    .is_some_and(|t| t.elapsed() >= IDLE_SHUTDOWN_AFTER);
                if !idle {
                    continue;
                }
                if let Ok(mut active) = CORE.try_lock() {
                    let still_idle = LAST_ACTIVITY
                        .lock()
                        .ok()
                        .and_then(|g| *g)
                        .is_some_and(|t| t.elapsed() >= IDLE_SHUTDOWN_AFTER);
                    if still_idle && let Some(mut core) = active.take() {
                        let _ = timeout(Duration::from_millis(400), async {
                            let _ = core.reader.write_all(b"{\"op\":\"shutdown\"}\n").await;
                            let _ = core.child.wait().await;
                        })
                        .await;
                    }
                }
            }
        });
    });
}

struct Core {
    child: Child,
    reader: BufReader<NamedPipeClient>,
    path: PathBuf,
}
impl Drop for Core {
    fn drop(&mut self) {
        LIVE.store(false, Ordering::Release);
    }
}
fn broken() -> Fault {
    fail(400, "内核不可用：桌面检测连接中断或返回格式有误，请重试。")
}
async fn receive(reader: &mut (impl AsyncBufRead + Unpin)) -> Result {
    let mut line = Vec::with_capacity(512);
    reader
        .take(MAX_MESSAGE)
        .read_until(b'\n', &mut line)
        .await
        .map_err(|_| broken())?;
    if line.last() != Some(&b'\n') {
        return Err(broken());
    }
    serde_json::from_slice(&line).map_err(|_| broken())
}
/// plan-dkbw-1226：区分「明确未派发」与「已发送结果未知」，未知状态严禁上层回退重发。
#[derive(Debug)]
pub(crate) enum PipeCallErr {
    NotDispatched(crate::store::Fault),
    OutcomeUnknown(crate::store::Fault),
    RemoteError(crate::store::Fault),
}

impl PipeCallErr {
    pub(crate) fn into_failure(self) -> crate::store::Fault {
        match self {
            Self::NotDispatched(f) | Self::OutcomeUnknown(f) | Self::RemoteError(f) => f,
        }
    }
    #[allow(dead_code)]
    pub(crate) fn failure_ref(&self) -> &crate::store::Fault {
        match self {
            Self::NotDispatched(f) | Self::OutcomeUnknown(f) | Self::RemoteError(f) => f,
        }
    }
}

/// 轻量隐私友好遥测：仅记录 op 名、内核 serverMs 与端到端 totalMs，绝不记录输入文本/标题/截图。
#[derive(Clone, Debug, Default)]
pub(crate) struct LatencyStat {
    pub count: u64,
    pub last_server_ms: f64,
    pub last_total_ms: f64,
}

static REQ_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
static LATENCY_STATS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, LatencyStat>>,
> = std::sync::LazyLock::new(Default::default);
static CACHED_CAPS: std::sync::LazyLock<std::sync::Mutex<Option<(PathBuf, V)>>> =
    std::sync::LazyLock::new(Default::default);

pub(crate) fn record_latency(op: &str, server_ms: f64, total_ms: f64) {
    if op.is_empty() {
        return;
    }
    if let Ok(mut m) = LATENCY_STATS.lock() {
        let e = m.entry(op.to_owned()).or_default();
        e.count = e.count.saturating_add(1);
        e.last_server_ms = server_ms;
        e.last_total_ms = total_ms;
    }
}

#[allow(dead_code)]
pub(crate) fn latency_snapshot() -> std::collections::HashMap<String, LatencyStat> {
    LATENCY_STATS.lock().map(|m| m.clone()).unwrap_or_default()
}

pub(crate) fn cached_caps(path: &PathBuf) -> Option<V> {
    CACHED_CAPS.lock().ok().and_then(|g| {
        g.as_ref()
            .filter(|(p, _)| p == path)
            .map(|(_, v)| v.clone())
    })
}

fn cache_caps(path: PathBuf, caps: V) {
    if let Ok(mut g) = CACHED_CAPS.lock() {
        *g = Some((path, caps));
    }
}

async fn request_with_meta<T: AsyncBufRead + AsyncWrite + Unpin>(
    reader: &mut T,
    data: &[u8],
) -> std::result::Result<(V, f64), PipeCallErr> {
    // write_all / flush 之前失败代表消息尚未完整交由内核处理，属于明确未派发
    reader
        .write_all(data)
        .await
        .map_err(|_| PipeCallErr::NotDispatched(broken()))?;
    reader
        .flush()
        .await
        .map_err(|_| PipeCallErr::OutcomeUnknown(broken()))?;
    // flush 后读回复失败或畸形：内核可能已接收并执行，必须标记 OutcomeUnknown
    let mut reply = receive(reader).await.map_err(PipeCallErr::OutcomeUnknown)?;
    if reply["ok"] != true || !reply["data"].is_object() {
        return Err(PipeCallErr::OutcomeUnknown(broken()));
    }
    if let Ok(request) = serde_json::from_slice::<V>(data)
        && let Some(id) = request.get("reqId")
        && reply.get("reqId") != Some(id)
    {
        return Err(PipeCallErr::OutcomeUnknown(fail(
            409,
            "内核回执编号不匹配，操作结果未知，请重新观察",
        )));
    }
    let server_ms = reply["serverMs"].as_f64().unwrap_or(0.0);
    Ok((reply["data"].take(), server_ms))
}

pub(super) async fn request<T: AsyncBufRead + AsyncWrite + Unpin>(
    reader: &mut T,
    data: &[u8],
) -> Result {
    request_with_meta(reader, data)
        .await
        .map(|(data, _)| data)
        .map_err(PipeCallErr::into_failure)
}
impl Core {
    async fn start(path: PathBuf) -> Result<Self> {
        let mut id = [0u8; 16];
        SystemRandom::new().fill(&mut id).map_err(|_| broken())?;
        let pipe = format!(
            "chatcoder_desktop_core_{}_{:032x}",
            std::process::id(),
            u128::from_le_bytes(id)
        );
        let mut cmd = Command::new(&path);
        cmd.env_clear()
            .args(["serve", &pipe])
            .current_dir(path.parent().ok_or_else(broken)?);
        for key in [
            "SYSTEMROOT",
            "WINDIR",
            "TEMP",
            "TMP",
            "CHATCODER_OWNER_PID",
            "CHATCODER_MAIN_PID",
        ] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        // plan-r0108-14：传递后端自身 PID，供 desktop-core 识别并硬拦截对 ChatCoder 自身窗口的误操作。
        cmd.env("CHATCODER_SERVER_PID", std::process::id().to_string());
        let mut child = cmd
            .creation_flags(0x08000000)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| fail(400, "内核不可用：桌面操控内核启动失败。"))?;
        let mut output = BufReader::new(child.stdout.take().ok_or_else(broken)?);
        let first = receive(&mut output).await?;
        if first["ready"] != true
            || first["pipe"] != pipe
            || Some(first["pid"].as_u64().ok_or_else(broken)?) != child.id().map(u64::from)
        {
            return Err(broken());
        }
        // 内核仅在管道已可连接时发出 ready；保留标准输出直到子进程退出。
        child.stdout = Some(output.into_inner());
        let handle = ClientOptions::new()
            .open(format!(r"\\.\pipe\{pipe}"))
            .map_err(|_| broken())?;
        LIVE.store(true, Ordering::Release);
        Ok(Self {
            child,
            reader: BufReader::new(handle),
            path,
        })
    }
    fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}
pub(super) async fn running() -> bool {
    match CORE.try_lock() {
        Ok(mut active) => active.as_mut().is_some_and(Core::alive),
        Err(_) => LIVE.load(Ordering::Acquire),
    }
}
async fn start(path: PathBuf) -> Result<Core> {
    timeout(Duration::from_secs(10), Core::start(path))
        .await
        .map_err(|_| fail(400, "内核不可用：桌面操控内核启动超时。"))?
}
async fn checkout(path: PathBuf) -> Result<(tokio::sync::MutexGuard<'static, Option<Core>>, Core)> {
    let ready = PREWARM.lock().await;
    let active = CORE
        .try_lock()
        .map_err(|_| fail(409, "已有桌面操作正在进行"))?;
    drop(ready);
    take_core(path, active).await
}
async fn take_core(
    path: PathBuf,
    mut active: tokio::sync::MutexGuard<'static, Option<Core>>,
) -> Result<(tokio::sync::MutexGuard<'static, Option<Core>>, Core)> {
    if CLOSING.load(Ordering::Acquire) {
        return Err(fail(503, "服务正在关闭"));
    }
    touch_activity();
    ensure_idle_reaper();
    // plan-core4-1228：超时、取消或畸形帧后丢弃通道，禁止复用迟到的上一条回复。
    let core = match active.take() {
        Some(old) => {
            let mut old = old;
            if old.path == path && old.alive() {
                old
            } else {
                drop(old);
                start(path).await?
            }
        }
        None => start(path).await?,
    };
    Ok((active, core))
}

pub(super) async fn control(path: PathBuf, args: &V) -> Result {
    let action = super::actions::Action::parse(args)?;
    let (mut active, mut core) = checkout(path).await?;
    let reply = timeout(Duration::from_secs(25), action.run(&mut core.reader))
        .await
        .map_err(|_| broken())??;
    if !CLOSING.load(Ordering::Acquire) {
        touch_activity();
        *active = Some(core);
    }
    Ok(reply)
}

/// plan-dkbw-1226：带 reqId、serverMs 遥测与严格错误分类（NotDispatched vs OutcomeUnknown vs RemoteError）的常驻管道调用。
pub(super) async fn pipe_call_classified(
    path: PathBuf,
    data: &V,
    limit: Duration,
) -> std::result::Result<V, PipeCallErr> {
    let op_name = data["op"].as_str().unwrap_or("unknown").to_owned();
    let (mut active, mut core) = checkout(path).await.map_err(PipeCallErr::NotDispatched)?;
    let mut req = data.clone();
    if req.get("reqId").is_none()
        && let Some(obj) = req.as_object_mut()
    {
        let seq = REQ_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        obj.insert("reqId".into(), json!(format!("r{seq}")));
    }
    let payload = format!("{req}\n");
    let pid = core
        .child
        .id()
        .ok_or_else(|| PipeCallErr::NotDispatched(broken()))?;
    super::cancel::arm(pid, matches!(op_name.as_str(), "batch" | "watch_click"))
        .map_err(PipeCallErr::NotDispatched)?;
    let started = std::time::Instant::now();
    let (reply, server_ms) = match timeout(
        limit,
        request_with_meta(&mut core.reader, payload.as_bytes()),
    )
    .await
    {
        Ok(Ok(pair)) => pair,
        Ok(Err(err)) => return Err(err),
        // 超时时核心可能仍在执行并已真实按下鼠标/键入文本，丢弃连接并标记 OutcomeUnknown
        Err(_) => {
            return Err(PipeCallErr::OutcomeUnknown(fail(
                504,
                "桌面操控内核响应超时（动作结果未知，请先重新观察确认）",
            )));
        }
    };
    super::cancel::disarm();
    let total_ms = started.elapsed().as_secs_f64() * 1000.0;
    record_latency(&op_name, server_ms, total_ms);
    if !CLOSING.load(Ordering::Acquire) {
        touch_activity();
        *active = Some(core);
    }
    if let Some(err) = reply["error"].as_str().filter(|s| !s.is_empty()) {
        return Err(PipeCallErr::RemoteError(fail(409, err)));
    }
    Ok(reply)
}

/// plan-r0108-2：复用常驻管道执行单条结构化桌面原语（<3ms 管道往返），供高速桌面工具与批量动作调用。
pub(super) async fn pipe_call(path: PathBuf, data: &V, limit: Duration) -> Result {
    pipe_call_classified(path, data, limit)
        .await
        .map_err(PipeCallErr::into_failure)
}

/// plan-dkbw-1226：启动/首次使用握手获取内核能力并按路径缓存，避免每步盲试错降级。
pub(super) async fn ensure_caps(path: PathBuf) -> Option<V> {
    if let Some(c) = cached_caps(&path) {
        return Some(c);
    }
    match pipe_call_classified(path.clone(), &json!({"op": "caps"}), Duration::from_secs(2)).await {
        Ok(caps) => {
            cache_caps(path, caps.clone());
            Some(caps)
        }
        Err(_) => None,
    }
}

pub(super) async fn ensure_started(path: PathBuf) -> Result<()> {
    let _guard = PREWARM.lock().await;
    let Ok(guard) = CORE.try_lock() else {
        return Ok(());
    };
    let (mut active, core) = take_core(path, guard).await?;
    if !CLOSING.load(Ordering::Acquire) {
        *active = Some(core);
    }
    Ok(())
}

pub(super) async fn detect(path: PathBuf) -> Result {
    let (mut active, mut core) = checkout(path).await?;
    let info = timeout(
        Duration::from_secs(30),
        request(&mut core.reader, b"{\"op\":\"info\"}\n"),
    )
    .await
    .map_err(|_| broken())??;
    if info["error"].as_str().is_some_and(|s| !s.is_empty()) {
        return Err(broken());
    }
    // 旧内核没有校准能力时，仍然返回已经拿到的环境信息。
    let mut calib = json!({});
    if let Ok(Ok(reply)) = timeout(
        Duration::from_secs(30),
        request(&mut core.reader, b"{\"op\":\"calib\"}\n"),
    )
    .await
    {
        if reply["error"].is_null() {
            calib = reply;
        }
        if !CLOSING.load(Ordering::Acquire) {
            *active = Some(core);
        }
    }
    Ok(json!({"ok":true,"info":info,"calib":calib}))
}
pub(super) async fn shutdown() {
    CLOSING.store(true, Ordering::Release);
    if let Ok(mut active) = CORE.try_lock()
        && let Some(mut core) = active.take()
    {
        let _ = timeout(Duration::from_millis(400), async {
            let _ = core.reader.write_all(b"{\"op\":\"shutdown\"}\n").await;
            let _ = core.child.wait().await;
        })
        .await;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn frames_are_bounded_and_kept_separate() {
        let mut reader = &b"{\"ok\":true}\n{\"ok\":false}\n"[..];
        assert_eq!(receive(&mut reader).await.unwrap()["ok"], true);
        assert_eq!(receive(&mut reader).await.unwrap()["ok"], false);
        assert!(receive(&mut reader).await.is_err());
        assert!(receive(&mut &b"{}"[..]).await.is_err());
        let oversized = vec![b' '; MAX_MESSAGE as usize];
        assert!(receive(&mut oversized.as_slice()).await.is_err());
    }
    #[tokio::test]
    async fn prewarm_waits_but_live_calls_are_not_queued() {
        let init = PREWARM.lock().await;
        let path = PathBuf::new();
        let mut take = Box::pin(checkout(path));
        assert!(timeout(Duration::from_millis(10), &mut take).await.is_err());
        let active = CORE.lock().await;
        drop(init);
        let Err(e) = timeout(Duration::from_secs(1), take).await.unwrap() else {
            panic!("已有活动操作时不应开第二条通道")
        };
        assert_eq!(e.0.as_u16(), 409);
        drop(active);
    }

    #[tokio::test]
    async fn mismatched_request_ids_are_unknown_not_safe_to_retry() {
        let (mut server, client) = tokio::io::duplex(512);
        let mut reader = BufReader::new(client);
        server
            .write_all(b"{\"ok\":true,\"reqId\":\"late\",\"data\":{}}\n")
            .await
            .unwrap();
        let res = request_with_meta(&mut reader, b"{\"reqId\":\"new\"}\n").await;
        assert!(matches!(res, Err(PipeCallErr::OutcomeUnknown(_))));
    }

    #[tokio::test]
    async fn pipe_accepts_only_data_objects() {
        let (mut server, client) = tokio::io::duplex(512);
        let mut reader = BufReader::new(client);
        for (data, valid) in [
            (json!({"ok":true,"data":{"dpi":144}}), true),
            (json!({"ok":false,"data":{}}), false),
            (json!({"ok":true,"data":[]}), false),
        ] {
            server
                .write_all(format!("{data}\n").as_bytes())
                .await
                .unwrap();
            assert_eq!(request(&mut reader, b"{}\n").await.is_ok(), valid);
        }
    }
}
