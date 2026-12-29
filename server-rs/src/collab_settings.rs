//! plan-co2d-1 桌面端的程序选择与普通偏好分开授权。老配置首次写入前保留原有共享范围。
use super::*;
use ring::digest::{SHA256, digest};
use std::path::{Path, PathBuf};

pub fn legacy(data: &mut V, exists: bool) {
    if data.get("collab_revision").is_some() {
        return;
    }
    if !exists {
        // plan-co2d-1 新资料先保存其他偏好时，仍要能区分已有配置与全新安装。
        data["collab_revision"] = json!(0);
        return;
    }
    if let Some(map) = data.as_object_mut() {
        map.entry("collab_handoff_rounds").or_insert(json!(4));
        map.entry("collab_handoff_max_chars").or_insert(json!(8000));
        let mode = map.get("collab_default_mode").cloned().unwrap_or(json!("relay"));
        map.entry("collab_default_strategy").or_insert(mode);
        map.insert("collab_revision".into(), json!(0));
    }
}
pub fn defaults(data: &V, view: &mut V) {
    view["collab_revision"] = json!(revision(data));
    if data.get("collab_default_strategy").is_none() && data["collab_default_mode"].is_string() {
        view["collab_default_strategy"] = data["collab_default_mode"].clone();
    }
}
fn revision(data: &V) -> u64 {
    data["collab_revision"].as_u64().unwrap_or(0)
}
pub fn bounds() -> V {
    let mut out = json!({});
    for (key, value) in SCHEMA["bounds"].as_object().unwrap() {
        if key.starts_with("collab_") {
            out[key] = value.clone();
        }
    }
    out
}
pub fn check(data: &mut V, body: &V) -> Result<()> {
    let mut changed = false;
    for (k, v) in body.as_object().unwrap() {
        if !k.starts_with("collab_") || k == "collab_revision" {
            continue;
        }
        if !SCHEMA["types"][k].is_string() {
            return Err(fail(422, format!("未识别的协作设置 {k}")));
        }
        if matches!(k.as_str(), "collab_codex_path" | "collab_agy_path") {
            if v.as_str() != Some(data[k].as_str().unwrap_or("")) {
                return Err(fail(403, "请使用桌面端的选择程序功能"));
            }
            continue;
        }
        let b = &SCHEMA["bounds"][k];
        if b.is_array() && !v.as_i64().is_some_and(|n| integer(k, n) == *v) {
            return Err(fail(422, format!("{k} 请输入 {} 至 {} 的整数", b[0], b[1])));
        }
        if let Some((items, _)) = choices(k)
            && !v.as_str().is_some_and(|s| items.contains(&s))
        {
            return Err(fail(422, format!("{k} 选项无效")));
        }
        if k == "collab_default_team_id"
            && !v
                .as_str()
                .is_some_and(|s| s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        {
            return Err(fail(422, "默认团队标识无效"));
        }
        changed |= data[k] != *v;
    }
    if changed {
        if let Some(seen) = body.get("collab_revision")
            && seen.as_u64() != Some(revision(data))
        {
            return Err(fail(409, "协作设置已在其他窗口更改，请重新读取后确认"));
        }
        data["collab_revision"] = json!(revision(data).saturating_add(1));
    }
    Ok(())
}

pub(crate) fn program(raw: &str, name: &str) -> Result<PathBuf> {
    let invalid = || fail(422, format!("请选择有效的 {name} 程序文件，不能使用快捷方式、脚本或目录"));
    let path = Path::new(raw);
    if !path.is_absolute() || raw.chars().any(char::is_control) || !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return Err(invalid());
    }
    let target = path.canonicalize().map_err(|_| invalid())?;
    let file = if cfg!(windows) { format!("{name}.exe") } else { name.into() };
    if ![path, target.as_path()].iter().all(|p| p.file_name().is_some_and(|s| s.eq_ignore_ascii_case(&file))) {
        return Err(invalid());
    }
    #[cfg(windows)]
    {
        use std::io::{Read, Seek, SeekFrom};
        let mut f = std::fs::File::open(&target).map_err(|_| invalid())?;
        let mut buf = [0u8; 64];
        f.read_exact(&mut buf).map_err(|_| invalid())?;
        if &buf[..2] != b"MZ" {
            return Err(invalid());
        }
        f.seek(SeekFrom::Start(u32::from_le_bytes(buf[60..64].try_into().unwrap()) as u64)).map_err(|_| invalid())?;
        f.read_exact(&mut buf).map_err(|_| invalid())?;
        if &buf[..4] != b"PE\0\0" || buf[23] & 0x20 != 0 || buf[22] & 2 == 0 {
            return Err(invalid());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if target.metadata().map_err(|_| invalid())?.permissions().mode() & 0o111 == 0 {
            return Err(invalid());
        }
    }
    Ok(target)
}
pub fn set_cli(data: &mut V, body: &V) -> Result {
    let token = body["proof"].as_str().filter(|s| s.len() == 64).ok_or_else(|| fail(403, "仅桌面宿主可以选择程序"))?;
    let hash = digest(&SHA256, token.as_bytes()).as_ref().iter().map(|b| format!("{b:02x}")).collect::<String>();
    if env::var("CHATCODER_CLI_PICKER_HASH").ok().as_ref() != Some(&hash) {
        return Err(fail(403, "选择程序授权无效"));
    }
    let (key, name) = match body["tool"].as_str() {
        Some("codex") => ("collab_codex_path", "codex"),
        Some("antigravity") => ("collab_agy_path", "agy"),
        _ => return Err(fail(422, "不支持该工具")),
    };
    let raw = body["path"].as_str().ok_or_else(|| fail(422, "程序路径无效"))?;
    let path = if raw.is_empty() { String::new() } else { crate::files::plain(&program(raw, name)?) };
    if body["previous"].as_str() != Some(data[key].as_str().unwrap_or("")) {
        return Err(fail(409, "程序位置已改变，请重新选择"));
    }
    data[key] = json!(path);
    data["collab_revision"] = json!(revision(data).saturating_add(1));
    Ok(json!({"status":"selected","path":path,"revision":revision(data)}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_limits_and_old_values() {
        let mut fresh = json!({});
        legacy(&mut fresh, false);
        fresh["language"] = json!("zh");
        legacy(&mut fresh, true);
        assert_eq!(fresh["collab_revision"], 0);
        assert!(fresh.get("collab_handoff_rounds").is_none());
        let mut d = json!({});
        legacy(&mut d, true);
        assert_eq!(d["collab_handoff_rounds"], 4);
        assert_eq!(d["collab_handoff_max_chars"], 8000);
        let i = |body| Input {
            method: "PUT".into(),
            route: "/api/settings/global",
            body,
            query: Default::default(),
            ids: Default::default(),
        };
        let x = json!({"collab_exchange_limit":75,"collab_handoff_rounds":180,"collab_handoff_max_chars":250000});
        let view = handle(&mut d, &i(x.clone())).unwrap();
        for (k, v) in x.as_object().unwrap() {
            assert_eq!(&view[k], v);
        }
        for v in [json!(0), json!(10001), json!("75"), json!(-1), json!(1.5), V::Null] {
            assert!(handle(&mut d, &i(json!({"collab_exchange_limit":v}))).is_err());
        }
        assert!(handle(&mut d, &i(json!({"collab_revision":0,"collab_exchange_limit":70}))).is_err());
        assert!(handle(&mut d, &i(json!({"collab_codex_path":"cmd.exe"}))).is_err());
        assert!(set_cli(&mut d, &json!({"tool":"codex","path":""})).is_err());
    }
}
