//! plan-20261216-87：只读取公开卡片和额度快照；界面加载不触发探测、刷新或隐式写入。
use crate::{
    input::{Input, invalid, validation},
    roles,
    store::*,
};
use regex::Regex;
use std::sync::LazyLock;

const LIST: &str = r#"SELECT id,provider,account_uid,label,email,plan_type,
    (profile_dir='agy-cli-v1' AND provider='antigravity') AS "local_cli#bool",
    ((profile_dir='desktop-v1' AND provider='codex') OR (profile_dir='desktop-ag-v1' AND provider='antigravity')) AS "desktop_managed#bool",is_active AS "is_active#bool",quota AS "quota#json",quota_updated_at,created_at,updated_at
    FROM collaboration_accounts"#;
const BUCKET: &[&str] = &[
    "id",
    "group",
    "label",
    "window",
    "remaining_pct",
    "used_pct",
    "reset_at",
    "reset_epoch",
];
const CREDITS: &[&str] = &[
    "hasCredits",
    "has_credits",
    "unlimited",
    "balance",
    "currency",
    "amount",
];
static EMAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[^\s@]+@[^\s@]+$").unwrap());
fn allowed(raw: &V, names: &[&str]) -> V {
    let mut out = json!({});
    for name in names {
        if let Some(v) = raw.get(*name)
            && !v.is_object()
            && !v.is_array()
        {
            out[*name] = v.clone();
        }
    }
    out
}
fn text(value: &V) -> &str {
    value.as_str().unwrap_or_default()
}
// plan-core4-1228：错误可能来自旧快照，也会经由单号与分组请求写入。先清理再截短，避免把私有字段切成无法识别的片段。
pub(crate) fn quota_error(value: &str) -> String {
    let clean = crate::wire::sanitize_error_text(value.as_bytes());
    if clean.is_empty() {
        "额度读取失败，请手动刷新".to_owned()
    } else {
        clean.chars().take(180).collect()
    }
}
fn projected(mut row: V, at: i64, stamp: bool) -> V {
    let mut q = row
        .as_object_mut()
        .and_then(|m| m.remove("quota"))
        .unwrap_or(V::Null);
    let provider = text(&row["provider"]);
    let uid = text(&row["account_uid"]);
    if !q.is_object() || (provider == "antigravity" && text(&q["account_uid"]) != uid) {
        q = V::Null;
    }
    let has_quota = q.as_object().is_some_and(|v| !v.is_empty());
    let mut email = text(&row["email"]);
    if email.is_empty() {
        email = text(&q["email"]);
    }
    let mut label = text(&row["label"]).to_owned();
    if label.is_empty() {
        label = if email.is_empty() {
            format!("{provider} #{}", row["id"])
        } else {
            email.to_owned()
        };
    }
    if provider == "antigravity" {
        email = if uid.starts_with("antigravity:local:") {
            text(&row["email"])
        } else {
            uid.strip_prefix("antigravity:").unwrap_or(uid)
        };
        if !email.is_empty() && EMAIL.is_match(&label) {
            label = email.to_owned();
        }
    }
    row["email"] = json!(email);
    row["label"] = V::String(label);
    if row["desktop_managed"] == true && row["provider"] == "codex" {
        // plan-20261217-kernel：API Key 的去重指纹仅在服务内使用。
        row["account_uid"] = json!(format!("codex:desktop:{}", row["id"]));
        row["quota_supported"] = json!(row["email"].as_str().is_some_and(|s| !s.is_empty()));
    }
    if !text(&q["plan_type"]).is_empty() {
        row["plan_type"] = q["plan_type"].take();
    }
    row["status"] = if !text(&q["status"]).is_empty() {
        q["status"].take()
    } else if has_quota {
        json!("ok")
    } else {
        json!("unknown")
    };
    for key in [
        "min_remaining_pct",
        "ordinary_allowed",
        "quota_last_success_at",
    ] {
        row[key] = q
            .get(key)
            .filter(|v| !v.is_object() && !v.is_array())
            .cloned()
            .unwrap_or(V::Null);
    }
    row["buckets"] = V::Array(
        q["buckets"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|b| b.is_object())
            .map(|b| allowed(b, BUCKET))
            .collect(),
    );
    row["credits"] = if q["credits"].is_object() {
        allowed(&q["credits"], CREDITS)
    } else {
        V::Null
    };
    row["error"] = if text(&q["error"]).is_empty() {
        json!("")
    } else {
        json!(quota_error(text(&q["error"])))
    };
    if stamp && !has_quota {
        row["quota_updated_at"] = V::Null;
    }
    let age = row["quota_updated_at"]
        .as_i64()
        .map(|ms| at.saturating_sub(ms));
    // plan-core4-1228：CLI 额度跟随本机身份，切换操作只适用于桌面托管的账号。
    row["switchable"]=json!(row["desktop_managed"]==true);
    row["refreshable"]=json!(row["local_cli"]==true||row["desktop_managed"]==true&&row["quota_supported"]!=false);
    let stale=q["quota_stale"]==true || stamp && !age.is_some_and(|n|(0..300_000).contains(&n));
    row["freshness"]=json!(if stale{"stale"}else if age.is_some_and(|n|n>=60_000){"aging"}else{"fresh"});
    row["quota_stale"]=json!(stale);
    row
}

pub(crate) fn list_snapshot(c: &Connection, provider: Option<&str>) -> Result {
    let order = " ORDER BY provider,is_active DESC,id LIMIT 4097";
    let items = match provider {
        Some(v @ ("codex" | "antigravity")) => {
            rows(c, &format!("{LIST} WHERE provider=?{order}"), [v])?
        }
        Some(v) => {
            return Err(validation(
                "query",
                "provider",
                json!(v),
                "literal_error",
                "Input should be 'codex' or 'antigravity'".into(),
                Some(json!({"expected":"'codex' or 'antigravity'"})),
            ));
        }
        None => rows(c, &format!("{LIST}{order}"), [])?,
    };
    if items.len() > 4096 {
        return Err(fail(413, "账号过多，请按供应商筛选"));
    }
    let now = roles::stamp();
    Ok(V::Array(
        items.into_iter().map(|v| projected(v, now, true)).collect(),
    ))
}

fn list(c: &Connection, i: &Input) -> Result {
    let snapshot = i.flag("snapshot")?;
    if i.flag("refresh")? {
        if snapshot {
            return Err(fail(422, "快照和刷新不可同时请求"));
        }
        return Err(fail(409, "此版本仅提供本机额度快照，实时刷新请使用原服务"));
    }
    list_snapshot(c, i.query.get("provider").map(String::as_str))
}

pub(crate) fn one(c: &Connection, id: i64) -> Result {
    let row = single(rows(c, &format!("{LIST} WHERE id=?"), [id])?, "账号不存在")?;
    Ok(projected(row, roles::stamp(), true))
}
fn rename(c: &Connection, i: &Input) -> Result {
    let id = i.id("account_id")?;
    let label = i.required("label")?.trim();
    if label.is_empty() {
        return Err(invalid(
            "body",
            "label",
            "string_too_short",
            i.body["label"].clone(),
        ));
    }
    if label.chars().count() > 120 {
        return Err(validation(
            "body",
            "label",
            i.body["label"].clone(),
            "string_too_long",
            "String should have at most 120 characters".into(),
            Some(json!({"max_length":120})),
        ));
    }
    if let Some((key, value)) = i
        .body
        .as_object()
        .and_then(|v| v.iter().find(|(k, _)| k.as_str() != "label"))
    {
        return Err(validation(
            "body",
            key,
            value.clone(),
            "extra_forbidden",
            "Extra inputs are not permitted".into(),
            None,
        ));
    }
    let at = roles::stamp();
    if c.execute(
        "UPDATE collaboration_accounts SET label=?,updated_at=? WHERE id=?",
        params![label, at, id],
    )? == 0
    {
        return Err(fail(404, "账号不存在"));
    }
    let row = single(rows(c, &format!("{LIST} WHERE id=?"), [id])?, "账号不存在")?;
    Ok(projected(row, at, true))
}
pub(super) fn handle(c: &Connection, i: &Input) -> Result {
    if i.method == "PATCH" {
        rename(c, i)
    } else {
        list(c, i)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn quota_private_errors_from_old_snapshots_never_reach_public_cards() {
        for provider in ["codex", "antigravity"] {
            let row=json!({"provider":provider,"account_uid":"local","id":1,"desktop_managed":true,
                "quota":{"account_uid":"local","quota_stale":true,"credits":{"balance":0},
                "error":r#"{"sensitive":"mock-private-90317","refresh_token":"mock-private-30231"}"#}});
            let public=projected(row,12,true);
            assert!(!public.to_string().contains("mock-private-"));
            assert!(!text(&public["error"]).is_empty());
            assert_eq!(public["quota_stale"],true);
            assert_eq!(public["credits"]["balance"],0);
        }
    }

    #[test]
    fn stale_or_mismatched_quota_never_appears_fresh() {
        let item = json!({"provider":"antigravity","id":1,"account_uid":"antigravity:test@example.invalid",
            "label":"older@example.invalid","email":"","plan_type":"free","quota_updated_at":4000,
            "quota":{"account_uid":"other","plan_type":"stale","email":"other@example.invalid","buckets":[{}]}});
        let masked = projected(item, 4001, true);
        assert_eq!(masked["quota_stale"], true);
        assert_eq!(masked["email"], "test@example.invalid");
        assert_eq!(masked["plan_type"], "free");
        assert_eq!(masked["buckets"], json!([]));
        let item = json!({"provider":"codex","id":2,"quota_updated_at":4000,
            "quota":{"buckets":[{"id":"qa","unknown":"omit"}],"credits":{"balance":0,"unknown":true}}});
        let fresh = projected(item.clone(), 33999, true);
        assert_eq!(fresh["quota_stale"], false);
        assert_eq!(fresh["buckets"], json!([{"id":"qa"}]));
        assert_eq!(fresh["credits"], json!({"balance":0}));
        assert_eq!(projected(item.clone(),34000,true)["quota_stale"],false);
        assert_eq!(projected(item.clone(),63999,true)["freshness"],"fresh");
        assert_eq!(projected(item.clone(),64000,true)["freshness"],"aging");
        assert_eq!(projected(item.clone(),303999,true)["quota_stale"],false);
        assert_eq!(projected(item,304000,true)["freshness"],"stale");
    }
    #[test]
    fn local_cli_quota_is_read_only_and_stale_windows_keep_reset_epoch(){
        let c=Connection::open_in_memory().unwrap();
        c.execute_batch(crate::store::BASE).unwrap();
        c.execute("INSERT INTO collaboration_accounts(id,provider,account_uid,label,email,plan_type,profile_dir,is_active,quota,quota_updated_at,created_at,updated_at)
             VALUES(74,'antigravity','antigravity:local:agy-cli','','','free','agy-cli-v1',0,?,1,1,1)",
            [json!({"account_uid":"antigravity:local:agy-cli","buckets":[{"window":"5h","remaining_pct":0,"reset_epoch":4102444800_i64}],"ordinary_allowed":false,"credits":{"unlimited":true}})]).unwrap();
        let item=one(&c,74).unwrap();
        assert_eq!(item["freshness"],"stale");
        assert_eq!(item["switchable"],false);
        assert_eq!(item["refreshable"],true);
        assert_eq!(item["local_cli"],true);
        assert_eq!(item["desktop_managed"],false);
        assert_eq!(item["buckets"][0]["reset_epoch"],4102444800_i64);
        assert_eq!(item["credits"]["unlimited"],true);
        assert_eq!(item["ordinary_allowed"],false);
    }
}
