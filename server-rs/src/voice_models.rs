//! plan-r0108-2：轻量本地神经网络语音转文字（STT）三档模型按需自动下载与管理（仅负责语音转文字，主推理始终走会话所配模型）。
use crate::{global, store::*};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicU8, Ordering},
    },
    time::{Duration, Instant},
};

const CANCEL_NONE: u8 = 0;
const CANCEL_PAUSE: u8 = 1;
const CANCEL_ABORT: u8 = 2;
static CANCEL_MODE: AtomicU8 = AtomicU8::new(CANCEL_NONE);

#[derive(Clone, Copy)]
pub(crate) struct TierSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub badge: &'static str,
    pub size_mb: u64,
    pub desc: &'static str,
    pub kind: &'static str, // "zipformer_streaming" | "sensevoice" | "whisper"
    pub archive_urls: &'static [&'static str],
    pub recommended: bool,
}

// plan-r0108-3：国内实测高速镜像优先（gh-proxy.org / ghproxy.net 实测 HTTP 200），GitHub 直连与备用镜像兜底。
const RUNTIME_URLS: &[&str] = &[
    "https://gh-proxy.org/https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.10.30/sherpa-onnx-v1.10.30-win-x64-shared.tar.bz2",
    "https://ghproxy.net/https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.10.30/sherpa-onnx-v1.10.30-win-x64-shared.tar.bz2",
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.10.30/sherpa-onnx-v1.10.30-win-x64-shared.tar.bz2",
    "https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.10.30/sherpa-onnx-v1.10.30-win-x64-shared.tar.bz2",
];

pub(crate) const TIERS: &[TierSpec] = &[
    TierSpec {
        id: "x-asr-streaming",
        label: "实时流式档 · X-ASR 160ms",
        badge: "极速流式",
        size_mb: 128,
        desc: "160ms 边说边出字、中英混排自带标点，实时听写与语音打断体验最流畅",
        kind: "zipformer_streaming",
        archive_urls: &[
            "https://gh-proxy.org/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05.tar.bz2",
            "https://ghproxy.net/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05.tar.bz2",
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05.tar.bz2",
            "https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05.tar.bz2",
        ],
        recommended: true,
    },
    TierSpec {
        id: "whisper-tiny",
        label: "轻量极速档 · Whisper Tiny",
        badge: "最轻量",
        size_mb: 75,
        desc: "体积最小、下载最快、老旧 CPU 也能流畅运行，适合短句与日常中英文指令",
        kind: "whisper",
        archive_urls: &[
            "https://gh-proxy.org/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.tar.bz2",
            "https://ghproxy.net/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.tar.bz2",
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.tar.bz2",
            "https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.tar.bz2",
        ],
        recommended: false,
    },
    TierSpec {
        id: "sensevoice-small",
        label: "均衡推荐档 · SenseVoice Small",
        badge: "高精度离线",
        size_mb: 160,
        desc: "中英混排极准、自带标点、CPU 约 0.2 秒出字，离线整句语音转写稳健之选",
        kind: "sensevoice",
        archive_urls: &[
            "https://gh-proxy.org/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
            "https://ghproxy.net/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
            "https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
        ],
        recommended: false,
    },
    TierSpec {
        id: "whisper-small",
        label: "高精度档 · Whisper Small",
        badge: "高精度",
        size_mb: 240,
        desc: "长段口述、复杂技术术语与带口音中文识别精度更高，多语种全覆盖",
        kind: "whisper",
        archive_urls: &[
            "https://gh-proxy.org/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-small.tar.bz2",
            "https://ghproxy.net/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-small.tar.bz2",
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-small.tar.bz2",
            "https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-small.tar.bz2",
        ],
        recommended: false,
    },
];

#[derive(Clone, Default)]
pub(crate) struct DownloadProgress {
    pub active: bool,
    pub paused: bool,
    pub tier: String,
    pub stage: String,
    pub downloaded: u64,
    pub total: u64,
    pub speed_bps: u64,
    pub error: String,
}

static PROGRESS: LazyLock<Mutex<DownloadProgress>> = LazyLock::new(Default::default);

pub(crate) fn tier_spec(id: &str) -> Option<&'static TierSpec> {
    TIERS.iter().find(|t| t.id == id)
}

pub(crate) fn models_root() -> PathBuf {
    if let Some(dir) = std::env::var_os("CHATCODER_VOICE_MODELS_DIR") {
        let p = PathBuf::from(dir);
        if p.is_absolute() { return p; }
    }
    if let Some(profile) = std::env::var_os("CHATCODER_DESKTOP_PROFILE") {
        let p = PathBuf::from(profile);
        if p.is_absolute() { return p.join("voice-models"); }
    }
    std::env::temp_dir().join("chatcoder-voice-models")
}

fn state_path() -> PathBuf { models_root().join("state.json") }

pub(crate) fn read_state() -> V {
    fs::read_to_string(state_path())
        .ok()
        .and_then(|s| serde_json::from_str::<V>(&s).ok())
        .filter(V::is_object)
        .unwrap_or_else(|| json!({}))
}

pub(crate) fn save_state(patch: &V) -> Result<()> {
    let root = models_root();
    fs::create_dir_all(&root).map_err(|e| fail(500, format!("创建语音模型目录失败：{e}")))?;
    let mut cur = read_state();
    if let (Some(dst), Some(src)) = (cur.as_object_mut(), patch.as_object()) {
        for (k, v) in src { dst.insert(k.clone(), v.clone()); }
    }
    let tmp = root.join("state.json.tmp");
    let raw = serde_json::to_string_pretty(&cur).map_err(|_| fail(500, "序列化语音配置失败"))?;
    fs::write(&tmp, raw).map_err(|e| fail(500, format!("保存语音配置失败：{e}")))?;
    let _ = fs::remove_file(state_path());
    fs::rename(&tmp, state_path()).map_err(|e| fail(500, format!("写入语音配置失败：{e}")))?;
    Ok(())
}

fn find_file(dir: &Path, pred: &dyn Fn(&str) -> bool) -> Option<PathBuf> {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(rd) = fs::read_dir(&cur) else { continue };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.file_name().and_then(|n| n.to_str()).is_some_and(pred) {
                return Some(p);
            }
        }
    }
    None
}

pub(crate) fn runtime_exe() -> Option<PathBuf> {
    let dir = models_root().join("runtime");
    find_file(&dir, &|n| n.eq_ignore_ascii_case("sherpa-onnx-offline.exe"))
}

#[derive(Clone)]
pub(crate) struct ResolvedTier {
    pub spec: &'static TierSpec,
    pub exe: PathBuf,
    pub tokens: PathBuf,
    pub model: Option<PathBuf>,
    pub encoder: Option<PathBuf>,
    pub decoder: Option<PathBuf>,
    pub joiner: Option<PathBuf>,
}

pub(crate) fn resolve_tier(id: &str) -> Option<ResolvedTier> {
    let spec = tier_spec(id)?;
    let exe = runtime_exe()?;
    let dir = models_root().join(id);
    let tokens = find_file(&dir, &|n| n.to_ascii_lowercase().ends_with("tokens.txt"))?;
    if spec.kind == "zipformer_streaming" {
        // plan-r0108-13：160ms 流式 Zipformer Transducer 档位（encoder + decoder + joiner + tokens）。
        let encoder = find_file(&dir, &|n| n.to_ascii_lowercase().contains("encoder") && n.to_ascii_lowercase().ends_with(".int8.onnx"))
            .or_else(|| find_file(&dir, &|n| n.to_ascii_lowercase().contains("encoder") && n.to_ascii_lowercase().ends_with(".onnx")))?;
        let decoder = find_file(&dir, &|n| n.to_ascii_lowercase().contains("decoder") && n.to_ascii_lowercase().ends_with(".int8.onnx"))
            .or_else(|| find_file(&dir, &|n| n.to_ascii_lowercase().contains("decoder") && n.to_ascii_lowercase().ends_with(".onnx")))?;
        let joiner = find_file(&dir, &|n| n.to_ascii_lowercase().contains("joiner") && n.to_ascii_lowercase().ends_with(".int8.onnx"))
            .or_else(|| find_file(&dir, &|n| n.to_ascii_lowercase().contains("joiner") && n.to_ascii_lowercase().ends_with(".onnx")))?;
        Some(ResolvedTier {
            spec,
            exe,
            tokens,
            model: None,
            encoder: Some(encoder),
            decoder: Some(decoder),
            joiner: Some(joiner),
        })
    } else if spec.kind == "sensevoice" {
        let model = find_file(&dir, &|n| n.to_ascii_lowercase().ends_with("model.int8.onnx"))
            .or_else(|| find_file(&dir, &|n| n.to_ascii_lowercase().ends_with(".onnx")))?;
        Some(ResolvedTier { spec, exe, tokens, model: Some(model), encoder: None, decoder: None, joiner: None })
    } else {
        let encoder = find_file(&dir, &|n| n.to_ascii_lowercase().contains("encoder") && n.to_ascii_lowercase().ends_with(".int8.onnx"))
            .or_else(|| find_file(&dir, &|n| n.to_ascii_lowercase().contains("encoder") && n.to_ascii_lowercase().ends_with(".onnx")))?;
        let decoder = find_file(&dir, &|n| n.to_ascii_lowercase().contains("decoder") && n.to_ascii_lowercase().ends_with(".int8.onnx"))
            .or_else(|| find_file(&dir, &|n| n.to_ascii_lowercase().contains("decoder") && n.to_ascii_lowercase().ends_with(".onnx")))?;
        Some(ResolvedTier { spec, exe, tokens, model: None, encoder: Some(encoder), decoder: Some(decoder), joiner: None })
    }
}

pub(crate) fn is_tier_installed(id: &str) -> bool {
    resolve_tier(id).is_some()
}

pub(crate) fn active_engine() -> String {
    let st = read_state();
    if let Some(a) = st["active"].as_str().filter(|s| !s.is_empty()) {
        if matches!(a, "system" | "cloud") || is_tier_installed(a) {
            return a.to_owned();
        }
    }
    for t in TIERS {
        if is_tier_installed(t.id) { return t.id.to_owned(); }
    }
    String::new()
}

pub(crate) fn status_json() -> V {
    let st = read_state();
    let active = active_engine();
    let prog = PROGRESS.lock().map(|g| g.clone()).unwrap_or_default();
    let tiers: Vec<V> = TIERS.iter().map(|t| {
        let installed = is_tier_installed(t.id);
        json!({
            "id": t.id, "name": t.label, "label": t.label, "badge": t.badge, "size_mb": t.size_mb,
            "tagline": t.desc, "desc": t.desc, "kind": t.kind, "recommended": t.recommended,
            "installed": installed, "active": active == t.id,
        })
    }).collect();
    let pct = if prog.total > 0 { ((prog.downloaded * 100) / prog.total).min(100) } else { 0 };
    let active_val = if active.is_empty() { V::Null } else { json!(active) };
    json!({
        "ok": true,
        "active": active_val,
        "ready": !active.is_empty(),
        "models_dir": models_root().to_string_lossy(),
        "refine_model_id": st["refine_model_id"].as_i64().unwrap_or(0).max(0),
        "has_local_model": TIERS.iter().any(|t| is_tier_installed(t.id)),
        "runtime_installed": runtime_exe().is_some(),
        "runtime_ready": runtime_exe().is_some(),
        "system_available": cfg!(windows),
        "cloud_configured": st["cloud_url"].as_str().is_some_and(|s| !s.trim().is_empty()),
        "cloud_url": st["cloud_url"].as_str().unwrap_or(""),
        "cloud_model": st["cloud_model"].as_str().unwrap_or("whisper-1"),
        "tiers": tiers,
        "download": {
            "active": prog.active, "paused": prog.paused, "tier": prog.tier, "stage": prog.stage,
            "downloaded_bytes": prog.downloaded, "downloaded": prog.downloaded,
            "total_bytes": prog.total, "total": prog.total,
            "percent": pct, "pct": pct, "speed_bps": prog.speed_bps,
            "error": if prog.error.is_empty() { V::Null } else { json!(prog.error) },
        }
    })
}

fn set_progress(f: impl FnOnce(&mut DownloadProgress)) {
    if let Ok(mut g) = PROGRESS.lock() { f(&mut g); }
}

fn check_cancelled(dst: &Path) -> Result<()> {
    match CANCEL_MODE.load(Ordering::Acquire) {
        CANCEL_PAUSE => Err(fail(499, "PAUSED")),
        CANCEL_ABORT => {
            let _ = fs::remove_file(dst);
            Err(fail(499, "CANCELLED"))
        }
        _ => Ok(()),
    }
}

async fn download_with_mirrors(urls: &[&str], dst: &Path, stage_label: &str) -> Result<()> {
    let mut b = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(600));
    if let Some(proxy_url) = global::http_proxy()
        && let Ok(p) = reqwest::Proxy::all(&proxy_url)
    {
        b = b.proxy(p);
    }
    let client = b.build().map_err(|_| fail(500, "初始化下载客户端失败"))?;
    let mut last_err = String::from("下载源均不可达");
    for (idx, url) in urls.iter().enumerate() {
        check_cancelled(dst)?;
        let existing = fs::metadata(dst).ok().map_or(0, |m| m.len());
        let mirror_hint = if idx == 0 { stage_label.to_owned() } else { format!("{stage_label}（备用线路 {}）", idx + 1) };
        set_progress(|p| { p.stage = mirror_hint.clone(); p.downloaded = existing; p.speed_bps = 0; });
        let mut req = client.get(*url).header("User-Agent", "ChatCoder/0.10.8");
        if existing > 0 {
            req = req.header("Range", format!("bytes={existing}-"));
        }
        let Ok(Ok(mut resp)) = tokio::time::timeout(Duration::from_secs(12), req.send()).await else {
            last_err = format!("连接超时：{url}");
            continue;
        };
        let status = resp.status();
        if status.as_u16() == 416 && existing > 1024 {
            return Ok(());
        }
        if !status.is_success() {
            last_err = format!("下载源返回 HTTP {}", status.as_u16());
            continue;
        }
        let resumed = status.as_u16() == 206 && existing > 0;
        let base_offset = if resumed { existing } else { 0 };
        let total = resp.content_length().map_or(0, |cl| base_offset + cl);
        set_progress(|p| { p.downloaded = base_offset; p.total = total; });
        let file_res = if resumed {
            fs::OpenOptions::new().append(true).open(dst)
        } else {
            fs::File::create(dst)
        };
        let Ok(mut file) = file_res else {
            return Err(fail(500, "无法创建临时下载文件"));
        };
        let t0 = Instant::now();
        let mut got = base_offset;
        let mut session_got = 0u64;
        let mut failed = false;
        loop {
            check_cancelled(dst)?;
            match tokio::time::timeout(Duration::from_secs(15), resp.chunk()).await {
                Ok(Ok(Some(chunk))) => {
                    if file.write_all(&chunk).is_err() { failed = true; last_err = "写入磁盘失败".into(); break; }
                    let n = chunk.len() as u64;
                    got += n;
                    session_got += n;
                    let elapsed = t0.elapsed().as_secs_f64().max(0.1);
                    set_progress(|p| { p.downloaded = got; p.speed_bps = (session_got as f64 / elapsed) as u64; });
                }
                Ok(Ok(None)) => break,
                Ok(Err(_)) => { failed = true; last_err = "下载流中断".into(); break; }
                Err(_) => { failed = true; last_err = "下载停滞超时，切换线路".into(); break; }
            }
        }
        check_cancelled(dst)?;
        let _ = file.flush();
        if !failed && got > 1024 && (total == 0 || got >= total) {
            return Ok(());
        }
        if !resumed && got == 0 {
            let _ = fs::remove_file(dst);
        }
    }
    Err(fail(502, format!("{stage_label}失败：{last_err}（可先点击「系统内置语音试用」，或在设置中配置代理后重试）")))
}

pub(crate) fn cancel_download(pause: bool) -> Result<V> {
    let was_active = PROGRESS.lock().map(|g| g.active).unwrap_or(false);
    CANCEL_MODE.store(if pause { CANCEL_PAUSE } else { CANCEL_ABORT }, Ordering::Release);
    if !was_active {
        if !pause {
            let root = models_root();
            if let Ok(rd) = fs::read_dir(&root) {
                for e in rd.flatten() {
                    if e.file_name().to_string_lossy().ends_with(".part") {
                        let _ = fs::remove_file(e.path());
                    }
                }
            }
            set_progress(|p| { *p = DownloadProgress::default(); });
        }
    } else {
        set_progress(|p| {
            p.stage = if pause { "正在暂停…".into() } else { "正在取消…".into() };
        });
    }
    Ok(status_json())
}

fn extract_tar(archive: &Path, dst: &Path) -> Result<()> {
    let _ = fs::remove_dir_all(dst);
    fs::create_dir_all(dst).map_err(|e| fail(500, format!("创建解压目录失败：{e}")))?;
    let mut cmd = std::process::Command::new("tar.exe");
    cmd.args(["-xf"]).arg(archive).arg("-C").arg(dst);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.output().map_err(|e| fail(500, format!("调用系统 tar.exe 解压失败：{e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(fail(500, format!("解压模型归档失败：{}", err.trim().chars().take(160).collect::<String>())));
    }
    Ok(())
}

pub(crate) fn start_download(tier_id: &str) -> Result<V> {
    let spec = tier_spec(tier_id).ok_or_else(|| fail(422, "未知的语音模型档位"))?;
    if is_tier_installed(spec.id) {
        save_state(&json!({"active": spec.id}))?;
        return Ok(status_json());
    }
    CANCEL_MODE.store(CANCEL_NONE, Ordering::Release);
    {
        let mut g = PROGRESS.lock().unwrap();
        if g.active {
            return Err(fail(409, format!("正在下载 {}，可点击暂停或取消后重试", g.tier)));
        }
        *g = DownloadProgress { active: true, paused: false, tier: spec.id.to_owned(), stage: "正在连接高速下载源…".into(), ..Default::default() };
    }
    let id = spec.id.to_owned();
    tokio::spawn(async move {
        let root = models_root();
        let _ = fs::create_dir_all(&root);
        let run = async {
            if runtime_exe().is_none() {
                let rt_arc = root.join("runtime.tar.bz2.part");
                let rt_stage = root.join("runtime.stage");
                download_with_mirrors(RUNTIME_URLS, &rt_arc, "正在下载轻量推理运行库（约 18 MB）").await?;
                set_progress(|p| p.stage = "正在解压推理运行库…".into());
                let (a, s) = (rt_arc.clone(), rt_stage.clone());
                tokio::task::spawn_blocking(move || extract_tar(&a, &s)).await.map_err(|_| fail(500, "解压中断"))??;
                let _ = fs::remove_file(&rt_arc);
                let rt_final = root.join("runtime");
                let _ = fs::remove_dir_all(&rt_final);
                fs::rename(&rt_stage, &rt_final).map_err(|e| fail(500, format!("安装运行库失败：{e}")))?;
            }
            let m_arc = root.join(format!("{id}.tar.bz2.part"));
            let m_stage = root.join(format!("{id}.stage"));
            download_with_mirrors(spec.archive_urls, &m_arc, &format!("正在下载 {}（约 {} MB）", spec.label, spec.size_mb)).await?;
            set_progress(|p| p.stage = "正在解压并校验语音模型…".into());
            let (a, s) = (m_arc.clone(), m_stage.clone());
            tokio::task::spawn_blocking(move || extract_tar(&a, &s)).await.map_err(|_| fail(500, "解压中断"))??;
            let _ = fs::remove_file(&m_arc);
            let m_final = root.join(&id);
            let _ = fs::remove_dir_all(&m_final);
            fs::rename(&m_stage, &m_final).map_err(|e| fail(500, format!("安装语音模型失败：{e}")))?;
            if !is_tier_installed(&id) {
                return Err(fail(500, "模型文件校验未通过（缺少 onnx 或 tokens 文件）"));
            }
            save_state(&json!({"active": id}))?;
            Ok::<(), Fault>(())
        }.await;
        set_progress(|p| {
            p.active = false;
            p.speed_bps = 0;
            match &run {
                Ok(()) => { p.paused = false; p.stage = "已完成".into(); p.error.clear(); p.downloaded = p.total; }
                Err(e) => {
                    let msg = e.1["message"].as_str().unwrap_or("下载失败");
                    if msg == "PAUSED" {
                        p.paused = true;
                        p.stage = "已暂停（已保留已下载断点）".into();
                        p.error.clear();
                    } else if msg == "CANCELLED" {
                        *p = DownloadProgress::default();
                    } else {
                        p.paused = false;
                        p.stage = "失败".into();
                        p.error = msg.to_owned();
                    }
                }
            }
        });
    });
    Ok(status_json())
}

pub(crate) fn select_engine(body: &V) -> Result<V> {
    // plan-r0108-3：同时兼容前端传入 active 与 tier 字段，避免切换已下载模型时静默未生效。
    let tier = body["active"]
        .as_str()
        .or_else(|| body["tier"].as_str())
        .unwrap_or("")
        .trim();
    let mut patch = serde_json::Map::new();
    if let Some(u) = body["cloud_url"].as_str() { patch.insert("cloud_url".into(), json!(u.trim())); }
    if let Some(k) = body["cloud_key"].as_str() { patch.insert("cloud_key".into(), json!(k.trim())); }
    if let Some(m) = body["cloud_model"].as_str().filter(|s| !s.trim().is_empty()) { patch.insert("cloud_model".into(), json!(m.trim())); }
    if let Some(rid) = body["refine_model_id"].as_i64() { patch.insert("refine_model_id".into(), json!(rid.max(0))); }
    if !tier.is_empty() {
        if tier != "system" && tier != "cloud" && !is_tier_installed(tier) {
            return Err(fail(409, "该档位模型尚未下载，请先下载后再启用"));
        }
        patch.insert("active".into(), json!(tier));
        // plan-r0108-13：切换语音引擎或模型档位时立即释放常驻识别器内存。
        crate::sherpa_resident::evict_resident();
    }
    save_state(&V::Object(patch))?;
    Ok(status_json())
}

pub(crate) fn remove_tier(tier_id: &str) -> Result<V> {
    let spec = tier_spec(tier_id).ok_or_else(|| fail(422, "未知的语音模型档位"))?;
    // plan-r0108-13：删除模型文件前先卸载常驻引擎，避免 Windows 文件句柄占用导致删除失败。
    crate::sherpa_resident::evict_resident();
    let dir = models_root().join(spec.id);
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| fail(500, format!("删除语音模型失败：{e}")))?;
    }
    let cur = read_state();
    if cur["active"].as_str() == Some(spec.id) {
        let next = TIERS.iter().find(|t| is_tier_installed(t.id)).map_or("", |t| t.id);
        let _ = save_state(&json!({"active": next}));
    }
    Ok(status_json())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn curated_tiers_have_four_valid_entries_with_one_recommended() {
        assert_eq!(TIERS.len(), 4);
        assert_eq!(TIERS.iter().filter(|t| t.recommended).count(), 1);
        assert_eq!(tier_spec("x-asr-streaming").unwrap().kind, "zipformer_streaming");
        assert!(tier_spec("x-asr-streaming").unwrap().recommended);
        assert!(tier_spec("sensevoice-small").is_some());
        assert!(tier_spec("whisper-tiny").is_some());
        assert!(tier_spec("whisper-small").is_some());
        assert!(tier_spec("../evil").is_none());
        let st = status_json();
        let tiers = st["tiers"].as_array().unwrap();
        assert_eq!(tiers.len(), 4);
        assert!(tiers.iter().all(|t| t["name"].is_string() && t["tagline"].is_string()));
        assert!(st["download"]["percent"].is_u64());
        assert!(st["download"]["downloaded_bytes"].is_u64());
    }
}
