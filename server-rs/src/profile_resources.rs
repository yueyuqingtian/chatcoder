//! plan-align23-2：B03/B05 升级时归一化老版全局设置并核对非数据库资源回执，绝不迁入明文凭据。
use crate::{global, input::Input, store::*};
use ring::digest::{Context, SHA256};
use serde::Serialize;
use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::Read,
    path::Path,
};

const SECRET_KEY_PARTS: &[&str] = &[
    "api_key",
    "apikey",
    "access_token",
    "refresh_token",
    "id_token",
    "client_secret",
    "password",
    "cookie",
    "credential",
    "private_key",
];

fn is_secret_key(key: &str) -> bool {
    let low = key.to_ascii_lowercase();
    SECRET_KEY_PARTS.iter().any(|part| low.contains(part))
}

fn sha256_file(path: &Path) -> std::result::Result<String, &'static str> {
    let mut f = File::open(path).map_err(|_| "cannot_hash_resource")?;
    let mut ctx = Context::new(&SHA256);
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|_| "cannot_hash_resource")?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    Ok(ctx.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect())
}

/// 特殊设置按其专用领域结构迁移而不是走 global PUT 的普通字段白名单。
/// 回执只记录计数，不保存原始敏感 URL、权限项或其他配置内容。
#[derive(Clone, Debug, Default, Serialize)]
pub struct SettingsImportSummary {
    pub permission_profiles: usize,
    pub skill_repos: usize,
    pub excluded: usize,
    pub restricted: usize,
}

fn legacy_permission_profiles(raw: &V, summary: &mut SettingsImportSummary)
    -> std::result::Result<Vec<V>, &'static str>
{
    let entries = raw.as_array().ok_or("legacy_permission_profiles_invalid")?;
    let mut seen = BTreeSet::new();
    let mut list = Vec::new();
    for item in entries {
        let name = item["name"].as_str().ok_or("legacy_permission_profile_invalid")?;
        // 老版主动忽略过时别名，不能在新版把它们合并成 agent 覆盖。
        if matches!(name, "default" | "accept_edits" | "chat") {
            summary.excluded += 1;
            continue;
        }
        if !(1..=40).contains(&name.len()) ||
            !name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_') ||
            !seen.insert(name)
        {
            // 不对含糊的权限表猜测默认值，否则可能把已有只读会话变为全工具。
            return Err("legacy_permission_profile_invalid_or_duplicate");
        }
        let builtin_kind = match name {
            "readonly" => Some("readonly"),
            "plan" => Some("plan"),
            "agent" | "workflow" => Some("full"),
            _ => None,
        };
        // 老版 upsert 总是明确写 kind 和 tools；缺失说明来源不是能可信复原的正常配置。
        // 不能沿用旧读取函数的 full/空白名单兜底而把未知配置自动提升成全量。
        let original_kind = item["kind"].as_str().filter(|k| matches!(*k,"full"|"readonly"|"plan"))
            .ok_or("legacy_permission_profile_missing_or_invalid_kind")?;
        // 不从旧配置自动扩大内置只读或计划模式的新版安全边界。
        let kind = match (builtin_kind, original_kind) {
            (Some("readonly"), _) => "readonly",
            (Some("plan"), "full") => "plan",
            _ => original_kind,
        };
        if kind != original_kind {
            summary.restricted += 1;
        }
        // 明确保存的 [] 在老版表示全量（受 kind 和独立审批模式约束），按原语义保留；
        // 与缺失、null、畸形列表完全不同，不可通过默认值制造全量白名单。
        let tools = item["tools"].as_array().filter(|tools| tools.iter().all(V::is_string))
            .ok_or("legacy_permission_profile_missing_or_invalid_tools")?.clone();
        let text = |key: &str| item[key].as_str().filter(|s| !s.is_empty());
        list.push(json!({
            "name":name,"display_name":text("display_name").unwrap_or(name),"kind":kind,
            "description":text("description").unwrap_or(""),"hint":text("hint").unwrap_or(""),
            "tools":tools
        }));
    }
    summary.permission_profiles = list.len();
    Ok(list)
}

fn legacy_skill_repos(raw: &V, summary: &mut SettingsImportSummary) -> Vec<V> {
    let Some(entries) = raw.as_array() else {
        summary.excluded += 1;
        return vec![];
    };
    let mut ids = BTreeSet::new();
    let mut urls = BTreeSet::new();
    let mut list = Vec::new();
    for item in entries {
        let record = (|| {
            let id = item["id"].as_str().filter(|id| id.len()==12 && id.bytes().all(|b| b.is_ascii_hexdigit()))?;
            let url = item["url"].as_str()?;
            // 仅登记新版本本就允许的匿名 HTTPS 地址，不迁移本地 checkout、令牌或登录信息。
            if crate::git_staging::protocol(url, false).is_err() ||
                ids.contains(&id.to_ascii_lowercase()) || urls.contains(url) {
                return None;
            }
            let name = item["name"].as_str().filter(|s| !s.is_empty())
                .unwrap_or_else(|| url.trim_end_matches('/').rsplit('/').next().unwrap_or("repo"));
            ids.insert(id.to_ascii_lowercase());
            urls.insert(url);
            Some(json!({"id":id,"name":name,"url":url}))
        })();
        if let Some(record) = record { list.push(record); } else { summary.excluded += 1; }
    }
    summary.skill_repos = list.len();
    list
}

/// 仅接受老版 JSON 对象，通过 global 强类型 schema 过滤未知/敏感顶层键；
/// 保留合法用户规则、工作目录规则及经过专用约束的用户模式和技能仓库登记。
pub(crate) fn normalize_legacy_settings(raw: &V) -> std::result::Result<(V, SettingsImportSummary), &'static str> {
    let Some(obj) = raw.as_object() else {
        return Err("legacy_settings_not_object");
    };
    let mut safe_input = serde_json::Map::new();
    let mut rules = serde_json::Map::new();
    let mut summary = SettingsImportSummary::default();
    for (k, v) in obj {
        if is_secret_key(k) {
            continue;
        }
        if k == "permission_profiles" {
            rules.insert(k.clone(), V::Array(legacy_permission_profiles(v,&mut summary)?));
            continue;
        }
        if k == "skill_repos" {
            rules.insert(k.clone(), V::Array(legacy_skill_repos(v,&mut summary)));
            continue;
        }
        if k == "global_rules" {
            if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                rules.insert(k.clone(), json!(s.chars().take(24_000).collect::<String>()));
            }
            continue;
        }
        if k.starts_with("rules_workdir_") {
            let text = v.as_str().or_else(|| v.get("rules").and_then(V::as_str));
            if let Some(s) = text.map(str::trim).filter(|s| !s.is_empty()) {
                rules.insert(k.clone(), json!(s.chars().take(24_000).collect::<String>()));
            }
            continue;
        }
        safe_input.insert(k.clone(), v.clone());
    }
    let mut normalized = json!({});
    let put = Input {
        route: "/api/settings/global".into(),
        method: "PUT".into(),
        ids: Default::default(),
        query: Default::default(),
        body: V::Object(safe_input),
    };
    let _ = global::handle(&mut normalized, &put).map_err(|_| "legacy_settings_invalid")?;
    // 只保留明确列出的安全规则与专用领域设置，不将任意未知字段写入新配置。
    if let Some(dst) = normalized.as_object_mut() {
        for (k, v) in rules {
            dst.insert(k, v);
        }
    }
    Ok((normalized,summary))
}

/// 若源库同目录存在可选的 settings.json 或老版 Python config.json，按只读方式归一化后输出至暂存资料库，不修改源文件。
pub(crate) fn stage_sibling_settings(
    source_db: &Path,
    target_profile_dir: &Path,
) -> std::result::Result<Option<SettingsImportSummary>, &'static str> {
    let Some(parent) = source_db.parent() else {
        return Ok(None);
    };
    // plan-r0108-1：老版 Python 后端将全局设置保存在 %LOCALAPPDATA%\chatcoder\config.json，优先读 settings.json 再回退 config.json。
    let settings_path = parent.join("settings.json");
    let config_path = parent.join("config.json");
    let candidate = if settings_path.exists() {
        settings_path
    } else if config_path.exists() {
        config_path
    } else {
        return Ok(None);
    };
    if !crate::desktop_profile::single_file(&candidate) {
        return Err("legacy_settings_unsafe");
    }
    let before = sha256_file(&candidate)?;
    let bytes = fs::read(&candidate).map_err(|_| "legacy_settings_unreadable")?;
    if bytes.len() > 4 * 1024 * 1024 {
        return Err("legacy_settings_too_large");
    }
    let raw: V = serde_json::from_slice(&bytes).map_err(|_| "legacy_settings_malformed")?;
    let (clean,summary) = normalize_legacy_settings(&raw)?;
    let after = sha256_file(&candidate)?;
    if before != after {
        return Err("legacy_settings_modified");
    }
    let dst = target_profile_dir.join("settings.json");
    if dst.exists() {
        return Err("target_settings_exists");
    }
    let encoded = serde_json::to_vec_pretty(&clean).map_err(|_| "legacy_settings_encode_failed")?;
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&dst)
        .and_then(|mut f| {
            use std::io::Write;
            f.write_all(&encoded)?;
            f.sync_all()
        })
        .map_err(|_| "target_settings_write_failed")?;
    Ok(Some(summary))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_settings_and_drops_secrets_and_unknown_keys() {
        let raw = json!({
            "theme": "dark",
            "agent_text_temperature": 0.4,
            "api_key": "sk-secret",
            "provider_access_token": "tok",
            "global_rules": "使用简体中文",
            "rules_workdir_D:/proj": "保留既有测试",
            "unknown_legacy_blob": {"x": 1}
        });
        let (out,_) = normalize_legacy_settings(&raw).unwrap();
        assert_eq!(out["agent_text_temperature"], 0.4);
        assert_eq!(out["global_rules"], "使用简体中文");
        assert_eq!(out["rules_workdir_D:/proj"], "保留既有测试");
        assert!(out.get("api_key").is_none());
        assert!(out.get("provider_access_token").is_none());
        assert!(out.get("unknown_legacy_blob").is_none());
    }

    #[test]
    fn preserves_safe_permission_profiles_and_repo_registrations() {
        let raw = json!({
            "permission_profiles":[
                {"name":"review_custom","kind":"readonly","tools":["fs_read","fs_grep"],"hint":"仅审查","access_token":"fixture-secret"},
                {"name":"readonly","kind":"full","tools":["fs_read","terminal_exec"]},
                {"name":"default","kind":"full","tools":[]}
            ],
            "skill_repos":[
                {"id":"aabbccddeeff","name":"demo","url":"https://example.com/public/skills.git","token":"fixture-secret","synced":true},
                {"id":"abababababab","name":"unsafe","url":"https://user:secret@example.com/private.git"},
                {"id":"AABBCCDDEEFF","url":"https://example.com/second.git"}
            ]
        });
        let (out, summary) = normalize_legacy_settings(&raw).unwrap();
        assert_eq!(summary.permission_profiles,2);
        assert_eq!(summary.skill_repos,1);
        assert_eq!(summary.excluded,3);
        assert_eq!(summary.restricted,1);
        assert_eq!(out["permission_profiles"][0]["kind"],"readonly");
        assert_eq!(out["permission_profiles"][0]["tools"],json!(["fs_read","fs_grep"]));
        assert_eq!(out["permission_profiles"][1]["kind"],"readonly");
        assert!(out["permission_profiles"][0].get("access_token").is_none());
        assert_eq!(out["skill_repos"][0]["url"],"https://example.com/public/skills.git");
        assert!(out["skill_repos"][0].get("token").is_none());
        assert!(out["skill_repos"][0].get("synced").is_none());
        assert!(!out.to_string().contains("fixture-secret"));
    }
    #[test]
    fn malformed_permission_profiles_fail_closed_instead_of_falling_back() {
        for raw in [
            json!({"permission_profiles":[{"name":"review","kind":"bad","tools":[]}]}),
            json!({"permission_profiles":[{"name":"review","kind":"readonly","tools":"fs_read"}]}),
            json!({"permission_profiles":[{"name":"review","kind":"readonly","tools":[]},{"name":"review","kind":"full","tools":[]}]}),
            json!({"permission_profiles":[{"name":"review","tools":[]}]}),
            json!({"permission_profiles":[{"name":"review","kind":"readonly"}]})
        ] {
            assert!(normalize_legacy_settings(&raw).is_err());
        }
    }

    #[test]
    fn stages_legacy_python_config_json_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let src_db = dir.path().join("chatcoder.db");
        fs::write(&src_db, b"").unwrap();
        let cfg = dir.path().join("config.json");
        fs::write(&cfg, r#"{"agent_text_temperature":0.6,"global_rules":"简体中文","api_key":"secret"}"#).unwrap();
        let target = dir.path().join("staged");
        fs::create_dir(&target).unwrap();
        assert!(stage_sibling_settings(&src_db, &target).unwrap().is_some());
        let written: V = serde_json::from_slice(&fs::read(target.join("settings.json")).unwrap()).unwrap();
        assert_eq!(written["agent_text_temperature"], 0.6);
        assert_eq!(written["global_rules"], "简体中文");
        assert!(written.get("api_key").is_none());
    }
}
