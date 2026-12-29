//! plan-ui08-1 独立 Antigravity CLI 通道：支持 ACP v1 与 stream-json，隔离代理环境与子进程树回收。
#[path = "agy_acp.rs"]
mod acp;
#[path = "agy_usage.rs"]
pub(crate) mod usage;

use crate::{
    external_member_lifecycle::ChildSlot,
    global,
    prefix::list,
    room_live::Active,
    room_resources::BoundResources,
    store::*,
    supervisor::Supervisor,
};
use regex::Regex;
use std::{
    collections::BTreeMap,
    env,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};

static MODEL_CACHE: LazyLock<Mutex<Option<(PathBuf,V)>>> = LazyLock::new(|| Mutex::new(None));

pub(crate) fn locate_executable() -> Result<PathBuf> {
    let custom = global::collab_limits().agy_path;
    if !custom.is_empty() {
        return crate::global::collaboration::program(&custom,"agy");
    }
    if let Some(path) = env::var_os("CHATCODER_AGY_EXE").map(PathBuf::from)
        && path.is_absolute() && path.file_name().is_some_and(|n| n.eq_ignore_ascii_case("agy.exe")) && path.is_file() {
        return Ok(path);
    }
    let names: &[&str] = if cfg!(windows) {
        &["agy.exe", "agy.cmd"]
    } else {
        &["agy"]
    };
    let mut roots: Vec<PathBuf> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    if cfg!(windows) {
        for local in [env::var_os("LOCALAPPDATA"), env::var_os("CHATCODER_AGY_LOCALAPPDATA")].into_iter().flatten() {
            let l = PathBuf::from(local);
            roots.push(l.join("agy/bin"));
            roots.push(l.join("Programs/Antigravity/bin"));
            roots.push(l.join("Programs/Google/Antigravity/bin"));
            roots.push(l.join("Programs/agy/bin"));
            roots.push(l.join("Microsoft/WindowsApps"));
        }
        for appdata in [env::var_os("APPDATA"), env::var_os("CHATCODER_AGY_APPDATA")].into_iter().flatten() {
            roots.push(PathBuf::from(appdata).join("npm"));
        }
    }
    for home in [env::var_os("USERPROFILE"), env::var_os("HOME"), env::var_os("CHATCODER_AGY_USERPROFILE"), env::var_os("CHATCODER_AGY_HOME")].into_iter().flatten() {
        let h = PathBuf::from(home);
        roots.push(h.join(".local/bin"));
        roots.push(h.join(".nvmd/bin"));
        roots.push(h.join(".codex/bin"));
    }
    if !cfg!(windows) {
        roots.push(PathBuf::from("/opt/homebrew/bin"));
        roots.push(PathBuf::from("/usr/local/bin"));
    }
    for root in roots {
        for exe in names {
            let candidate = root.join(exe);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err(fail(409, "需要 Antigravity CLI，请安装并运行 agy login"))
}

pub(crate) fn available() -> bool {
    locate_executable().is_ok()
}

pub(crate) fn parse_models(raw: &str) -> Vec<V> {
    const LEVELS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    static ID_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9_.-]*$").unwrap());
    let mut groups: BTreeMap<String, V> = BTreeMap::new();
    let mut order: Vec<String> = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let Some(key) = parts.next() else { continue };
        let Some(label) = parts.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if !ID_RE.is_match(key) {
            continue;
        }
        let (family, level) = match key.rsplit_once('-') {
            Some((f, l)) if !f.is_empty() && LEVELS.contains(&l) => (f.to_owned(), l),
            _ => (key.to_owned(), ""),
        };
        if !groups.contains_key(&family) {
            order.push(family.clone());
            groups.insert(
                family.clone(),
                json!({"id": family, "name": label, "efforts": [], "default": "", "variants": {}}),
            );
        }
        if !level.is_empty()
            && let Some(entry) = groups.get_mut(&family)
        {
            let suffix = format!("({level})");
            let base_name = label
                .strip_suffix(&suffix)
                .or_else(|| {
                    let lo = label.to_ascii_lowercase();
                    lo.ends_with(&suffix).then(|| &label[..label.len() - suffix.len()])
                })
                .unwrap_or(label)
                .trim();
            entry["name"] = json!(base_name);
            entry["variants"][level] = json!(key);
            let mut efforts: Vec<String> = entry["variants"]
                .as_object()
                .map(|m| m.keys().cloned().collect())
                .unwrap_or_default();
            efforts.sort_by_key(|k| LEVELS.iter().position(|x| *x == k.as_str()).unwrap_or(99));
            let default = if efforts.iter().any(|k| k == "medium") {
                "medium".to_owned()
            } else {
                efforts.first().cloned().unwrap_or_default()
            };
            entry["efforts"] = json!(efforts);
            entry["default"] = json!(default);
        }
    }
    order
        .into_iter()
        .filter_map(|k| groups.remove(&k))
        .collect()
}

pub(crate) fn verified_variant(spec:&V)->Result<String>{
    check_cached_model(spec)?;
    let guard=MODEL_CACHE.lock().map_err(|_|fail(409,"模型目录暂时不可用"))?;
    let model=guard.as_ref().and_then(|(_,items)|list(items).iter().find(|m|m["id"]==spec["model"])).ok_or_else(||fail(409,"请重新扫描模型"))?;
    let effort=spec["effort"].as_str().unwrap_or_default();
    Ok(model["variants"][effort].as_str().or_else(||model["id"].as_str()).unwrap_or_default().to_owned())
}
pub(crate) fn check_cached_model(spec: &V) -> Result<()> {
    let model = spec["model"].as_str().unwrap_or("");
    let guard = MODEL_CACHE.lock().map_err(|_| fail(409, "Antigravity 模型目录不可用"))?;
    let Some((_,cached)) = guard.as_ref().filter(|(p,_)|Some(p)==locate_executable().ok().as_ref()) else {
        return Err(fail(409, "请先重新扫描 Antigravity 模型"));
    };
    let Some(found) = list(cached).iter().find(|m| m["id"] == model) else {
        return Err(fail(409, "Antigravity 模型已变化，请重新扫描"));
    };
    let effort = spec["effort"].as_str().unwrap_or("");
    if !effort.is_empty() && !list(&found["efforts"]).iter().any(|v| v == effort) {
        return Err(fail(422, "模型不支持该思考深度"));
    }
    Ok(())
}

pub(crate) async fn models(refresh: bool) -> Result {
    let unavailable = |msg: &str| {
        json!({"agent":"antigravity","installed":false,"models":[],"path":"","error":msg})
    };
    let exe = match locate_executable() {
        Ok(p) => p,
        Err(e) => {
            return Ok(unavailable(e.1["message"].as_str().unwrap_or("未找到 Antigravity CLI")));
        }
    };
    let cached = if !refresh {
        MODEL_CACHE.lock().map_err(|_| fail(500, "缓存读取失败"))?.as_ref().filter(|(p,_)|p==&exe).map(|(_,v)|v.clone())
    } else {
        None
    };
    let list_val = if let Some(v) = cached {
        v
    } else {
        let mut cmd = Command::new(&exe);
        cmd.arg("models")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        apply_agy_host_env(&mut cmd);
        apply_proxy_env(&mut cmd);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let output = timeout(Duration::from_secs(20), cmd.output())
            .await
            .map_err(|_| fail(504, "读取 Antigravity 模型超时"))?
            .map_err(|err| fail(502, crate::wire::format_io_error("无法启动 Antigravity CLI", &err)))?;
        let text = String::from_utf8_lossy(&output.stdout);
        let parsed = parse_models(&text);
        if !output.status.success() || parsed.is_empty() {
            let detail = String::from_utf8_lossy(&output.stderr)
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty() && !l.starts_with("Fetching available models"))
                .map(|l| crate::wire::sanitize_error_text(l.as_bytes()))
                .unwrap_or_default();
            let err_msg = if detail.is_empty() {
                "未能读取模型，请运行 agy login 并检查 agy models".to_owned()
            } else {
                format!("未能读取 Antigravity 模型：{detail}")
            };
            return Ok(json!({
                "agent": "antigravity",
                "installed": true,
                "models": [],
                "path": crate::files::plain(&exe),
                "error": err_msg
            }));
        }
        let val = V::Array(parsed);
        if locate_executable().ok().as_ref()!=Some(&exe){return Err(fail(409,"程序已变化，请重新扫描"));}
        *MODEL_CACHE.lock().map_err(|_| fail(500, "缓存写入失败"))? = Some((exe.clone(),val.clone()));
        val
    };
    let error = if list(&list_val).is_empty() {
        "未读取到可用的 Antigravity 模型"
    } else {
        ""
    };
    Ok(json!({
        "agent": "antigravity",
        "installed": true,
        "models": list_val,
        "path": crate::files::plain(&exe),
        "error": error,
    }))
}

fn apply_agy_host_env(cmd: &mut Command) {
    // plan-wbagy23：隔离桌面把 Rust 服务自身 HOME/USERPROFILE/LOCALAPPDATA 重定向到了引擎目录；
    // 仅在调用宿主已安装的 agy.exe 子进程时恢复用户真实目录，使其能够读取既有 agy login 登录态。
    for (src, dst) in [
        ("CHATCODER_AGY_HOME", "HOME"),
        ("CHATCODER_AGY_USERPROFILE", "USERPROFILE"),
        ("CHATCODER_AGY_LOCALAPPDATA", "LOCALAPPDATA"),
        ("CHATCODER_AGY_APPDATA", "APPDATA"),
    ] {
        if let Some(val) = env::var_os(src) {
            let p = PathBuf::from(&val);
            if p.is_absolute() && p.is_dir() {
                cmd.env(dst, val);
            }
        }
    }
}

fn apply_proxy_env(cmd: &mut Command) {
    for name in ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy"] {
        if let Some(v) = env::var_os(name) {
            cmd.env(name, v);
        }
    }
    if let Some(proxy) = global::http_proxy() {
        cmd.env("HTTPS_PROXY", &proxy);
        cmd.env("HTTP_PROXY", &proxy);
    }
    cmd.env_remove("CODEX_THREAD_ID");
    cmd.env_remove("CODEX_INTERNAL_ORIGINATOR_OVERRIDE");
    cmd.env_remove("CODEX_MANAGED_BY_NPM");
}

pub(super) struct CliProc {
    child: Option<Child>,
    pub(super) input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
    _slot: Option<ChildSlot>,
}

impl CliProc {
    pub(super) fn spawn(args: &[String], cwd: &Path, slot: Option<ChildSlot>) -> Result<Self> {
        let exe = locate_executable()?;
        let mut cmd = Command::new(exe);
        apply_agy_host_env(&mut cmd);
        cmd.args(args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        apply_proxy_env(&mut cmd);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let mut child = cmd
            .spawn()
            .map_err(|err| fail(502, crate::wire::format_io_error("无法启动 Antigravity CLI", &err)))?;
        let input = child.stdin.take();
        let stdout = child.stdout.take().ok_or_else(|| fail(502, "Antigravity 输出通道不可用"))?;
        Ok(Self {
            child: Some(child),
            input,
            output: BufReader::new(stdout),
            _slot: slot,
        })
    }

    pub(super) async fn write_json(&mut self, value: &V) -> Result<()> {
        let line = format!("{value}\n");
        let stdin = self.input.as_mut().ok_or_else(|| fail(502, "Antigravity 输入通道已关闭"))?;
        stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|err| fail(502, crate::wire::format_io_error("写入 Antigravity 失败", &err)))?;
        stdin
            .flush()
            .await
            .map_err(|err| fail(502, crate::wire::format_io_error("刷新 Antigravity 管道失败", &err)))
    }

    pub(super) async fn read_json(&mut self) -> Result<V> {
        let secs = global::collab_limits().member_timeout_sec;
        loop {
            let mut line = String::new();
            let read=self.output.read_line(&mut line);
            let n = (if secs==0{read.await}else{timeout(Duration::from_secs(secs),read).await.map_err(|_|fail(504,"Antigravity 等待超时"))?})
                .map_err(|err| fail(502, crate::wire::format_io_error("读取 Antigravity 输出失败", &err)))?;
            if n == 0 {
                return Err(fail(502, "命令行提前退出，请检查登录、网络及 CLI 版本"));
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(V::Object(map)) = serde_json::from_str::<V>(trimmed) {
                return Ok(V::Object(map));
            }
        }
    }

    pub(super) async fn kill_tree(&mut self) {
        self.input.take();
        if let Some(mut child) = self.child.take() {
            if let Some(pid) = child.id() {
                #[cfg(windows)]
                {
                    let mut tk = Command::new("taskkill.exe");
                    tk.args(["/PID", &pid.to_string(), "/T", "/F"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .creation_flags(0x08000000);
                    let _ = timeout(Duration::from_secs(3), tk.status()).await;
                }
            }
            let _ = child.start_kill();
            let _ = timeout(Duration::from_secs(2), child.wait()).await;
        }
    }
}

impl Drop for CliProc {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
    }
}

pub(super) fn apply_usage(active: &Active, slot: usize, usage: &V, aggregate: bool) {
    let Some(obj) = usage.as_object() else { return };
    let count = |keys: &[&str]| -> Option<i64> {
        keys.iter()
            .find_map(|k| obj.get(*k).and_then(V::as_i64).filter(|n| *n >= 0))
    };
    let prompt = count(&["input_tokens", "prompt_tokens", "inputTokens", "promptTokenCount"]);
    let output = count(&["output_tokens", "completion_tokens", "outputTokens", "candidatesTokenCount"]);
    let cached = count(&[
        "cached_input_tokens",
        "cache_read_tokens",
        "cache_read_input_tokens",
        "cachedInputTokens",
        "cacheReadTokens",
        "cachedReadTokens",
        "cachedContentTokenCount",
    ]);
    let reasoning = count(&[
        "reasoning_tokens",
        "thinking_tokens",
        "thoughtTokens",
        "thinkingTokens",
        "reasoningTokens",
        "thoughtsTokenCount",
    ]);
    let window = count(&["context_window", "model_context_window", "contextWindow"]);
    active.progress(|snap| {
        let Some(job) = snap["jobs"].as_array_mut().and_then(|a| a.get_mut(slot)) else { return };
        if aggregate {
            if let Some(v) = window { job["window"] = json!(v); }
            if let Some(v) = prompt { job["total_input"] = json!(v); }
            if let Some(v) = output {
                job["total_output"] = json!(v);
                if job["output"].is_null() { job["output"] = json!(v); }
            }
            if let Some(v) = cached { job["total_cached_input"] = json!(v); }
            if let Some(v) = reasoning { job["reasoning_output"] = json!(v); }
        } else {
            if let Some(v) = prompt { job["input"] = json!(v); }
            if let Some(v) = output { job["output"] = json!(v); }
            if let Some(v) = window { job["window"] = json!(v); }
            if let Some(v) = cached { job["cached_input"] = json!(v); }
            if let Some(v) = reasoning { job["reasoning_output"] = json!(v); }
        }
    });
}

fn check_context(ctx: &mut Option<String>, source: &V) -> Result<()> {
    let sid = source["conversation_id"]
        .as_str()
        .or_else(|| source["session_id"].as_str())
        .filter(|s| !s.trim().is_empty());
    if let Some(sid) = sid {
        if let Some(existing) = ctx.as_deref()
            && existing != sid
        {
            return Err(fail(409, "Antigravity 返回了其他会话，未覆盖原上下文"));
        }
        if ctx.is_none() {
            *ctx = Some(sid.to_owned());
        }
    }
    Ok(())
}

fn apply_stream_event(active: &Active, slot: usize, ctx: &mut Option<String>, event: &V) -> Result<bool> {
    let kind = event["event"]
        .as_str()
        .or_else(|| event["type"].as_str())
        .unwrap_or("");
    if kind == "init" {
        check_context(ctx, event)?;
        check_context(ctx, &event["init"])?;
        active.set_slot_state(slot, "running", "处理中");
        return Ok(false);
    }
    if kind == "step_update" {
        let step = if event["step_update"].is_object() {
            &event["step_update"]
        } else {
            event
        };
        check_context(ctx, step)?;
        let stype = step["step_type"].as_str().unwrap_or("").to_ascii_lowercase();
        let key = step["step_index"].as_i64().map(|n| n.to_string()).unwrap_or_default();
        let info = if step["tool_info"].is_object() {
            &step["tool_info"]
        } else {
            &step["tool_call"]
        };
        let is_thought = matches!(stype.as_str(), "thinking" | "thought" | "reasoning");
        let full_think = step["thinking"]
            .as_str()
            .or_else(|| step["thought"].as_str())
            .or_else(|| is_thought.then(|| step["text"].as_str()).flatten());
        let delta_think = step["thinking_delta"]
            .as_str()
            .or_else(|| step["thought_delta"].as_str())
            .or_else(|| is_thought.then(|| step["text_delta"].as_str()).flatten());
        if let Some(t) = full_think.filter(|s| !s.is_empty()) {
            active.update("thinking.snapshot",&json!({"agent_id":slot,"delta":t}));
        } else if let Some(d) = delta_think.filter(|s| !s.is_empty()) {
            active.update("thinking.delta", &json!({"agent_id": slot, "delta": d}));
        }
        if stype == "plan" {
            let raw_steps = if step["entries"].is_array() {
                &step["entries"]
            } else {
                &step["steps"]
            };
            if raw_steps.is_array() {
                active.progress(|snap| {
                    if let Some(j) = snap["jobs"].as_array_mut().and_then(|a| a.get_mut(slot)) {
                        j["plan"] = raw_steps.clone();
                    }
                });
            }
        } else if matches!(stype.as_str(), "tool" | "tool_execution" | "tool_use") || info.is_object() {
            let raw_state = step["state"]
                .as_str()
                .or_else(|| info["state"].as_str())
                .unwrap_or("")
                .to_ascii_uppercase();
            let done = matches!(raw_state.as_str(), "DONE" | "ERROR" | "FAILED" | "SUCCESS" | "COMPLETED");
            let failed = !info["error"].is_null() || matches!(raw_state.as_str(), "ERROR" | "FAILED");
            let call_key = if !key.is_empty() {
                key
            } else {
                info["id"].as_str().unwrap_or("0").to_owned()
            };
            let name = step["tool_name"]
                .as_str()
                .or_else(|| info["name"].as_str())
                .unwrap_or("工具");
            let args = info.get("parameters").or_else(|| info.get("arguments")).cloned().unwrap_or(V::Null);
            let output = info.get("output").or_else(|| info.get("result")).or_else(|| info.get("error")).cloned().unwrap_or(V::Null);
            active.update(if done||failed{"tool.result"}else{"tool.call"},&json!({
                "agent_id":slot,"call_key":call_key,"tool":name,"args":args,"output":output,"ok":!failed,
                "duration_ms":info["duration_ms"],"returncode":info["returncode"],"change_stat":info["change_stat"],
                "files":info["files"],"diff":info["diff"]
            }));
        } else if matches!(stype.as_str(), "agent_response" | "assistant" | "message") {
            if let Some(t) = step["text"].as_str().filter(|s| !s.is_empty()) {
                active.update("token.snapshot",&json!({"agent_id":slot,"delta":t}));
            } else if let Some(d) = step["text_delta"].as_str().filter(|s| !s.is_empty()) {
                active.update("token.delta", &json!({"agent_id": slot, "delta": d}));
            }
        }
        if stype != "checkpoint" && step["usage"].is_object() {
            apply_usage(active, slot, &step["usage"], false);
        }
        return Ok(false);
    }
    if kind == "result" {
        let res = if event["result"].is_object() {
            &event["result"]
        } else {
            event
        };
        check_context(ctx, res)?;
        let status = res["status"].as_str().unwrap_or("").to_ascii_uppercase();
        if !status.is_empty() && status != "SUCCESS" {
            let msg = res["error"].as_str().unwrap_or("Antigravity 执行失败");
            return Err(fail(502, msg));
        }
        let u = if res["usage"].is_object() { &res["usage"] } else { &res["total_usage"] };
        if u.is_object() {
            apply_usage(active, slot, u, true);
        }
        if let Some(resp) = res["response"].as_str().or_else(|| res["output"].as_str())
            && !resp.trim().is_empty()
        {
            active.update("token.snapshot",&json!({"agent_id":slot,"delta":resp.trim()}));
        }
        return Ok(true);
    }
    Ok(false)
}

pub(crate) async fn run_turn(
    active: &Active,
    slot: usize,
    spec: &V,
    cwd: &str,
    prompt: &str,
    prior_ctx: Option<&str>,
    resources: Option<&BoundResources>,
    host: &Supervisor,
    child_slot: Option<ChildSlot>,
) -> Result<Option<String>> {
    if host.is_closing() {
        return Err(fail(503, "工作台正在关闭"));
    }
    let cwd_path = Path::new(cwd);
    let mut ctx = prior_ctx.filter(|s| !s.trim().is_empty()).map(str::to_owned);
    match acp::try_run(active, slot, spec, cwd_path, prompt, &mut ctx, resources, host, child_slot).await {
        Ok(Some(final_ctx)) => return Ok(final_ctx),
        Ok(None) => {} // 提交前 UnsupportedACP 或斜杠命令，安全回退到 stream-json
        Err(err) => return Err(err),
    }
    if resources.is_some_and(|b| !b.external_mcp_for("antigravity").is_empty()) {
        return Err(fail(409, "当前 Antigravity 不支持通过 ACP 转交 MCP，请取消该成员的 MCP 引用后重试"));
    }
    active.progress(|snap| {
        if let Some(j) = snap["jobs"].as_array_mut().and_then(|a| a.get_mut(slot)) {
            j["transport"] = json!("stream-json");
        }
    });
    let mut cfg = global::collab_limits();
    if spec["member_id"].is_string(){
        cfg.agy_skip_permissions=false;cfg.agy_sandbox=true;cfg.agy_mode="plan".into();
    }
    let variant = spec["variant"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| spec["model"].as_str())
        .unwrap_or("");
    let effort = spec["effort"].as_str().unwrap_or("");
    let mut args = vec![
        "--input-format".into(),
        "stream-json".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--model".into(),
        variant.to_owned(),
        "--disable-slash-commands".into(),
    ];
    if !effort.is_empty() && variant == spec["model"].as_str().unwrap_or("") {
        args.push("--effort".into());
        args.push(effort.to_owned());
    }
    if matches!(cfg.agy_mode.as_str(), "auto" | "accept-edits" | "plan") {
        args.push("--mode".into());
        args.push(cfg.agy_mode);
    }
    if cfg.agy_skip_permissions {
        args.push("--dangerously-skip-permissions".into());
    }
    if cfg.agy_sandbox {
        args.push("--sandbox".into());
    }
    if let Some(bundle) = resources {
        for dir in bundle.upload_dirs() {
            args.push("--add-dir".into());
            args.push(dir);
        }
    }
    if let Some(existing) = ctx.as_deref() {
        args.push("--conversation".into());
        args.push(existing.to_owned());
    }
    let enriched = match resources {
        Some(bundle) => bundle.with_extracted_uploads(prompt),
        None => prompt.to_owned(),
    };
    let mut proc = CliProc::spawn(&args, cwd_path, None)?;
    proc.write_json(&json!({"event":"user","message":{"content":enriched}})).await?;
    proc.input.take();
    let mut stop = active.running();
    let mut closing = host.subscribe();
    let result = loop {
        tokio::select! {
            biased;
            _ = stop.changed() => break Ok(None),
            _ = async { let _ = closing.wait_for(|v| *v).await; } => break Ok(None),
            ev = proc.read_json() => match ev {
                Ok(v) => match apply_stream_event(active, slot, &mut ctx, &v) {
                    Ok(true) => break Ok(ctx),
                    Ok(false) => {}
                    Err(e) => break Err(e),
                },
                Err(e) => break Err(e),
            }
        }
    };
    proc.kill_tree().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_agy_model_variants() {
        let raw = "gemini-2.5-pro-high Gemini 2.5 Pro (High)\ngemini-2.5-pro-low Gemini 2.5 Pro (Low)\nclaude-sonnet-4 Claude Sonnet 4\n";
        let list = parse_models(raw);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["id"], "gemini-2.5-pro");
        assert_eq!(list[0]["efforts"], json!(["low", "high"]));
        assert_eq!(list[1]["id"], "claude-sonnet-4");
    }
}
