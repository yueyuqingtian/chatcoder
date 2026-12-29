//! plan-subagent-fix-1229：子代理工具循环的异常重试、上下文压缩与调用标识兜底。
//! 复用全局设置 `agent_retry_intervals`（经 `crate::global::retry_intervals()`），
//! 与主循环 / `wire.rs` 的 `retry.waiting` / `retry.sending` 事件口径保持一致。
use crate::{store::*, wire::Feed};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::sync::watch;

pub(super) const PROACTIVE_COMPACT_BYTES: usize = 900 * 1024;
pub(super) const PROACTIVE_TARGET_BYTES: usize = 600 * 1024;
pub(super) const MAX_OUTBOUND_BYTES: usize = 2 * 1024 * 1024;
pub(super) const MAX_OVERFLOW_RETRIES: usize = 2;

/// 压缩历史 `tool` 消息正文，绝不删除或劈开 `assistant(tool_calls)` 与 `tool` 配对。
/// `aggressive=false` 仅压缩较早的大体积工具输出；`aggressive=true` 用于超窗/超 2MB 自救。
pub(super) fn compact_tool_history(msgs: &mut [V], target_bytes: usize, aggressive: bool) -> bool {
    let mut cur_len = serde_json::to_string(msgs).map(|s| s.len()).unwrap_or(0);
    if cur_len <= target_bytes {
        return false;
    }
    let orig_len = cur_len;
    let total = msgs.len();
    let keep_tail = if aggressive { 0 } else { 2 };
    let end = total.saturating_sub(keep_tail);
    let (threshold, preview_chars) = if aggressive { (300, 160) } else { (1200, 400) };

    let mut changed = false;
    for m in msgs.iter_mut().take(end).skip(2) {
        if cur_len <= target_bytes {
            break;
        }
        if m["role"] == "tool"
            && let Some(s) = m["content"].as_str()
            && s.len() > threshold
        {
            let short: String = s.chars().take(preview_chars).collect();
            let old_len = s.len();
            let compact = format!("{short}\n...[历史工具输出已压缩，原长 {old_len} 字节]");
            if compact.len() < old_len {
                cur_len = cur_len.saturating_sub(old_len - compact.len());
                m["content"] = json!(compact);
                changed = true;
            }
        }
    }
    // 仍超出预算时再收敛尾部超大工具输出与非最新大段助手文本，保持消息结构与配对完整。
    if aggressive && cur_len > target_bytes {
        for m in msgs.iter_mut().skip(2) {
            if cur_len <= target_bytes {
                break;
            }
            if m["role"] == "tool"
                && let Some(s) = m["content"].as_str()
                && s.len() > 240
            {
                let short: String = s.chars().take(120).collect();
                let old_len = s.len();
                let compact = format!("{short}\n...[超窗已压缩，原长 {old_len} 字节]");
                if compact.len() < old_len {
                    cur_len = cur_len.saturating_sub(old_len - compact.len());
                    m["content"] = json!(compact);
                    changed = true;
                }
            }
        }
    }
    changed && cur_len < orig_len
}

/// 按全局重试间隔表等待下一次重试；返回 `None` 表示已用完重试次数，
/// `Some(false)` 表示等待期间收到取消或宿主停机信号，`Some(true)` 表示可立即重发。
pub(super) async fn wait_step_retry(
    feed: &Feed,
    attempt: usize,
    intervals: &[f64],
    http_status: u16,
    error_kind: &str,
    reason: &str,
    rx: &mut watch::Receiver<bool>,
    stopped: &(impl Fn() -> bool + Sync),
) -> Option<bool> {
    if attempt >= intervals.len() {
        return None;
    }
    let wait_secs = intervals[attempt].clamp(0.0, 3600.0);
    feed.emit(
        "retry.waiting",
        json!({
            "session_id": feed.session,
            "agent_id": feed.agent,
            "attempt": attempt + 1,
            "max_retries": intervals.len(),
            "wait_secs": wait_secs,
            "http_status": http_status,
            "error_kind": error_kind,
            "reason": reason,
        }),
    );
    let deadline = Instant::now() + Duration::from_secs_f64(wait_secs);
    while Instant::now() < deadline {
        if stopped() || *rx.borrow() {
            return Some(false);
        }
        let nap = deadline
            .saturating_duration_since(Instant::now())
            .min(Duration::from_millis(200));
        tokio::select! {
            biased;
            _ = rx.changed() => return Some(false),
            _ = tokio::time::sleep(nap) => {}
        }
    }
    if stopped() || *rx.borrow() {
        return Some(false);
    }
    feed.emit(
        "retry.sending",
        json!({"session_id": feed.session, "agent_id": feed.agent}),
    );
    Some(true)
}

/// 保留唯一合法的供应商调用 ID；遇到空 ID、含控制字符、超长或跨步重复 ID（如某些网关复用 call_0）时，
/// 安全改写为本步唯一本地 ID，避免整条子代理被 502 直接打死。
pub(super) fn resolve_call_id(
    raw: &str,
    aid: i64,
    step: usize,
    idx: usize,
    seen: &mut HashSet<String>,
) -> (String, bool) {
    let valid_raw = !raw.is_empty() && raw.len() <= 256 && !raw.chars().any(char::is_control);
    if valid_raw && seen.insert(raw.to_owned()) {
        return (raw.to_owned(), true);
    }
    let mut seq = 0usize;
    loop {
        let candidate = if seq == 0 {
            format!("child_{aid}_{step}_{idx}")
        } else {
            format!("child_{aid}_{step}_{idx}_{seq}")
        };
        if seen.insert(candidate.clone()) {
            return (candidate, false);
        }
        seq += 1;
    }
}

/// 将 `spawn_blocking` 的 panic 载荷转成简短诊断摘要（仅用于日志，不向前端透出敏感路径或原文）。
pub(super) fn panic_summary(err: tokio::task::JoinError) -> String {
    if let Ok(payload) = err.try_into_panic() {
        if let Some(s) = payload.downcast_ref::<&str>() {
            return s.chars().take(160).collect();
        }
        if let Some(s) = payload.downcast_ref::<String>() {
            return s.chars().take(160).collect();
        }
        return "非字符串 panic".into();
    }
    "后台读取任务被取消".into()
}

/// 统一执行一次工具循环级的可恢复重试等待；同时对齐 Ta+3 子代理步骤游标并回滚未提交增量。
pub(super) async fn prepare_retry(
    reply: &mut crate::wire::Reply,
    feed: &Feed,
    step: usize,
    step_retry: &mut usize,
    intervals: &[f64],
    msg: &str,
    before: usize,
    thoughts: usize,
    rx: &mut watch::Receiver<bool>,
    stopped: &(impl Fn() -> bool + Sync),
) -> Result<bool> {
    match wait_step_retry(feed, *step_retry, intervals, 502, "empty_response", msg, rx, stopped).await {
        Some(true) => {
            *step_retry += 1;
            if let Some((child, db, _)) = reply.ta3.as_mut() {
                child.resume_child(db, step).await?;
            }
            reply.text.truncate(before);
            reply.thinking.truncate(thoughts);
            reply.next_step();
            Ok(true)
        }
        Some(false) => Ok(false),
        None => {
            let suffix = if *step_retry > 0 {
                format!("（已自动重试 {} 次仍失败）", *step_retry)
            } else {
                String::new()
            };
            Err(fail(502, format!("{msg}{suffix}")))
        }
    }
}

pub(super) fn ordinary(v: &str) -> bool {
    let l = v.to_ascii_lowercase();
    let d = l.split('.').next().unwrap_or("").trim_end();
    // plan-subagent-fix-1229：仅拦截 Windows 真实保留设备名（COM1-9/LPT1-9），避免误杀 Java 包目录 `com` 等常见目录名。
    !v.is_empty() && v.encode_utf16().count() <= 255 && v != ".." && !v.ends_with(['.', ' ']) && !v.chars().any(char::is_control)
        && !v.contains([':', '/', '\\', '"', '<', '>', '|', '?', '*'])
        && !matches!(d, "nul" | "con" | "prn" | "aux" | "clock$" | "conin$" | "conout$")
        && !d.strip_prefix("com").or_else(|| d.strip_prefix("lpt")).is_some_and(|s| {
            matches!(s, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
        })
}

pub(super) fn strip_root_ci(path: &Path, root: &Path) -> Option<PathBuf> {
    if let Ok(rel) = path.strip_prefix(root) {
        return Some(rel.to_path_buf());
    }
    if !cfg!(windows) {
        return None;
    }
    let mut p_comps = path.components();
    let mut r_comps = root.components();
    loop {
        match (r_comps.next(), p_comps.next()) {
            (None, rest) => {
                let mut rel = PathBuf::new();
                if let Some(c) = rest { rel.push(c); }
                for c in p_comps { rel.push(c); }
                return Some(rel);
            }
            (Some(rc), Some(pc)) => {
                if !rc.as_os_str().to_string_lossy().eq_ignore_ascii_case(&pc.as_os_str().to_string_lossy()) {
                    return None;
                }
            }
            (Some(_), None) => return None,
        }
    }
}

pub(super) fn is_secret_filename(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    if n == ".env" || (n.starts_with(".env.") && !matches!(n.as_str(), ".env.example" | ".env.sample" | ".env.template")) {
        return true;
    }
    [".pem", ".key", ".pfx", ".p12", ".kdbx"].iter().any(|s| n.ends_with(s))
        || matches!(n.as_str(), "id_rsa" | "id_ed25519" | "id_ecdsa" | "id_dsa")
}

fn valid_rel_str(s: &str, allow_empty: bool) -> bool {
    let clean = s.trim();
    if clean.len() > 512 { return false; }
    if clean.is_empty() || clean == "." || clean == "./" { return allow_empty; }
    clean.split(['\\', '/']).filter(|p| !p.is_empty() && *p != ".").all(ordinary)
}

pub(super) fn valid_args(n: &str, a: &V) -> bool {
    let Some(obj) = a.as_object() else { return false };
    let path_str = obj.get("path").or_else(|| obj.get("file_path")).and_then(V::as_str);
    match n {
        "fs_list" => path_str.is_none_or(|s| valid_rel_str(s, true)),
        "fs_read" => {
            if obj.get("limit").is_some_and(|v| !v.as_u64().is_some_and(|i| (1..=2000).contains(&i)))
                || obj.get("offset").is_some_and(|v| !v.as_u64().is_some_and(|i| (1..=1_000_000).contains(&i)))
            { return false; }
            path_str.is_some_and(|s| valid_rel_str(s, false))
        }
        "grep" => {
            obj.get("pattern").and_then(V::as_str).is_some_and(|s| !s.is_empty() && s.len() <= 512)
                && path_str.is_none_or(|s| valid_rel_str(s, true))
        }
        "glob_files" => {
            obj.get("pattern").and_then(V::as_str).is_some_and(|s| !s.is_empty() && s.len() <= 256)
                && path_str.is_none_or(|s| valid_rel_str(s, true))
        }
        "codebase_search" => {
            obj.get("query").and_then(V::as_str).is_some_and(|s| !s.is_empty() && s.len() <= 512)
                && path_str.is_none_or(|s| valid_rel_str(s, true))
        }
        "symbol_search" => {
            obj.get("query").and_then(V::as_str).is_some_and(|s| !s.is_empty() && s.len() <= 512)
                && obj.get("limit").is_none_or(|v| v.as_u64().is_some_and(|i| (1..=50).contains(&i)))
        }
        "outline" => path_str.is_some_and(|s| valid_rel_str(s, false)),
        "report_to_leader" => obj.get("summary").and_then(V::as_str).is_some_and(|s| !s.trim().is_empty() && s.len() <= 8192),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ws::Hub;

    #[test]
    fn compact_tool_history_preserves_pairs_and_handles_utf8() {
        let big = "中文促销明细检查".repeat(200);
        let mut msgs = vec![
            json!({"role": "system", "content": "sys"}),
            json!({"role": "user", "content": "task"}),
            json!({"role": "assistant", "content": "", "tool_calls": [{"id": "c1"}]}),
            json!({"role": "tool", "tool_call_id": "c1", "content": big}),
            json!({"role": "assistant", "content": "", "tool_calls": [{"id": "c2"}]}),
            json!({"role": "tool", "tool_call_id": "c2", "content": "最新保留"}),
        ];
        assert!(compact_tool_history(&mut msgs, 800, false));
        assert_eq!(msgs[2]["tool_calls"][0]["id"], "c1");
        assert_eq!(msgs[3]["tool_call_id"], "c1");
        assert!(msgs[3]["content"].as_str().unwrap().contains("历史工具输出已压缩"));
        assert_eq!(msgs[5]["content"], "最新保留");

        // 极端情况下启用 aggressive 压缩尾部超大工具结果，仍不破坏配对。
        msgs[5]["content"] = json!("中文".repeat(500));
        assert!(compact_tool_history(&mut msgs, 500, true));
        assert_eq!(msgs[4]["tool_calls"][0]["id"], "c2");
        assert_eq!(msgs[5]["tool_call_id"], "c2");
        assert!(msgs[5]["content"].as_str().unwrap().contains("超窗已压缩"));
    }

    #[test]
    fn resolve_call_id_rewrites_empty_and_duplicate_provider_ids() {
        let mut seen = HashSet::new();
        let (id1, p1) = resolve_call_id("call_0", 7, 0, 0, &mut seen);
        let (id2, p2) = resolve_call_id("call_0", 7, 1, 0, &mut seen);
        let (id3, p3) = resolve_call_id("", 7, 1, 1, &mut seen);
        let (id4, p4) = resolve_call_id("bad\nid", 7, 1, 2, &mut seen);
        assert_eq!((id1.as_str(), p1), ("call_0", true));
        assert_eq!((id2.as_str(), p2), ("child_7_1_0", false));
        assert_eq!((id3.as_str(), p3), ("child_7_1_1", false));
        assert_eq!((id4.as_str(), p4), ("child_7_1_2", false));
    }

    #[test]
    fn ordinary_allows_java_com_package_and_blocks_real_windows_devices() {
        for ok_name in ["com", "comp", "common", "combo", "lpt", "lptx", "com0", "中文目录"] {
            assert!(ordinary(ok_name), "不应误拦 {ok_name}");
        }
        for bad_name in ["", "..", "con", "CON", "nul", "prn", "aux", "com1", "COM9.txt", "lpt1", "lpt²", "a.", "a "] {
            assert!(!ordinary(bad_name), "应拦截 {bad_name}");
        }
        assert!(strip_root_ci(Path::new(r"d:\项目\诊所\a.java"), Path::new(r"D:\项目\诊所")).is_some());
        assert!(strip_root_ci(Path::new(r"D:\其他\a.java"), Path::new(r"D:\项目\诊所")).is_none());
    }

    #[tokio::test]
    async fn wait_step_retry_honors_empty_intervals_and_cancel() {
        let feed = Feed {
            room: None,
            hub: Hub::default(),
            session: 1,
            agent: 2,
            started: Instant::now(),
        };
        let (_tx, mut rx) = watch::channel(false);
        assert_eq!(
            wait_step_retry(&feed, 0, &[], 502, "empty_response", "test", &mut rx, &|| false).await,
            None
        );
        assert_eq!(
            wait_step_retry(&feed, 1, &[0.0], 502, "empty_response", "test", &mut rx, &|| false).await,
            None
        );
        assert_eq!(
            wait_step_retry(&feed, 0, &[0.0], 502, "empty_response", "test", &mut rx, &|| false).await,
            Some(true)
        );
        let (tx_stop, mut rx_stop) = watch::channel(false);
        let _ = tx_stop.send(true);
        assert_eq!(
            wait_step_retry(&feed, 0, &[10.0], 502, "empty_response", "test", &mut rx_stop, &|| false).await,
            Some(false)
        );
    }
}
