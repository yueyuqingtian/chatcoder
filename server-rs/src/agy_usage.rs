//! plan-r0108-1：调用本机官方 `agy usage --json` 只读命令获取 Antigravity 实时额度，
//! 不修改系统凭据库，也不触发交互式登录；作为无 OAuth 客户端或本地 agy 登录态的真实额度来源。
use super::{apply_agy_host_env, apply_proxy_env, locate_executable};
use crate::{roles::stamp, store::*};
use std::{process::Stdio, time::Duration};
use tokio::{process::Command, time::timeout};

#[derive(Debug, Clone)]
pub(crate) struct CliQuota {
    pub email: String,
    pub plan_type: String,
    pub quota: V,
}

fn parse_iso_epoch(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp())
}

pub(crate) fn normalize_usage(payload: &V, expected_email: Option<&str>) -> Result<CliQuota> {
    let info = payload
        .get("command")
        .and_then(|c| c.get("data"))
        .or_else(|| payload.get("data"))
        .filter(|v| v.is_object())
        .ok_or_else(|| fail(502, "Antigravity CLI 未返回可识别的额度数据"))?;
    let reported = info
        .get("email")
        .and_then(V::as_str)
        .or_else(|| info.get("account").and_then(|a| a.get("email")).and_then(V::as_str))
        .unwrap_or("")
        .trim()
        .to_owned();
    if let Some(expected) = expected_email.map(str::trim).filter(|s| !s.is_empty())
        && !reported.eq_ignore_ascii_case(expected)
    {
        return Err(fail(
            409,
            "无法核对本机 agy 当前登录账号，请在终端确认后重试",
        ));
    }
    let email = if !reported.is_empty() {
        reported
    } else {
        expected_email.unwrap_or("").trim().to_owned()
    };
    let plan_type = info
        .get("tier")
        .and_then(V::as_str)
        .or_else(|| info.get("plan").and_then(V::as_str))
        .or_else(|| info.get("account").and_then(|a| a.get("tier")).and_then(V::as_str))
        .or_else(|| info.get("account").and_then(|a| a.get("plan")).and_then(V::as_str))
        .unwrap_or("")
        .trim()
        .chars()
        .take(60)
        .collect::<String>();

    let mut buckets = Vec::new();
    let mut min_pct: Option<f64> = None;
    if let Some(groups) = info.get("groups").and_then(V::as_array) {
        for group in groups {
            let gname = group
                .get("name")
                .or_else(|| group.get("displayName"))
                .and_then(V::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Antigravity");
            for b in group.get("buckets").and_then(V::as_array).into_iter().flatten() {
                let frac = b
                    .get("remaining_fraction")
                    .or_else(|| b.get("remainingFraction"))
                    .and_then(|v| {
                        v.as_f64()
                            .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
                    })
                    .filter(|v| v.is_finite() && (0.0..=1.0).contains(v));
                let Some(frac) = frac else {
                    continue;
                };
                let rem = (frac * 100.0).round().clamp(0.0, 100.0);
                let used = (100.0 - rem).clamp(0.0, 100.0);
                min_pct = Some(min_pct.map_or(rem, |cur| cur.min(rem)));
                let win = b.get("window").and_then(V::as_str).unwrap_or("").trim();
                let win_cn = match win {
                    "5h" => "5 小时窗口",
                    "weekly" => "7 天周限额",
                    other => other,
                };
                let label = if win_cn.is_empty() {
                    gname.to_owned()
                } else {
                    format!("{gname} · {win_cn}")
                };
                let id = b
                    .get("id")
                    .or_else(|| b.get("bucketId"))
                    .and_then(V::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("{gname}:{win}"));
                let reset_at = b
                    .get("reset_time")
                    .or_else(|| b.get("resetTime"))
                    .and_then(V::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                let reset_epoch = parse_iso_epoch(&reset_at);
                buckets.push(json!({
                    "id": id,
                    "group": gname,
                    "label": label,
                    "window": win,
                    "remaining_pct": rem,
                    "used_pct": used,
                    "reset_at": reset_at,
                    "reset_epoch": reset_epoch,
                }));
            }
        }
    }
    if buckets.is_empty() {
        return Err(fail(502, "Antigravity CLI 未返回有效额度窗口"));
    }
    let ordinary_allowed = min_pct.is_none_or(|m| m > 0.0);
    let status = if !ordinary_allowed {
        "exhausted"
    } else if min_pct.is_some_and(|m| m <= 15.0) {
        "low"
    } else {
        "ok"
    };
    let now = stamp();
    let quota = json!({
        "status": status,
        "min_remaining_pct": min_pct,
        "ordinary_allowed": ordinary_allowed,
        "email": email,
        "plan_type": plan_type,
        "buckets": buckets,
        "credits": info["credits"],
        "error": "",
        "quota_last_success_at": now,
        "quota_source": "official_cli",
    });
    Ok(CliQuota {
        email,
        plan_type,
        quota,
    })
}

pub(crate) async fn fetch(expected_email: Option<&str>) -> Result<CliQuota> {
    let exe = locate_executable()?;
    let mut cmd = Command::new(&exe);
    cmd.args(["usage", "--json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    apply_agy_host_env(&mut cmd);
    apply_proxy_env(&mut cmd);
    for env_key in [
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "GOOGLE_GENERATIVE_AI_API_KEY",
        "AGY_ADC_AUTH",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GOOGLE_GENAI_USE_VERTEXAI",
        "GOOGLE_GENAI_USE_ENTERPRISE",
    ] {
        cmd.env_remove(env_key);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let output = timeout(Duration::from_secs(18), cmd.output())
        .await
        .map_err(|_| fail(504, "读取 Antigravity 额度超时"))?
        .map_err(|err| fail(502, crate::wire::format_io_error("无法启动 Antigravity CLI", &err)))?;
    if !output.status.success() {
        let raw_err = if !output.stderr.is_empty() {
            &output.stderr
        } else {
            &output.stdout
        };
        let detail = crate::wire::sanitize_error_text(raw_err);
        let msg = if detail.is_empty() {
            "Antigravity CLI 额度查询失败，请确认已运行 agy login".to_owned()
        } else {
            format!("Antigravity 额度查询失败：{detail}")
        };
        return Err(fail(502, msg));
    }
    let payload: V = serde_json::from_slice(&output.stdout)
        .map_err(|_| fail(502, "Antigravity CLI 返回了无法解析的额度响应"))?;
    normalize_usage(&payload, expected_email)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_agy_usage_json_and_checks_email_match() {
        let payload = json!({
            "command": {
                "data": {
                    "email": "user@example.com",
                    "tier": "pro",
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {"id": "g-5h", "window": "5h", "remaining_fraction": 0.85, "reset_time": "2026-12-25T18:00:00Z"},
                                {"id": "g-wk", "window": "weekly", "remaining_fraction": 0.12, "reset_time": "2026-12-30T00:00:00Z"}
                            ]
                        }
                    ]
                }
            }
        });
        let parsed = normalize_usage(&payload, Some("USER@example.com")).unwrap();
        assert_eq!(parsed.email, "user@example.com");
        assert_eq!(parsed.plan_type, "pro");
        assert_eq!(parsed.quota["status"], "low");
        assert_eq!(parsed.quota["min_remaining_pct"], 12.0);
        assert_eq!(parsed.quota["ordinary_allowed"], true);
        let buckets = parsed.quota["buckets"].as_array().unwrap();
        assert_eq!(buckets.len(), 2);
        assert_eq!(buckets[0]["label"], "Gemini Models · 5 小时窗口");
        assert_eq!(buckets[1]["label"], "Gemini Models · 7 天周限额");
        assert!(buckets[0]["reset_epoch"].as_i64().is_some());

        let mismatch = normalize_usage(&payload, Some("other@example.com"));
        assert_eq!(mismatch.unwrap_err().0.as_u16(), 409);
    }
}
