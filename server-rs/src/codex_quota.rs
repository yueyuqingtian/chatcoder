//! plan-r0108-1：Codex 账号额度规范化与 JWT 身份回退解析（对齐老版 quota_view.py）。
use crate::{roles, store::*};

fn failed() -> Fault {
    fail(502, "协作账号服务未返回有效回执")
}

pub(super) fn extract_chatgpt_account_id(auth: &V) -> Option<String> {
    if let Some(id) = auth["tokens"]["account_id"].as_str().filter(|v| !v.is_empty()) {
        return Some(id.to_owned());
    }
    let jwt = auth["tokens"]["id_token"].as_str()?;
    let seg = jwt.split('.').nth(1)?;
    use base64::Engine as _;
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(seg)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(seg))
        .ok()?;
    let claims: V = serde_json::from_slice(&raw).ok()?;
    claims["https://api.openai.com/auth"]["chatgpt_account_id"]
        .as_str()
        .or_else(|| claims["chatgpt_account_id"].as_str())
        .or_else(|| claims["sub"].as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn format_window(mins: Option<i64>, fallback: &str) -> (String, String) {
    match mins {
        Some(300) => ("5h".into(), "5 小时窗口".into()),
        Some(10080) => ("weekly".into(), "7 天周限额".into()),
        Some(m) if m >= 1440 => {
            let d = (m as f64 / 1440.0).round() as i64;
            (format!("{d}d"), format!("{d} 天窗口"))
        }
        Some(m) if m >= 60 => {
            let h = (m as f64 / 60.0).round() as i64;
            (format!("{h}h"), format!("{h} 小时窗口"))
        }
        _ => (fallback.into(), fallback.into()),
    }
}

fn push_codex_window(
    windows: &mut Vec<V>,
    min: &mut f64,
    w: &V,
    id: String,
    group: &str,
    prefix: Option<&str>,
    fallback: &str,
) -> Result<()> {
    if w.is_null() {
        return Ok(());
    }
    let raw_used = w["usedPercent"]
        .as_f64()
        .filter(|v| v.is_finite() && (0.0..=100.0).contains(v))
        .ok_or_else(failed)?;
    let used = raw_used.round().clamp(0.0, 100.0);
    let left = (100.0 - used).clamp(0.0, 100.0);
    if left < *min {
        *min = left;
    }
    let (win_key, win_label) = format_window(w["windowDurationMins"].as_i64(), fallback);
    let label = match prefix {
        Some(p) if !p.is_empty() => format!("{p} · {win_label}"),
        _ => win_label,
    };
    let reset_epoch = w["resetsAt"].as_i64();
    let reset_at = reset_epoch
        .and_then(|ep| chrono::DateTime::from_timestamp(ep, 0))
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .unwrap_or_default();
    windows.push(json!({
        "id": id,
        "group": group,
        "label": label,
        "window": win_key,
        "remaining_pct": left,
        "used_pct": used,
        "reset_at": reset_at,
        "reset_epoch": reset_epoch,
    }));
    Ok(())
}

pub(super) fn normalize(rate: &V) -> Result {
    let r = &rate["rateLimits"];
    let mut windows = vec![];
    let mut min = 100.;
    for (key, fallback) in [("primary", "5h"), ("secondary", "weekly")] {
        push_codex_window(&mut windows, &mut min, &r[key], format!("codex:{key}"), "Codex", None, fallback)?;
    }
    let primary_limit_id = r["limitId"].as_str().unwrap_or("");
    if let Some(by_id) = rate["rateLimitsByLimitId"].as_object() {
        for (limit_id, entry) in by_id {
            if !entry.is_object() || (!primary_limit_id.is_empty() && limit_id == primary_limit_id) {
                continue;
            }
            let lname = entry["limitName"].as_str().unwrap_or(limit_id);
            for key in ["primary", "secondary"] {
                push_codex_window(&mut windows, &mut min, &entry[key], format!("codex:{limit_id}:{key}"), lname, Some(lname), key)?;
            }
        }
    }
    let ordinary_allowed = rate["ordinaryUsageAllowed"].as_bool();
    // 额度响应可能携带不相关的账号信息，只保存展示所需的标量。
    let credits = &r["credits"];
    let balance = match &credits["balance"] {
        V::String(s) if s.len() <= 48 && s.parse::<f64>().is_ok_and(f64::is_finite) => Some(V::String(s.clone())),
        V::Number(n) if n.as_f64().is_some_and(f64::is_finite) => Some(V::Number(n.clone())),
        _ => None,
    };
    let unlimited = credits["unlimited"].as_bool();
    let has = credits["hasCredits"].as_bool();
    if windows.is_empty() && balance.is_none() && unlimited.is_none() && has.is_none() {
        return Err(failed());
    }
    let status = if ordinary_allowed == Some(false) || (!windows.is_empty() && min <= 0.) {
        "exhausted"
    } else if !windows.is_empty() && min <= 15. {
        "low"
    } else {
        "ok"
    };
    Ok(json!({
        "status": status,
        "buckets": windows,
        "min_remaining_pct": if windows.is_empty() { None } else { Some(min) },
        "ordinary_allowed": ordinary_allowed,
        "credits": if credits.is_object() { json!({"hasCredits":has,"balance":balance,"unlimited":unlimited}) } else { V::Null },
        "quota_last_success_at": roles::stamp(),
        "quota_stale": false,
        "error": "",
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_requires_evidence_and_handles_extended_fields() {
        assert!(normalize(&json!({})).is_err());
        assert!(
            normalize(&json!({"rateLimits":{"credits":{},"primary":{"usedPercent":-1}}})).is_err()
        );
        assert!(normalize(&json!({"rateLimits":{"credits":{"other":"omit"}}})).is_err());
        let result = normalize(&json!({
            "ordinaryUsageAllowed": true,
            "rateLimits": {
                "limitId": "default",
                "primary": {"usedPercent": 92.2, "resetsAt": 1766678400, "windowDurationMins": 300},
                "secondary": {"usedPercent": 25, "windowDurationMins": 10080},
                "credits": {"hasCredits": true, "balance": 12.5, "unlimited": false}
            },
            "rateLimitsByLimitId": {
                "default": {"primary": {"usedPercent": 92.2}},
                "o3": {"limitName": "o3", "primary": {"usedPercent": 40, "windowDurationMins": 300}}
            }
        }))
        .unwrap();
        assert_eq!(result["status"], "low");
        assert_eq!(result["min_remaining_pct"], 8.);
        assert_eq!(result["credits"]["balance"], 12.5);
        let buckets = result["buckets"].as_array().unwrap();
        assert_eq!(buckets.len(), 3);
        assert_eq!(buckets[0]["label"], "5 小时窗口");
        assert_eq!(buckets[1]["label"], "7 天周限额");
        assert_eq!(buckets[2]["label"], "o3 · 5 小时窗口");

        let blocked = normalize(&json!({
            "ordinaryUsageAllowed": false,
            "rateLimits": {"primary": {"usedPercent": 10, "windowDurationMins": 300}}
        }))
        .unwrap();
        assert_eq!(blocked["status"], "exhausted");
    }

    #[test]
    fn extracts_account_id_from_jwt_fallback() {
        use base64::Engine as _;
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(br#"{"https://api.openai.com/auth":{"chatgpt_account_id":"acct-jwt-1"}}"#);
        let auth = json!({"tokens": {"id_token": format!("hdr.{payload}.sig")}});
        assert_eq!(extract_chatgpt_account_id(&auth).as_deref(), Some("acct-jwt-1"));
    }
}
