//! plan-r0108-10 / plan-r0108-13：本地 llama-server.exe 进程生命周期、KV 量化启动参数与 5 分钟空闲自动回收。
use super::{active_enabled_tier, is_tier_installed, runtime_exe, tier_files};
use crate::store::*;
use std::{
    net::TcpListener,
    path::Path,
    process::{Child, Command, Stdio},
    sync::{LazyLock, Mutex, OnceLock},
    time::{Duration, Instant},
};

const IDLE_STOP_AFTER: Duration = Duration::from_secs(5 * 60);
const IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(30);

struct RunningServer {
    tier: String,
    port: u16,
    cpu_fallback: bool,
    child: Child,
}

#[derive(Clone, Default)]
struct ServerState {
    starting: bool,
    last_error: String,
}

static SERVER: LazyLock<Mutex<Option<RunningServer>>> = LazyLock::new(Default::default);
static SERVER_STATE: LazyLock<Mutex<ServerState>> = LazyLock::new(Default::default);
static START_LOCK: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);
static LAST_USED: LazyLock<Mutex<Option<Instant>>> = LazyLock::new(Default::default);
static IDLE_WATCH: OnceLock<()> = OnceLock::new();

/// plan-r0108-13：刷新本地操控快模型最近活跃时间，推迟空闲卸载。
pub(crate) fn touch_used() {
    if let Ok(mut g) = LAST_USED.lock() {
        *g = Some(Instant::now());
    }
}

fn ensure_idle_watcher() {
    IDLE_WATCH.get_or_init(|| {
        tokio::spawn(async {
            let mut interval = tokio::time::interval(IDLE_CHECK_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                interval.tick().await;
                let starting = SERVER_STATE.lock().map(|s| s.starting).unwrap_or(false);
                if starting {
                    continue;
                }
                let idle = LAST_USED
                    .lock()
                    .ok()
                    .and_then(|g| *g)
                    .is_some_and(|t| t.elapsed() >= IDLE_STOP_AFTER);
                if idle {
                    let has_proc = SERVER.lock().ok().is_some_and(|g| g.is_some());
                    if has_proc {
                        stop_server();
                    }
                }
            }
        });
    });
}

pub(super) fn server_snapshot() -> (bool, String, u16, bool, bool, String) {
    let (mut running, mut tier, mut port, mut cpu_fallback) = (false, String::new(), 0u16, false);
    if let Ok(mut g) = SERVER.lock() {
        if let Some(s) = g.as_mut() {
            match s.child.try_wait() {
                Ok(None) => {
                    running = true;
                    tier = s.tier.clone();
                    port = s.port;
                    cpu_fallback = s.cpu_fallback;
                }
                _ => {
                    *g = None;
                }
            }
        }
    }
    let st = SERVER_STATE.lock().map(|g| g.clone()).unwrap_or_default();
    (running, tier, port, cpu_fallback, st.starting, st.last_error)
}

pub(crate) fn stop_server() {
    if let Ok(mut g) = SERVER.lock()
        && let Some(mut s) = g.take()
    {
        let _ = s.child.kill();
        let _ = s.child.wait();
    }
    if let Ok(mut st) = SERVER_STATE.lock() {
        st.starting = false;
    }
}

fn free_local_port() -> Result<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| fail(500, format!("分配本地端口失败：{e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| fail(500, format!("读取本地端口失败：{e}")))?
        .port();
    Ok(port)
}

async fn wait_health(port: u16, child_check: impl Fn() -> bool) -> Result<()> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(1200))
        .build()
        .map_err(|_| fail(500, "初始化健康检查客户端失败"))?;
    let url = format!("http://127.0.0.1:{port}/health");
    let deadline = Instant::now() + Duration::from_secs(60);
    while Instant::now() < deadline {
        if !child_check() {
            return Err(fail(502, "llama-server 启动后提前退出"));
        }
        if let Ok(resp) = client.get(&url).send().await
            && resp.status().is_success()
        {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(350)).await;
    }
    Err(fail(504, "等待本地操控模型启动超时（60s）"))
}

/// plan-r0108-13：启用 FlashAttention 与 Q8_0 KV 缓存量化，降低约 45% 显存/内存峰值占用。
pub(super) fn build_llama_args(
    model: &Path,
    mmproj: &Path,
    alias: &str,
    port: u16,
    cpu_only: bool,
) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = vec![
        "-m".into(),
        model.as_os_str().to_owned(),
        "--mmproj".into(),
        mmproj.as_os_str().to_owned(),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string().into(),
        "--jinja".into(),
        "-c".into(),
        "16384".into(),
        "-np".into(),
        "1".into(),
        "--alias".into(),
        alias.into(),
        "-fa".into(),
        "on".into(),
        "-ctk".into(),
        "q8_0".into(),
        "-ctv".into(),
        "q8_0".into(),
        "-ngl".into(),
        if cpu_only { "0" } else { "auto" }.into(),
    ];
    let _ = &mut args;
    args
}

fn spawn_llama(
    exe: &Path,
    model: &Path,
    mmproj: &Path,
    alias: &str,
    port: u16,
    cpu_only: bool,
) -> Result<Child> {
    let mut cmd = Command::new(exe);
    cmd.args(build_llama_args(model, mmproj, alias, port, cpu_only))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(parent) = exe.parent() {
        cmd.current_dir(parent);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.spawn()
        .map_err(|e| fail(500, format!("启动 llama-server.exe 失败：{e}")))
}

/// plan-r0108-10 / plan-r0108-13：按需拉起当前已启用的本地操控快模型并返回本机回环 OpenAI 兼容端点。
pub(crate) async fn ensure_running() -> Result<(String, reqwest::Url, u64)> {
    let _guard = START_LOCK.lock().await;
    touch_used();
    ensure_idle_watcher();
    let tier = active_enabled_tier().ok_or_else(|| fail(409, "尚未启用本地操控快模型"))?;
    let (running, cur_tier, cur_port, _, _, _) = server_snapshot();
    if running && cur_tier == tier && cur_port > 0 {
        let url = reqwest::Url::parse(&format!("http://127.0.0.1:{cur_port}/v1/chat/completions"))
            .map_err(|_| fail(500, "本地地址格式错误"))?;
        return Ok((tier, url, 16384));
    }
    stop_server();
    if !is_tier_installed(&tier) {
        return Err(fail(409, "本地模型文件不完整"));
    }
    let exe = runtime_exe().ok_or_else(|| fail(409, "未找到 llama-server.exe 运行库"))?;
    let (model, mmproj) = tier_files(&tier).ok_or_else(|| fail(409, "本地模型文件不完整"))?;
    if let Ok(mut st) = SERVER_STATE.lock() {
        st.starting = true;
        st.last_error.clear();
    }
    let res = async {
        // 先尝试 GPU/Vulkan 自动卸载（-ngl auto）；若启动后异常退出则自动降级纯 CPU（-ngl 0）重试一次。
        let mut last_err = None;
        for cpu_only in [false, true] {
            let port = free_local_port()?;
            let child = spawn_llama(&exe, &model, &mmproj, &tier, port, cpu_only)?;
            *SERVER.lock().unwrap() = Some(RunningServer {
                tier: tier.clone(),
                port,
                cpu_fallback: cpu_only,
                child,
            });
            match wait_health(port, || {
                SERVER
                    .lock()
                    .ok()
                    .and_then(|mut g| g.as_mut().map(|s| matches!(s.child.try_wait(), Ok(None))))
                    .unwrap_or(false)
            })
            .await
            {
                Ok(()) => {
                    touch_used();
                    let url = reqwest::Url::parse(&format!(
                        "http://127.0.0.1:{port}/v1/chat/completions"
                    ))
                    .map_err(|_| fail(500, "本地地址格式错误"))?;
                    return Ok((tier.clone(), url, 16384));
                }
                Err(e) => {
                    stop_server();
                    last_err = Some(e);
                }
            }
        }
        Err(last_err.unwrap_or_else(|| fail(502, "启动本地操控快模型失败")))
    }
    .await;
    if let Ok(mut st) = SERVER_STATE.lock() {
        st.starting = false;
        if let Err(e) = &res {
            st.last_error = e.1["message"].as_str().unwrap_or("启动失败").to_owned();
        }
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn llama_args_enable_flash_attn_and_q8_kv_quantization() {
        let args: Vec<String> = build_llama_args(
            Path::new("m.gguf"),
            Path::new("mm.gguf"),
            "qwen3-vl-4b",
            18080,
            false,
        )
        .into_iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
        assert!(args.windows(2).any(|w| w == ["-fa", "on"]));
        assert!(args.windows(2).any(|w| w == ["-ctk", "q8_0"]));
        assert!(args.windows(2).any(|w| w == ["-ctv", "q8_0"]));
        assert!(args.windows(2).any(|w| w == ["-ngl", "auto"]));
    }
}
