//! plan-20261217-kernel：只在专用工作区的临时目录内运行宿主指定的 CLI，绝不打开日用 CODEX_HOME。
use crate::{
    external_member_lifecycle::{ChildSlot, ObservedChild, Terminal},
    store::*, supervisor::Supervisor,
};
#[path = "codex_history.rs"]
mod history;
#[path = "codex_member.rs"]
pub(crate) mod member;
#[path = "codex_quota.rs"]
mod quota;
use std::{
    env, fs,
    future::{Future, poll_fn},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, atomic::{AtomicBool, Ordering}},
    task::Poll,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout, Command},
    time::timeout,
};
use zeroize::Zeroizing;

fn failed() -> Fault {
    fail(502, "协作账号服务未返回有效回执")
}
pub(crate) fn admit_room_work(host: &Supervisor) -> Result<()> {
    if host.is_closing() {
        return Err(fail(503, "工作台正在关闭"));
    }
    Ok(())
}

fn admit_room_phase(host: Option<&Supervisor>) -> Result<()> {
    host.map_or(Ok(()), admit_room_work)
}

/// Unique for one room worker. A pipe poll is not a CLI or remote receipt.
#[derive(Default)]
pub(crate) struct RoomTurnPoll {
    polled: AtomicBool,
    terminal: Option<Terminal>,
}
impl RoomTurnPoll {
    pub(crate) fn with_terminal(terminal: Terminal) -> Self {
        Self { polled: AtomicBool::new(false), terminal: Some(terminal) }
    }

    pub(crate) fn was_polled(&self) -> bool {
        self.polled.load(Ordering::SeqCst)
    }

}

async fn first_room_turn_poll<F: Future>(
    write: F, host: &Supervisor, witness: &RoomTurnPoll, first_polled: impl FnOnce(),
) -> Option<F::Output> {
    let mut write = std::pin::pin!(write);
    let mut first_polled = Some(first_polled);
    poll_fn(|cx| {
        if let Some(notify) = first_polled.take() {
            // The SeqCst load is the admission decision, on this first poll
            // and before touching the original nonempty write_all future.
            if host.is_closing() {
                return Poll::Ready(None);
            }
            witness.polled.store(true, Ordering::SeqCst);
            let ready = write.as_mut().poll(cx);
            // The aggregate lock is after the real poll, never between the
            // sticky decision and the write. Unwinding provides no witness.
            if let Some(terminal) = witness.terminal.as_ref() {
                terminal.mark_task_pipe_polled();
            }
            // Tell the live view only once actually polled, before reading
            // any responses. Pending/failed is not remote delivery evidence.
            notify();
            return ready.map(Some);
        }
        write.as_mut().poll(cx).map(Some)
    }).await
}

#[cfg(windows)]
fn windows_store_codex() -> Option<PathBuf> {
    static CACHE: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    CACHE
        .get_or_init(|| {
            let sys = env::var_os("SYSTEMROOT")?;
            let ps = PathBuf::from(sys).join("System32/WindowsPowerShell/v1.0/powershell.exe");
            let mut cmd = std::process::Command::new(ps);
            cmd.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Get-AppxPackage -Name OpenAI.Codex).InstallLocation",
            ]);
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
            let out = cmd.output().ok()?;
            let loc = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            if loc.is_empty() {
                return None;
            }
            let p = PathBuf::from(loc).join("app/resources/codex.exe");
            p.is_file().then_some(p)
        })
        .clone()
}

pub(crate) fn locate_executable() -> Result<PathBuf> {
    let custom = crate::global::collab_limits().codex_path;
    if !custom.is_empty() {
        return crate::global::collaboration::program(&custom,"codex");
    }
    if let Some(path) = env::var_os("CHATCODER_CODEX_EXE").map(PathBuf::from)
        && path.is_absolute()
        && path.is_file()
    {
        return Ok(path);
    }
    #[cfg(windows)]
    if let Some(store_exe) = windows_store_codex() {
        return Ok(store_exe);
    }
    let names: &[&str] = if cfg!(windows) {
        &["codex.exe", "codex.cmd"]
    } else {
        &["codex"]
    };
    let mut roots: Vec<PathBuf> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    if cfg!(windows) {
        if let Some(appdata) = env::var_os("APPDATA") {
            roots.push(PathBuf::from(&appdata).join("npm"));
        }
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            let l = PathBuf::from(local);
            roots.push(l.join("codex/bin"));
            roots.push(l.join("Programs/codex/bin"));
            roots.push(l.join("Microsoft/WindowsApps"));
        }
    }
    if let Some(home) = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME")) {
        let h = PathBuf::from(home);
        roots.push(h.join(".local/bin"));
        roots.push(h.join(".codex/bin"));
        roots.push(h.join(".nvmd/bin"));
    }
    for root in roots {
        for name in names {
            let candidate = root.join(name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err(fail(409, "未找到本机安装的 Codex CLI，请安装或配置路径"))
}

fn cli() -> Result<PathBuf> {
    use crate::desktop_binary::pin;
    if !crate::global::collab_limits().codex_path.is_empty(){return locate_executable();}
    if env::var_os("CHATCODER_DESKTOP_PROFILE").is_some()
        && let Some(path) = env::var_os("CHATCODER_CODEX_EXE").map(PathBuf::from)
        && let Ok(hash) = env::var("CHATCODER_CODEX_SHA256")
        && let Some(entry) = pin(path, &hash, "codex.exe", 512 * 1024 * 1024)
    {
        return Ok(entry.path);
    }
    locate_executable()
}
pub fn available() -> bool {
    cli().is_ok()
}

struct Process {
    child: Option<ObservedChild>,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    seq: u64,
    home: Option<Arc<tempfile::TempDir>>,
    completion: Option<V>,
}
// Same stop, immediate auth cleanup attempt and conditional waiter as the
// normal Process drop. The real Child and its observation move together.
fn reap_process(mut child: ObservedChild, home: Arc<tempfile::TempDir>) {
    let _ = child.start_kill();
    let _ = fs::remove_file(home.path().join("auth.json"));
    if !matches!(child.try_wait(), Ok(Some(_))) {
        tokio::spawn(async move {
            let _ = child.wait().await;
            drop(home);
        });
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        if let (Some(child), Some(home)) = (self.child.take(), self.home.take()) {
            reap_process(child, home);
        }
    }
}
impl Process {
    async fn init(&mut self) -> Result<()> {
        // 本地 Codex app-server 启动握手：与隔离房路径保持同一 initialize/initialized 序列。
        self.call(
            "initialize",
            json!({"clientInfo":{"name":"chatcoder","title":"ChatCoder","version":"1.0"}}),
        )
        .await?;
        self.write(json!({"method":"initialized"})).await
    }
    async fn open_local() -> Result<Self> {
        let executable = cli()?;
        let mut cmd = Command::new(executable);
        cmd.args(["app-server"])
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(proxy) = crate::global::http_proxy() {
            cmd.env("HTTPS_PROXY", &proxy);
            cmd.env("HTTP_PROXY", &proxy);
        }
        cmd.env_remove("CODEX_THREAD_ID");
        cmd.env_remove("CODEX_INTERNAL_ORIGINATOR_OVERRIDE");
        cmd.env_remove("CODEX_MANAGED_BY_NPM");
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let Some(mut child) = ObservedChild::spawn_if(&mut cmd, None, || true).map_err(|_| failed())? else {
            return Err(fail(503, "工作台正在关闭"));
        };
        let Some(input) = child.take_stdin() else { return Err(failed()); };
        let Some(output) = child.take_stdout() else { return Err(failed()); };
        let mut rpc = Self {
            child: Some(child),
            input,
            output: BufReader::new(output),
            seq: 0,
            home: None,
            completion: None,
        };
        rpc.init().await?;
        Ok(rpc)
    }
    async fn open(parent: &Path, secret: Option<&[u8]>) -> Result<Self> {
        Self::open_with_room_admission(parent, secret, None, None).await
    }

    async fn open_with_room_admission(
        parent: &Path, secret: Option<&[u8]>, room: Option<&Supervisor>, slot: Option<ChildSlot>,
    ) -> Result<Self> {
        let executable = cli()?;
        admit_room_phase(room)?;
        let home = Arc::new(tempfile::Builder::new()
            .prefix("cc-codex-")
            .tempdir_in(parent)
            .map_err(|_| failed())?);
        let dir = home.path();
        if let Some(bytes) = secret {
            admit_room_phase(room)?;
            fs::write(dir.join("auth.json"), bytes).map_err(|_| failed())?;
        }
        let mut cmd = Command::new(executable);
        cmd.args(["-c", "cli_auth_credentials_store=\"file\"", "app-server"])
            .env_clear()
            .current_dir(dir)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for name in [
            "SystemRoot",
            "WINDIR",
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "NO_PROXY",
        ] {
            if let Some(v) = env::var_os(name) {
                cmd.env(name, v);
            }
        }
        // plan-r0108-1：隔离桌面启动时环境不含外部代理，必须透传全局 HTTP 代理配置给 Codex 账号服务。
        if let Some(proxy) = crate::global::http_proxy() {
            cmd.env("HTTPS_PROXY", &proxy);
            cmd.env("HTTP_PROXY", &proxy);
        }
        for name in [
            "HOME",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "CODEX_HOME",
            "TMP",
            "TEMP",
        ] {
            cmd.env(name, dir);
        }
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        admit_room_phase(room)?;
        let tracked = slot.is_some();
        let Some(mut child) = ObservedChild::spawn_if(&mut cmd, slot, || {
            room.is_none_or(|host| !host.is_closing())
        }).map_err(|_| failed())? else {
            return Err(fail(503, "工作台正在关闭"));
        };
        let Some(input) = child.take_stdin() else {
            if tracked {
                reap_process(child, home);
            }
            return Err(failed());
        };
        let Some(output) = child.take_stdout() else {
            if tracked {
                drop(input);
                reap_process(child, home);
            }
            return Err(failed());
        };
        let output = BufReader::new(output);
        let mut rpc = Self {
            child: Some(child),
            input,
            output,
            seq: 0,
            home: Some(home),
            completion: None,
        };
        admit_room_phase(room)?;
        rpc.call(
            "initialize",
            json!({"clientInfo":{"name":"chatcoder","title":"ChatCoder","version":"1.0"}}),
        )
        .await?;
        admit_room_phase(room)?;
        rpc.write(json!({"method":"initialized"})).await?;
        Ok(rpc)
    }
    async fn write(&mut self, value: V) -> Result<()> {
        let mut data = Zeroizing::new(value.to_string());
        data.push('\n');
        timeout(
            Duration::from_secs(10),
            self.input.write_all(data.as_bytes()),
        )
        .await
        .map_err(|_| failed())?
        .map_err(|_| failed())
    }
    async fn write_room_turn(
        &mut self, value: V, host: &Supervisor, witness: &RoomTurnPoll,
        first_polled: impl FnOnce(),
    ) -> Result<bool> {
        let mut data = Zeroizing::new(value.to_string());
        data.push('\n');
        let outcome = timeout(
            Duration::from_secs(10),
            first_room_turn_poll(self.input.write_all(data.as_bytes()), host, witness, first_polled),
        ).await.map_err(|_| failed())?;
        let Some(write_result) = outcome else {
            return Ok(false);
        };
        write_result.map_err(|_| failed())?;
        Ok(true)
    }

    async fn read(&mut self) -> Result {
        let mut buf = Zeroizing::new(Vec::new());
        let size = (&mut self.output)
            .take(1024 * 1024)
            .read_until(b'\n', &mut buf)
            .await
            .map_err(|_| failed())?;
        if size == 0 || buf.last() != Some(&b'\n') {
            return Err(failed());
        }
        serde_json::from_slice(&buf).map_err(|_| failed())
    }
    async fn call(&mut self, method: &str, params: V) -> Result {
        self.seq += 1;
        self.write(json!({"id":self.seq,"method":method,"params":params}))
            .await?;
        timeout(Duration::from_secs(16), async {
            loop {
                let mut v = self.read().await?;
                if v["method"] == "account/login/completed" {
                    self.completion = Some(v["params"].take());
                }
                if v["id"] == self.seq && v.get("method").is_none() {
                    if !v["error"].is_null() || v.get("result").is_none() {
                        let detail = v["error"]["message"]
                            .as_str()
                            .or_else(|| v["error"].as_str())
                            .map(|s| crate::wire::sanitize_error_text(s.as_bytes()))
                            .unwrap_or_default();
                        return Err(if detail.is_empty() {
                            failed()
                        } else {
                            fail(502, format!("Codex 服务返回错误：{detail}"))
                        });
                    }
                    return Ok(v["result"].take());
                }
            }
        })
        .await
        .map_err(|_| failed())?
    }
    async fn wait_login(&mut self, id: &str) -> Result<()> {
        loop {
            let receipt = if let Some(v) = self.completion.take() {
                v
            } else {
                let mut v = self.read().await?;
                if v["method"] != "account/login/completed" {
                    continue;
                }
                v["params"].take()
            };
            if receipt["loginId"] != id {
                continue;
            }
            return if receipt["success"] == true {
                Ok(())
            } else {
                Err(failed())
            };
        }
    }
    async fn finish(mut self, quota: bool) -> Result<Profile> {
        self.identify_inner(quota, false, true).await
    }
    async fn finish_soft_quota(mut self) -> Result<Profile> {
        self.identify_inner(true, true, true).await
    }
    async fn identify(&mut self, quota: bool, stop: bool) -> Result<Profile> {
        self.identify_inner(quota, false, stop).await
    }
    async fn identify_inner(&mut self, quota: bool, soft_quota: bool, stop: bool) -> Result<Profile> {
        let mut refreshed = false;
        let account_resp = match self.call("account/read", json!({"refreshToken": false})).await {
            Ok(v) => v,
            Err(_) => {
                refreshed = true;
                self.call("account/read", json!({"refreshToken": true})).await?
            }
        };
        let account = &account_resp["account"];
        let is_key = account["type"] == "apiKey";
        if !is_key && account["type"] != "chatgpt" {
            return Err(failed());
        }
        let email = if is_key {
            String::new()
        } else {
            account["email"]
                .as_str()
                .unwrap_or("")
                .trim()
                .to_lowercase()
        };
        if !is_key
            && (!email.contains('@') || email.len() > 200 || email.chars().any(char::is_control))
        {
            return Err(failed());
        }
        let plan = account["planType"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(60)
            .collect::<String>();
        let current = if quota {
            if is_key {
                if soft_quota {
                    V::Null
                } else {
                    return Err(fail(409, "API Key 账号没有订阅额度窗口"));
                }
            } else {
                let rate_res = match self.call("account/rateLimits/read", json!({})).await {
                    Ok(v) => Ok(v),
                    Err(e) if !refreshed => {
                        if self.call("account/read", json!({"refreshToken": true})).await.is_ok() {
                            self.call("account/rateLimits/read", json!({})).await
                        } else {
                            Err(e)
                        }
                    }
                    Err(e) => Err(e),
                };
                match rate_res.and_then(|v| quota::normalize(&v)) {
                    Ok(v) => v,
                    Err(_) if soft_quota => V::Null,
                    Err(e) => return Err(e),
                }
            }
        } else {
            V::Null
        };
        if stop {
            self.child
                .as_mut()
                .ok_or_else(failed)?
                .kill()
                .await
                .map_err(|_| failed())?;
        }
        let path = self
            .home
            .as_ref()
            .ok_or_else(failed)?
            .path()
            .join("auth.json");
        let meta = path.symlink_metadata().map_err(|_| failed())?;
        if !crate::desktop_profile::single_file(&path) || meta.len() > 256 * 1024 {
            return Err(failed());
        }
        let bytes = Zeroizing::new(fs::read(path).map_err(|_| failed())?);
        let auth: V = serde_json::from_slice(&bytes).map_err(|_| failed())?;
        let identifier = if is_key {
            auth["OPENAI_API_KEY"]
                .as_str()
                .filter(|v| !v.is_empty())
                .map(|v| crate::plan_doc::hash(v.as_bytes()))
        } else {
            quota::extract_chatgpt_account_id(&auth)
                .map(|v| crate::plan_doc::hash(format!("{email}/{v}").as_bytes()))
                .or_else(|| (!email.is_empty()).then(|| crate::plan_doc::hash(email.as_bytes())))
        }
        .ok_or_else(failed)?;
        Ok(Profile {
            uid: format!("codex:{identifier}"),
            email,
            plan,
            quota: current,
            secret: bytes,
        })
    }
}

pub struct Profile {
    pub uid: String,
    pub email: String,
    pub plan: String,
    pub quota: V,
    pub secret: Zeroizing<Vec<u8>>,
}
pub struct Pending {
    rpc: Process,
    remote: Option<String>,
    key_uid: Option<String>,
    pub public: V,
}
pub async fn start(parent: &Path, method: &str, key: Option<&str>) -> Result<Pending> {
    let params = match method {
        "api_key" => {
            json!({"type":"apiKey","apiKey":key.filter(|k|!k.is_empty()&&k.len()<=4096&&!k.chars().any(|c|c.is_control()||c.is_whitespace())).ok_or_else(||fail(422,"请输入有效的 API Key"))?})
        }
        "device" => json!({"type":"chatgptDeviceCode"}),
        "browser" | "chatgpt" => json!({"type":"chatgpt"}),
        _ => return Err(fail(422, "不支持的授权方式")),
    };
    let kind = params["type"].clone();
    let mut rpc = Process::open(parent, None).await?;
    let response = rpc.call("account/login/start", params).await?;
    if response["type"] != kind {
        return Err(failed());
    }
    let mut public = json!({});
    let remote = if method == "api_key" {
        None
    } else {
        let remote = response["loginId"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or_else(failed)?;
        let field = if method == "device" {
            "verificationUrl"
        } else {
            "authUrl"
        };
        let url = reqwest::Url::parse(response[field].as_str().ok_or_else(failed)?)
            .map_err(|_| failed())?;
        if url.scheme() != "https"
            || url.port().is_some()
            || url.as_str().len() > 8192
            || !url.username().is_empty()
            || url.password().is_some()
            || !matches!(
                url.host_str(),
                Some("auth.openai.com" | "chatgpt.com" | "auth0.openai.com")
            )
        {
            return Err(failed());
        }
        if method == "device" {
            public["verification_url"] = json!(url.as_str());
            public["user_code"] = json!(
                response["userCode"]
                    .as_str()
                    .filter(|v| !v.is_empty() && v.len() <= 128)
                    .ok_or_else(failed)?
            );
        } else {
            public["auth_url"] = json!(url.as_str());
        }
        Some(remote.to_string())
    };
    Ok(Pending {
        rpc,
        remote,
        key_uid: key.map(|k| format!("codex:{}", crate::plan_doc::hash(k.as_bytes()))),
        public,
    })
}
impl Pending {
    pub async fn complete(mut self) -> Result<Profile> {
        if let Some(remote) = self.remote {
            self.rpc.wait_login(&remote).await?;
        }
        let profile = self.rpc.finish_soft_quota().await?;
        if self
            .key_uid
            .as_ref()
            .is_some_and(|expected| expected != &profile.uid)
            || self.key_uid.is_some() != profile.email.is_empty()
        {
            return Err(failed());
        }
        Ok(profile)
    }
}
pub async fn inspect(parent: &Path, secret: &[u8], quota: bool) -> Result<Profile> {
    Process::open(parent, Some(secret))
        .await?
        .finish(quota)
        .await
}

#[cfg(test)]
mod room_turn_poll_tests {
    use super::*;

    #[test]
    fn sticky_closed_gate_never_polls_write_even_without_reading_watch() {
        use std::{pin::pin, task::{Context, Waker}};
        let host = Supervisor::default();
        let _watch = host.subscribe();
        let witness = RoomTurnPoll::default();
        let io = poll_fn(|_| -> Poll<()> { panic!("must not poll a closed write") });
        host.close();
        let mut guarded = pin!(first_room_turn_poll(io, &host, &witness, || panic!("must not announce")));
        assert_eq!(guarded.as_mut().poll(&mut Context::from_waker(Waker::noop())), Poll::Ready(None));
        assert!(!witness.was_polled());
    }

    #[test]
    fn first_poll_is_observed_before_announcement_noop_and_never_reclassified() {
        use std::{cell::Cell, pin::pin, task::{Context, Waker}};
        let host = Supervisor::default();
        let witness = RoomTurnPoll::default();
        let calls = Cell::new(0);
        let announced = Cell::new(0);
        let io = poll_fn(|_| {
            calls.set(calls.get() + 1);
            if calls.get() == 1 { Poll::Pending } else { Poll::Ready(17) }
        });
        let mut guarded = pin!(first_room_turn_poll(io, &host, &witness, || {
            assert_eq!(calls.get(), 1);
            assert!(witness.was_polled());
            announced.set(announced.get() + 1);
        }));
        let mut ctx = Context::from_waker(Waker::noop());
        assert_eq!(guarded.as_mut().poll(&mut ctx), Poll::Pending);
        host.close();
        assert_eq!(guarded.as_mut().poll(&mut ctx), Poll::Ready(Some(17)));
        assert_eq!(announced.get(), 1);
        assert!(witness.was_polled());
    }
}
