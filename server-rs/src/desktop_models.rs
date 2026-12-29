//! plan-r0108-10 / plan-r0108-13：电脑操控本地推荐快模型（官方 Qwen3-VL 2B/4B/8B GGUF + llama.cpp Vulkan/CPU 运行库）
//! 支持国内镜像高速断点续传下载、暂停/继续/取消、一键启用/停用、自动拉起本机 127.0.0.1 OpenAI 兼容服务及空闲回收。
#[path = "desktop_models_server.rs"]
mod srv;

pub(crate) use srv::{ensure_running, stop_server, touch_used};

use crate::{global, input::Input, store::*};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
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

const RUNTIME_SIZE_BYTES: u64 = 31_192_005;
const MIN_MODEL_BYTES: u64 = 100 * 1024 * 1024;
const MIN_MMPROJ_BYTES: u64 = 50 * 1024 * 1024;

// 2026-12-26 实测 HTTP 206 可达且字节精确匹配（gh-proxy.org / ghproxy.net 国内高速代理优先，GitHub 直连兜底）
const RUNTIME_URLS: &[&str] = &[
    "https://gh-proxy.org/https://github.com/ggml-org/llama.cpp/releases/download/b13712/llama-b13712-bin-win-vulkan-x64.zip",
    "https://ghproxy.net/https://github.com/ggml-org/llama.cpp/releases/download/b13712/llama-b13712-bin-win-vulkan-x64.zip",
    "https://github.com/ggml-org/llama.cpp/releases/download/b13712/llama-b13712-bin-win-vulkan-x64.zip",
    "https://gh-proxy.com/https://github.com/ggml-org/llama.cpp/releases/download/b13712/llama-b13712-bin-win-vulkan-x64.zip",
];

#[derive(Clone, Copy)]
pub(crate) struct FastTierSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub badge: &'static str,
    pub size_mb: u64,
    pub hw_hint: &'static str,
    pub desc: &'static str,
    pub model_bytes: u64,
    pub mmproj_bytes: u64,
    pub model_urls: &'static [&'static str],
    pub mmproj_urls: &'static [&'static str],
    pub recommended: bool,
}

pub(crate) const TIERS: &[FastTierSpec] = &[
    FastTierSpec {
        id: "qwen3-vl-2b",
        label: "轻量极速档 · Qwen3-VL 2B",
        badge: "最轻量",
        size_mb: 1481,
        hw_hint: "CPU / 2~3 GB 显存",
        desc: "体积最小、响应最快，低配笔记本或纯 CPU 也能跑，适合简单点选、输入与滚动循环",
        model_bytes: 1_107_409_952,
        mmproj_bytes: 445_053_216,
        model_urls: &[
            "https://hf-mirror.com/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/main/Qwen3VL-2B-Instruct-Q4_K_M.gguf",
            "https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/main/Qwen3VL-2B-Instruct-Q4_K_M.gguf",
        ],
        mmproj_urls: &[
            "https://hf-mirror.com/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/main/mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf",
            "https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/main/mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf",
        ],
        recommended: false,
    },
    FastTierSpec {
        id: "qwen3-vl-4b",
        label: "均衡推荐档 · Qwen3-VL 4B",
        badge: "推荐",
        size_mb: 2815,
        hw_hint: "4~6 GB 显存 / 多核 CPU",
        desc: "中英文界面识字、SoM 编号定位与工具调用最均衡，日常桌面与浏览器提速首选",
        model_bytes: 2_497_281_664,
        mmproj_bytes: 453_974_304,
        model_urls: &[
            "https://hf-mirror.com/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/main/Qwen3VL-4B-Instruct-Q4_K_M.gguf",
            "https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/main/Qwen3VL-4B-Instruct-Q4_K_M.gguf",
        ],
        mmproj_urls: &[
            "https://hf-mirror.com/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/main/mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf",
            "https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/main/mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf",
        ],
        recommended: true,
    },
    FastTierSpec {
        id: "qwen3-vl-8b",
        label: "高精度档 · Qwen3-VL 8B",
        badge: "高精度",
        size_mb: 5512,
        hw_hint: "8 GB+ 显存（RTX 3060/4060+）",
        desc: "密集表格、小字按钮与多步桌面流程识别更稳，适合独立显卡电脑长期驻留",
        model_bytes: 5_027_784_800,
        mmproj_bytes: 752_289_728,
        model_urls: &[
            "https://hf-mirror.com/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/main/Qwen3VL-8B-Instruct-Q4_K_M.gguf",
            "https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/main/Qwen3VL-8B-Instruct-Q4_K_M.gguf",
        ],
        mmproj_urls: &[
            "https://hf-mirror.com/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/main/mmproj-Qwen3VL-8B-Instruct-Q8_0.gguf",
            "https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/main/mmproj-Qwen3VL-8B-Instruct-Q8_0.gguf",
        ],
        recommended: false,
    },
];

#[derive(Clone, Default)]
struct DownloadProgress {
    active: bool,
    paused: bool,
    tier: String,
    stage: String,
    downloaded: u64,
    total: u64,
    speed_bps: u64,
    error: String,
}

static PROGRESS: LazyLock<Mutex<DownloadProgress>> = LazyLock::new(Default::default);

pub(crate) fn tier_spec(id: &str) -> Option<&'static FastTierSpec> {
    TIERS.iter().find(|t| t.id == id)
}

pub(crate) fn models_root() -> PathBuf {
    if let Some(dir) = std::env::var_os("CHATCODER_DESKTOP_MODELS_DIR") {
        let p = PathBuf::from(dir);
        if p.is_absolute() { return p; }
    }
    if let Some(profile) = std::env::var_os("CHATCODER_DESKTOP_PROFILE") {
        let p = PathBuf::from(profile);
        if p.is_absolute() { return p.join("desktop-models"); }
    }
    std::env::temp_dir().join("chatcoder-desktop-models")
}

fn state_path() -> PathBuf { models_root().join("state.json") }

pub(crate) fn read_state() -> V {
    fs::read_to_string(state_path())
        .ok()
        .and_then(|s| serde_json::from_str::<V>(&s).ok())
        .filter(V::is_object)
        .unwrap_or_else(|| json!({}))
}

fn save_state(patch: &V) -> Result<()> {
    let root = models_root();
    fs::create_dir_all(&root).map_err(|e| fail(500, format!("创建操控模型目录失败：{e}")))?;
    let mut cur = read_state();
    if let (Some(dst), Some(src)) = (cur.as_object_mut(), patch.as_object()) {
        for (k, v) in src { dst.insert(k.clone(), v.clone()); }
    }
    let tmp = root.join("state.json.tmp");
    let raw = serde_json::to_string_pretty(&cur).map_err(|_| fail(500, "序列化操控模型配置失败"))?;
    fs::write(&tmp, raw).map_err(|e| fail(500, format!("保存操控模型配置失败：{e}")))?;
    let _ = fs::remove_file(state_path());
    fs::rename(&tmp, state_path()).map_err(|e| fail(500, format!("写入操控模型配置失败：{e}")))?;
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
    find_file(&models_root().join("runtime"), &|n| n.eq_ignore_ascii_case("llama-server.exe"))
}

fn tier_files(id: &str) -> Option<(PathBuf, PathBuf)> {
    let dir = models_root().join(id);
    let model = dir.join("model.gguf");
    let mmproj = dir.join("mmproj.gguf");
    let m_ok = fs::metadata(&model).is_ok_and(|m| m.len() >= MIN_MODEL_BYTES);
    let v_ok = fs::metadata(&mmproj).is_ok_and(|m| m.len() >= MIN_MMPROJ_BYTES);
    if m_ok && v_ok { Some((model, mmproj)) } else { None }
}

pub(crate) fn is_tier_installed(id: &str) -> bool {
    tier_spec(id).is_some() && runtime_exe().is_some() && tier_files(id).is_some()
}

pub(crate) fn active_enabled_tier() -> Option<String> {
    let st = read_state();
    let active = st["active"].as_str().unwrap_or("").trim();
    if !active.is_empty() && is_tier_installed(active) {
        Some(active.to_owned())
    } else {
        None
    }
}

pub(crate) fn status_json() -> V {
    let active = active_enabled_tier().unwrap_or_default();
    let prog = PROGRESS.lock().map(|g| g.clone()).unwrap_or_default();
    let (running, srv_tier, srv_port, cpu_fb, starting, srv_err) = srv::server_snapshot();
    let tiers: Vec<V> = TIERS.iter().map(|t| {
        let installed = is_tier_installed(t.id);
        json!({
            "id": t.id, "label": t.label, "badge": t.badge, "size_mb": t.size_mb,
            "hw_hint": t.hw_hint, "desc": t.desc, "recommended": t.recommended,
            "installed": installed, "active": active == t.id,
            "running": running && srv_tier == t.id,
        })
    }).collect();
    let pct = if prog.total > 0 { ((prog.downloaded * 100) / prog.total).min(100) } else { 0 };
    json!({
        "ok": true,
        "active": if active.is_empty() { V::Null } else { json!(active) },
        "models_dir": models_root().to_string_lossy(),
        "runtime_installed": runtime_exe().is_some(),
        "platform_supported": cfg!(windows),
        "server": {
            "running": running,
            "starting": starting,
            "tier": if srv_tier.is_empty() { V::Null } else { json!(srv_tier) },
            "port": if srv_port == 0 { V::Null } else { json!(srv_port) },
            "cpu_fallback": cpu_fb,
            "error": if srv_err.is_empty() { V::Null } else { json!(srv_err) },
        },
        "tiers": tiers,
        "download": {
            "active": prog.active, "paused": prog.paused, "tier": prog.tier, "stage": prog.stage,
            "downloaded_bytes": prog.downloaded, "total_bytes": prog.total,
            "percent": pct, "speed_bps": prog.speed_bps,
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

async fn download_part(
    urls: &[&str],
    dst: &Path,
    stage_label: &str,
    base_bytes: u64,
    grand_total: u64,
) -> Result<u64> {
    let mut b = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(3600));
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
        let label = if idx == 0 {
            stage_label.to_owned()
        } else {
            format!("{stage_label}（备用线路 {}）", idx + 1)
        };
        set_progress(|p| {
            p.stage = label.clone();
            p.downloaded = base_bytes + existing;
            p.total = grand_total;
            p.speed_bps = 0;
        });
        let mut req = client.get(*url).header("User-Agent", "ChatCoder/0.10.8");
        if existing > 0 {
            req = req.header("Range", format!("bytes={existing}-"));
        }
        let Ok(Ok(mut resp)) = tokio::time::timeout(Duration::from_secs(15), req.send()).await else {
            last_err = format!("连接超时：{url}");
            continue;
        };
        let status = resp.status();
        if status.as_u16() == 416 && existing > 1024 {
            return Ok(existing);
        }
        if !status.is_success() {
            last_err = format!("下载源返回 HTTP {}", status.as_u16());
            continue;
        }
        let resumed = status.as_u16() == 206 && existing > 0;
        let offset = if resumed { existing } else { 0 };
        let file_res = if resumed {
            fs::OpenOptions::new().append(true).open(dst)
        } else {
            fs::File::create(dst)
        };
        let Ok(mut file) = file_res else {
            return Err(fail(500, "无法创建临时下载文件"));
        };
        let t0 = Instant::now();
        let mut got = offset;
        let mut session_got = 0u64;
        let mut failed = false;
        loop {
            check_cancelled(dst)?;
            match tokio::time::timeout(Duration::from_secs(20), resp.chunk()).await {
                Ok(Ok(Some(chunk))) => {
                    if file.write_all(&chunk).is_err() {
                        failed = true;
                        last_err = "写入磁盘失败".into();
                        break;
                    }
                    let n = chunk.len() as u64;
                    got += n;
                    session_got += n;
                    let elapsed = t0.elapsed().as_secs_f64().max(0.1);
                    set_progress(|p| {
                        p.downloaded = base_bytes + got;
                        p.total = grand_total.max(base_bytes + got);
                        p.speed_bps = (session_got as f64 / elapsed) as u64;
                    });
                }
                Ok(Ok(None)) => break,
                Ok(Err(_)) => { failed = true; last_err = "下载流中断".into(); break; }
                Err(_) => { failed = true; last_err = "下载停滞超时，切换线路".into(); break; }
            }
        }
        check_cancelled(dst)?;
        let _ = file.flush();
        if !failed && got > 1024 {
            return Ok(got);
        }
        if !resumed && got == 0 {
            let _ = fs::remove_file(dst);
        }
    }
    Err(fail(502, format!("{stage_label}失败：{last_err}（可稍后继续断点下载，或在设置中配置代理后重试）")))
}

fn extract_zip(archive: &Path, dst: &Path) -> Result<()> {
    let _ = fs::remove_dir_all(dst);
    fs::create_dir_all(dst).map_err(|e| fail(500, format!("创建运行库解压目录失败：{e}")))?;
    let mut cmd = Command::new("tar.exe");
    cmd.arg("-xf").arg(archive).arg("-C").arg(dst);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.output().map_err(|e| fail(500, format!("调用系统 tar.exe 解压运行库失败：{e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(fail(500, format!("解压运行库失败：{}", err.trim().chars().take(160).collect::<String>())));
    }
    Ok(())
}

pub(crate) fn start_download(tier_id: &str) -> Result<V> {
    if !cfg!(windows) {
        return Err(fail(409, "当前平台暂不支持自动下载本地操控运行库"));
    }
    let spec = tier_spec(tier_id).ok_or_else(|| fail(422, "未知的操控快模型档位"))?;
    if is_tier_installed(spec.id) {
        save_state(&json!({"active": spec.id}))?;
        return Ok(status_json());
    }
    CANCEL_MODE.store(CANCEL_NONE, Ordering::Release);
    let need_rt = runtime_exe().is_none();
    let grand_total = (if need_rt { RUNTIME_SIZE_BYTES } else { 0 }) + spec.model_bytes + spec.mmproj_bytes;
    {
        let mut g = PROGRESS.lock().unwrap();
        if g.active {
            return Err(fail(409, format!("正在下载 {}，可先暂停或取消", g.tier)));
        }
        *g = DownloadProgress {
            active: true,
            paused: false,
            tier: spec.id.to_owned(),
            stage: "正在连接高速下载源…".into(),
            downloaded: 0,
            total: grand_total,
            speed_bps: 0,
            error: String::new(),
        };
    }
    let id = spec.id.to_owned();
    tokio::spawn(async move {
        let root = models_root();
        let _ = fs::create_dir_all(&root);
        let run = async {
            let mut done_bytes = 0u64;
            if need_rt {
                let rt_arc = root.join("llama-runtime.zip.part");
                let rt_stage = root.join("runtime.stage");
                done_bytes += download_part(
                    RUNTIME_URLS,
                    &rt_arc,
                    "正在下载轻量推理运行库 llama.cpp（约 30 MB）",
                    done_bytes,
                    grand_total,
                ).await?;
                set_progress(|p| p.stage = "正在解压推理运行库…".into());
                let (a, s) = (rt_arc.clone(), rt_stage.clone());
                tokio::task::spawn_blocking(move || extract_zip(&a, &s))
                    .await
                    .map_err(|_| fail(500, "解压中断"))??;
                let _ = fs::remove_file(&rt_arc);
                let rt_final = root.join("runtime");
                let _ = fs::remove_dir_all(&rt_final);
                fs::rename(&rt_stage, &rt_final).map_err(|e| fail(500, format!("安装运行库失败：{e}")))?;
                if runtime_exe().is_none() {
                    return Err(fail(500, "运行库解压后未找到 llama-server.exe"));
                }
            }

            let tier_dir = root.join(&id);
            fs::create_dir_all(&tier_dir).map_err(|e| fail(500, format!("创建模型目录失败：{e}")))?;
            let model_final = tier_dir.join("model.gguf");
            if fs::metadata(&model_final).is_ok_and(|m| m.len() >= MIN_MODEL_BYTES) {
                done_bytes += fs::metadata(&model_final).map_or(spec.model_bytes, |m| m.len());
            } else {
                let m_part = tier_dir.join("model.gguf.part");
                let m_got = download_part(
                    spec.model_urls,
                    &m_part,
                    &format!("正在下载 {} 主模型", spec.label),
                    done_bytes,
                    grand_total,
                ).await?;
                if m_got < MIN_MODEL_BYTES {
                    return Err(fail(502, "主模型下载不完整，请继续下载或重试"));
                }
                let _ = fs::remove_file(&model_final);
                fs::rename(&m_part, &model_final).map_err(|e| fail(500, format!("保存主模型失败：{e}")))?;
                done_bytes += m_got;
            }

            let mm_final = tier_dir.join("mmproj.gguf");
            if !fs::metadata(&mm_final).is_ok_and(|m| m.len() >= MIN_MMPROJ_BYTES) {
                let mm_part = tier_dir.join("mmproj.gguf.part");
                let mm_got = download_part(
                    spec.mmproj_urls,
                    &mm_part,
                    &format!("正在下载 {} 视觉投影组件", spec.label),
                    done_bytes,
                    grand_total,
                ).await?;
                if mm_got < MIN_MMPROJ_BYTES {
                    return Err(fail(502, "视觉组件下载不完整，请继续下载或重试"));
                }
                let _ = fs::remove_file(&mm_final);
                fs::rename(&mm_part, &mm_final).map_err(|e| fail(500, format!("保存视觉组件失败：{e}")))?;
            }

            if !is_tier_installed(&id) {
                return Err(fail(500, "操控快模型校验未通过"));
            }
            save_state(&json!({"active": id}))?;
            Ok::<(), Fault>(())
        }.await;

        set_progress(|p| {
            p.active = false;
            p.speed_bps = 0;
            match &run {
                Ok(()) => {
                    p.paused = false;
                    p.stage = "已完成并启用".into();
                    p.error.clear();
                    p.downloaded = p.total;
                }
                Err(e) => {
                    let msg = e.1["message"].as_str().unwrap_or("下载失败");
                    if msg == "PAUSED" {
                        p.paused = true;
                        p.stage = "已暂停（已保留断点）".into();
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

pub(crate) fn cancel_download(pause: bool) -> Result<V> {
    let was_active = PROGRESS.lock().map(|g| g.active).unwrap_or(false);
    CANCEL_MODE.store(if pause { CANCEL_PAUSE } else { CANCEL_ABORT }, Ordering::Release);
    if !was_active && !pause {
        let root = models_root();
        let mut stack = vec![root];
        while let Some(dir) = stack.pop() {
            let Ok(rd) = fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(".part")) {
                    let _ = fs::remove_file(p);
                }
            }
        }
        set_progress(|p| { *p = DownloadProgress::default(); });
    } else if was_active {
        set_progress(|p| {
            p.stage = if pause { "正在暂停…".into() } else { "正在取消…".into() };
        });
    }
    Ok(status_json())
}

pub(crate) async fn shutdown() {
    stop_server();
}

pub(crate) fn select_tier(body: &V) -> Result<V> {
    let active = body["active"].as_str().or_else(|| body["tier"].as_str()).unwrap_or("").trim();
    if active.is_empty() || active == "none" {
        stop_server();
        save_state(&json!({"active": ""}))?;
        return Ok(status_json());
    }
    if !is_tier_installed(active) {
        return Err(fail(409, "该档位尚未下载完成，请先下载后再启用"));
    }
    let (_, cur_tier, _, _, _, _) = srv::server_snapshot();
    if !cur_tier.is_empty() && cur_tier != active {
        stop_server();
    }
    save_state(&json!({"active": active}))?;
    Ok(status_json())
}

pub(crate) fn remove_tier(tier_id: &str) -> Result<V> {
    let spec = tier_spec(tier_id).ok_or_else(|| fail(422, "未知的操控快模型档位"))?;
    let (_, cur_tier, _, _, _, _) = srv::server_snapshot();
    if cur_tier == spec.id {
        stop_server();
    }
    let dir = models_root().join(spec.id);
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| fail(500, format!("删除操控快模型失败：{e}")))?;
    }
    if read_state()["active"].as_str() == Some(spec.id) {
        let next = TIERS.iter().find(|t| is_tier_installed(t.id)).map_or("", |t| t.id);
        let _ = save_state(&json!({"active": next}));
    }
    Ok(status_json())
}

pub(crate) async fn handle(i: &Input) -> Result {
    match (i.method.as_str(), i.route) {
        ("GET", "/api/desktop/models/status") => Ok(status_json()),
        ("POST", "/api/desktop/models/download") => {
            let tier = i.body["tier"].as_str().unwrap_or("").trim();
            start_download(tier)
        }
        ("POST", "/api/desktop/models/cancel") => {
            let pause = i.body["mode"].as_str() == Some("pause") || i.body["pause"] == true;
            cancel_download(pause)
        }
        ("POST", "/api/desktop/models/select") => select_tier(&i.body),
        ("POST", "/api/desktop/models/stop") => {
            stop_server();
            Ok(status_json())
        }
        ("DELETE", "/api/desktop/models/{tier}") => {
            let tier = i.ids.get("tier").map(String::as_str).unwrap_or("");
            remove_tier(tier)
        }
        _ => Err(fail(404, "未找到操控模型接口")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn curated_desktop_tiers_are_valid_with_one_recommended() {
        assert_eq!(TIERS.len(), 3);
        assert_eq!(TIERS.iter().filter(|t| t.recommended).count(), 1);
        assert!(tier_spec("qwen3-vl-2b").is_some());
        assert!(tier_spec("qwen3-vl-4b").is_some());
        assert!(tier_spec("qwen3-vl-8b").is_some());
        assert!(tier_spec("../bad").is_none());
        let st = status_json();
        assert_eq!(st["tiers"].as_array().unwrap().len(), 3);
        assert!(st["server"]["running"].is_boolean());
        assert!(st["download"]["percent"].is_u64());
    }
}
