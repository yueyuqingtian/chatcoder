//! plan-retry-ui-23：统一 HTTP/传输错误分类与上游错误体脱敏摘要，对齐旧版 call_recovery.py。
use regex::Regex;
use reqwest::Response;
use serde_json::Value as V;
use std::sync::LazyLock;

const MAX_ERROR_BODY: usize = 2048;
const MAX_ERROR_CHARS: usize = 240;

const CLIENT_HINTS: &[&str] = &[
    "context_length",
    "context length",
    "context_window",
    "context window",
    "maximum context",
    "max context",
    "too long for context",
    "token limit",
    "maximum tokens",
    "max tokens",
    "too many tokens",
    "token count exceeds",
    "prompt is too long",
    "request too large",
    "上下文长度",
    "上下文窗口",
    "超出上下文",
    "上下文超出",
    "please ensure that function call",
    "called exactly once",
    "must be followed by tool",
    "role 'tool' must be a response",
    "unexpected tool_result",
    "unexpected tool_use_id",
    "tool_result blocks",
    "must start with a user",
    "assistant prefill",
    "assistant message prefill",
    "missing reasoning_content",
    "reasoning_content must be passed",
    "invalid request",
    "invalid_request_error",
    "unknown field",
    "unexpected keyword",
    "model_not_found",
    "unknown model",
    "invalid model",
    "no such model",
    "model does not exist",
    "not_found_error",
    "未找到模型",
    "模型不存在",
];

static HTML_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)<(?:script|style)[^>]*>.*?</(?:script|style)>|<[^>]+>").unwrap()
});
// plan-core4-1228：协作会把错误保存到额度快照，部分 CLI 会在提示语之后拼接响应体，不能回显未识别或被截断的原始字段。
static STRUCTURED_ERROR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\{\s*["']|\[\s*[\[{"']"#).unwrap()
});
static HEADER_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\b((?:(?:proxy-)?authorization|(?:set-)?cookie)\s*:\s*)[^\r\n]+"#).unwrap()
});
static KEY_VALUE_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r#"(?i)\b(bearer\s+|(?:api[_-]?key|(?:(?:access|refresh|id|auth|session|api)[_-]?)?token|"#,
        r#"(?:client[_-]?)?secret|password|sensitive|authorization|cookie)["']?\s*[:=]\s*(?:(?:bearer|basic)\s+)?)"#,
        r#"(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s,;<>]+)"#,
    )).unwrap()
});
static TOKEN_SECRET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:llm|sk|pk)-[A-Za-z0-9._\-]{6,}|\bide-session-[A-Za-z0-9._\-]{4,}").unwrap()
});

fn json_error_text(text: &str) -> Option<String> {
    let v: V = serde_json::from_str(text).ok()?;
    let msg = [
        v.pointer("/error/message"),
        v.pointer("/error/msg"),
        v.get("message"),
        v.get("msg"),
        v.get("detail"),
        v.get("error").filter(|e| e.is_string()),
    ]
    .into_iter()
    .flatten()
    .find_map(|item| item.as_str().map(str::trim).filter(|s| !s.is_empty()));
    let code = [v.pointer("/error/code"), v.get("code"), v.get("errorCode")]
        .into_iter()
        .flatten()
        .find_map(|item| match item {
            V::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
            V::Number(n) => Some(n.to_string()),
            _ => None,
        });
    match (msg, code) {
        (Some(m), Some(c)) if !m.contains(&c) && c.len() <= 48 => Some(format!("{m} ({c})")),
        (Some(m), _) => Some(m.to_owned()),
        (None, Some(c)) => Some(c),
        (None, None) => None,
    }
}

pub(crate) fn sanitize_error_text(raw: &[u8]) -> String {
    let lossy = String::from_utf8_lossy(raw);
    let trimmed = lossy.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let extracted = if let Some(start) = STRUCTURED_ERROR_RE.find(trimmed) {
        let (prefix, body) = trimmed.split_at(start.start());
        let mut message = json_error_text(body).unwrap_or_default();
        // 旧快照的 message 也可能再次包含序列化的诊断对象。
        if let Some(nested) = STRUCTURED_ERROR_RE.find(&message) {
            message.truncate(nested.start());
        }
        format!("{prefix}{message}")
    } else if trimmed.contains('<') && trimmed.contains('>') {
        HTML_RE.replace_all(trimmed, " ").into_owned()
    } else {
        trimmed.to_owned()
    };
    let redacted = HEADER_SECRET_RE.replace_all(&extracted, "1[已隐藏]");
    let redacted = KEY_VALUE_SECRET_RE.replace_all(&redacted, "1[已隐藏]");
    let redacted = TOKEN_SECRET_RE.replace_all(&redacted, "[已隐藏]");
    let clean: String = redacted
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut out: String = clean.chars().take(MAX_ERROR_CHARS).collect();
    if clean.chars().count() > MAX_ERROR_CHARS {
        out.push('…');
    }
    out
}

pub(crate) async fn read_error_snippet(resp: &mut Response) -> String {
    let mut buf = Vec::with_capacity(512);
    while buf.len() < MAX_ERROR_BODY {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                let take = (MAX_ERROR_BODY - buf.len()).min(chunk.len());
                buf.extend_from_slice(&chunk[..take]);
                if chunk.len() > take {
                    break;
                }
            }
            Ok(None) | Err(_) => break,
        }
    }
    sanitize_error_text(&buf)
}

pub(crate) fn format_http_error(source: &str, status: u16, snippet: &str) -> String {
    if snippet.is_empty() {
        format!("{source} 返回 HTTP {status}")
    } else {
        format!("{source} 返回 HTTP {status}：{snippet}")
    }
}

// plan-errmsg23：将 reqwest / IO 底层错误分类为脱敏、可定位的中文原因，避免统一压成「连接失败」或「未取得回执」。
pub(crate) fn format_net_error(source: &str, err: &reqwest::Error) -> String {
    if err.is_timeout() {
        format!("{source} 请求超时，请检查网络或代理设置")
    } else if err.is_connect() {
        format!("{source} 连接失败（无法建立连接，请检查网络、代理或站点地址）")
    } else if err.is_redirect() {
        format!("{source} 发生异常重定向，已拒绝跟随")
    } else if err.is_decode() {
        format!("{source} 响应解码失败（格式异常或编码不符）")
    } else if err.is_body() {
        format!("{source} 响应传输中断")
    } else if let Some(status) = err.status() {
        format!("{source} 返回 HTTP {}", status.as_u16())
    } else {
        format!("{source} 网络请求失败，请检查网络、证书或代理设置")
    }
}

pub(crate) fn format_io_error(source: &str, err: &std::io::Error) -> String {
    let reason = match err.kind() {
        std::io::ErrorKind::NotFound => "程序或文件不存在",
        std::io::ErrorKind::PermissionDenied => "权限不足",
        std::io::ErrorKind::TimedOut => "等待超时",
        std::io::ErrorKind::BrokenPipe => "管道已断开",
        std::io::ErrorKind::UnexpectedEof => "输出提前结束",
        std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted => "连接被中断",
        _ => "系统 I/O 错误",
    };
    match err.raw_os_error() {
        Some(code) => format!("{source}：{reason}（OS 错误码 {code}）"),
        None => format!("{source}：{reason}"),
    }
}

pub(crate) fn is_context_overflow(status: u16, message: &str) -> bool {
    if status == 413 {
        return true;
    }
    let low = message.to_ascii_lowercase();
    [
        "context_length",
        "context length",
        "context_window",
        "context window",
        "maximum context",
        "max context",
        "too long for context",
        "token limit",
        "maximum tokens",
        "max tokens",
        "too many tokens",
        "token count exceeds",
        "prompt is too long",
        "request too large",
        "上下文长度",
        "上下文窗口",
        "超出上下文",
        "上下文超出",
    ]
    .iter()
    .any(|hint| low.contains(hint))
}

fn is_local_non_retryable(status: u16, message: &str) -> bool {
    // plan-r0108-11：本机确定性守卫/参数/步骤校验错误绝不可能通过原地重试恢复，立即失败透出真实原因，不再白等 5 次退避。
    if status == 409 {
        return [
            "重复或不连续",
            "当前步骤已变化",
            "已停止重复请求",
            "已停止重试",
            "未发送",
            "已结束",
            "已取消",
            "授权已变化",
            "发送记录已存在",
            "超出本次授权",
            "不允许携带",
            "与原发送记录不匹配",
            "不匹配",
            "无法确认",
            "请核对后重新发送",
            "请先退出",
            "暂不支持",
        ]
        .iter()
        .any(|h| message.contains(h));
    }
    if status == 403 {
        return message.contains("仅限回环") || message.contains("需要独立桌面资料库");
    }
    if status == 422 {
        return message.contains("请检查 Ta+3 请求参数") || message.contains("需要有效的发送请求编号");
    }
    false
}

pub(crate) fn is_retryable(status: u16, message: &str, code: Option<&str>) -> bool {
    // plan-r0108-2 / plan-r0108-11：除显式取消、413 超窗（交由 agent_loop 先自动压缩）与本机确定性 409/403/422 守卫外，
    // 上游偶发 4xx/5xx/断流统一进入渐进重试机制，确保长任务不夭折且确定性报错秒级返回。
    let _ = (code, CLIENT_HINTS);
    !is_context_overflow(status, message) && !is_local_non_retryable(status, message)
}

pub(crate) fn is_incomplete_stream_error(status: u16, message: &str) -> bool {
    status == 502
        && (message.contains("连接中断")
            || message.contains("连接失败")
            || message.contains("未返回完整")
            || message.contains("未完整收到"))
}

pub(crate) fn status_kind(status: u16, message: &str) -> &'static str {
    match status {
        404 => "http_404",
        408 => "timeout",
        429 => "rate_limit",
        500..=599 => {
            if message.contains("超时") || message.to_ascii_lowercase().contains("timeout") {
                "timeout"
            } else if message.contains("连接") {
                "network"
            } else if message.contains("未返回完整") || message.contains("未完整收到") {
                "empty_response"
            } else {
                "server_error"
            }
        }
        _ => "transient",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_transient_404_and_permanent_client_errors() {
        assert!(is_retryable(404, "Ta+3 返回 HTTP 404", None));
        assert!(is_retryable(404, "Ta+3 返回 HTTP 404：404 Not Found", None));
        assert!(is_retryable(400, "Ta+3 返回 HTTP 400", None));
        assert!(is_retryable(403, "Ta+3 未授予本次请求权限", None));
        assert!(!is_retryable(409, "Ta+3 回合派发步骤重复或不连续，已停止重复请求", None));
        assert!(!is_retryable(409, "Ta+3 子代理派发步骤重复或不连续，已停止重复请求", None));
        assert!(!is_retryable(409, "Ta+3 计划执行步骤重复或不连续，已停止重复请求", None));
        assert!(!is_retryable(409, "Ta+3 当前步骤已变化，已停止重试", None));
        assert!(!is_retryable(403, "本地操控快模型地址仅限回环 127.0.0.1", None));
        assert!(is_retryable(409, "上游暂时繁忙冲突", None));
        assert!(!is_retryable(413, "请求超过上下文窗口", None));
        assert!(is_context_overflow(413, "请求超过上下文窗口"));
        assert!(is_context_overflow(400, "maximum context length exceeded"));
        assert!(is_retryable(429, "Ta+3 返回 HTTP 429", None));
        assert!(is_retryable(502, "Ta+3 连接中断", None));
        assert!(is_retryable(503, "Ta+3 返回 HTTP 503", None));
        assert!(is_retryable(524, "Ta+3 返回 HTTP 524", None));
        assert_eq!(status_kind(404, "Ta+3 返回 HTTP 404"), "http_404");
        assert_eq!(status_kind(429, "Ta+3 返回 HTTP 429"), "rate_limit");
        assert_eq!(status_kind(502, "Ta+3 连接中断"), "network");
        assert!(is_incomplete_stream_error(502, "Ta+3 连接中断"));
    }

    #[test]
    fn quota_private_errors_preserve_diagnostics_without_dumping_response_fields() {
        for raw in [
            r#"{"sensitive":"mock-private-opaque"}"#,
            r#"[{"refresh_token":"mock-private-opaque"}]"#,
            r#"{"access_token":"mock-private-truncated"#,
        ] {
            assert!(sanitize_error_text(raw.as_bytes()).is_empty());
        }
        for raw in [
            r#"HTTP 401：{"error":{"message":"请重试","code":"denied"},"sensitive":"mock-private-1"}"#,
            r#"HTTP 401 {"message":"请重试 {\"session_id\":\"mock-private-hidden\"}"}"#,
            r#"HTTP 401 {"id_token":"mock-private-truncated"#,
            r#"HTTP 401 Authorization: Bearer mock-private-2"#,
            r#"HTTP 401 Cookie: sid=mock-private-3; other=mock-private-4"#,
            r#"HTTP 401 accessToken='mock-private-5' refresh_token="mock-private-6""#,
            "HTTP 401 client_secret=mock-private-7",
        ] {
            let out = sanitize_error_text(raw.as_bytes());
            assert!(out.contains("401") && !out.contains("mock-private"));
            assert_eq!(sanitize_error_text(out.as_bytes()), out);
        }
        assert_eq!(sanitize_error_text(r#"额度错误：{"error":{"message":"限频","code":"retry_later"},"extra":"忽略"}"#.as_bytes()),
            "额度错误：限频 (retry_later)");
        assert_eq!(sanitize_error_text("模型窗口上限 [1000]，请减小请求".as_bytes()),"模型窗口上限 [1000]，请减小请求");
    }

    #[test]
    fn sanitizes_html_json_and_secrets_in_error_snippets() {
        let html = b"<html><style>x</style><body><h1>404 Not Found</h1><p>Bearer llm-secret123456</p></body></html>";
        let out = sanitize_error_text(html);
        assert!(out.contains("404 Not Found"));
        assert!(!out.contains("<h1>"));
        assert!(!out.contains("llm-secret123456"));
        assert!(out.contains("[已隐藏]"));
        let json = br#"{"error":{"message":"No route with sk-abcdef123456 and ide-session-999999","code":"route_miss"}}"#;
        let parsed = sanitize_error_text(json);
        assert!(parsed.contains("No route"));
        assert!(parsed.contains("route_miss"));
        assert!(!parsed.contains("sk-abcdef123456"));
        assert!(!parsed.contains("ide-session-999999"));
        assert_eq!(format_http_error("Ta+3", 404, ""), "Ta+3 返回 HTTP 404");
        assert_eq!(format_http_error("Ta+3", 404, "Not Found"), "Ta+3 返回 HTTP 404：Not Found");
    }
}
