//! 仅处理模式设置、规则清单与仓库登记，不启动工具、命令或自动下载代码。
use crate::{
    input::{Input, invalid},
    store::*,
};
use ring::rand::{SecureRandom, SystemRandom};
use std::{collections::BTreeSet, fs, path::Path, sync::LazyLock};
static PRESETS: LazyLock<V> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../assets/permission-modes.json"))
        .expect("内置模式数据格式异常")
});
fn name_of(item: &V) -> &str {
    item["name"].as_str().unwrap_or("")
}
fn standardize(raw: &V, name: &str, default_kind: &str) -> V {
    let text = |k: &str| raw[k].as_str().filter(|s| !s.is_empty());
    json!({"name":name,"display_name":text("display_name").unwrap_or(name),
     "description":text("description").unwrap_or(""),"kind":text("kind").unwrap_or(default_kind),
     "hint":text("hint").unwrap_or(""),"tools":raw["tools"].as_array().cloned().unwrap_or_default()})
}
fn modes(data: &mut V, i: &Input) -> Result {
    let defaults = PRESETS["modes"].as_array().unwrap();
    let mut saved = data["permission_profiles"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if i.method == "GET" {
        let mut out = defaults.to_owned();
        for p in &saved {
            let name = name_of(p);
            if name.is_empty() || !PRESETS["aliases"][name].is_null() {
                continue;
            }
            let mut entry = standardize(p, name, "full");
            entry["builtin"] = json!(false);
            if let Some(pos) = defaults.iter().position(|v| name_of(v) == name) {
                out[pos] = entry
            } else {
                out.push(entry)
            }
        }
        return Ok(V::Array(out));
    }
    if i.method == "DELETE" {
        let n = saved.len();
        saved.retain(|v| name_of(v) != i.ids["name"]);
        if n == saved.len() {
            return Err(fail(
                404,
                "该模式不存在或为内置模式（内置模式仅支持覆盖，不支持删除）",
            ));
        }
        data["permission_profiles"] = V::Array(saved);
        return Ok(json!({"ok":true}));
    }
    let raw = i.required("name")?.trim();
    let name = PRESETS["aliases"][raw].as_str().unwrap_or(raw);
    if !(1..=40).contains(&name.len())
        || !name
            .bytes()
            .all(|x| x.is_ascii_lowercase() || x.is_ascii_digit() || x == b'_')
    {
        return Err(fail(400, "模式名仅允许小写字母、数字、下划线（1-40 字符）"));
    }
    if i.text("kind")?
        .is_some_and(|s| !matches!(s, "full" | "readonly" | "plan"))
    {
        return Err(fail(400, "kind 必须为 full/readonly/plan 之一"));
    }
    for k in ["hint", "description", "display_name"] {
        i.text(k)?;
    }
    let tools = &i.body["tools"];
    if !tools.is_null() && !tools.as_array().is_some_and(|a| a.iter().all(V::is_string)) {
        return Err(invalid("body", "tools", "list_type", tools.clone()));
    }
    let builtin = defaults.iter().find(|v| name_of(v) == name);
    let mut item = standardize(
        &i.body,
        name,
        builtin.and_then(|v| v["kind"].as_str()).unwrap_or("full"),
    );
    saved.retain(|v| name_of(v) != name);
    saved.push(item.clone());
    data["permission_profiles"] = V::Array(saved);
    item["builtin"] = json!(builtin.is_some());
    Ok(item)
}
fn dir(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|m| m.is_dir() && !m.is_symlink())
}
fn regular(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() > 0)
}
fn known_id(id: &str) -> bool {
    id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit())
}
fn count(base: &Path) -> usize {
    let sub = base.join("skills");
    let nested = dir(&sub);
    let folder = if nested { &sub } else { base };
    let Ok(entries) = fs::read_dir(folder) else {
        return 0;
    };
    let mut names = BTreeSet::new();
    for entry in entries.flatten().take(4096) {
        let path = entry.path();
        if path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("md"))
            && regular(&path)
        {
            let source = if path
                .file_name()
                .is_some_and(|s| s.eq_ignore_ascii_case("skill.md"))
            {
                folder.file_name()
            } else {
                path.file_stem()
            };
            if let Some(name) = source {
                names.insert(name.to_owned());
            }
        } else if nested
            && dir(&path)
            && (regular(&path.join("SKILL.md")) || regular(&path.join("skill.md")))
        {
            names.insert(entry.file_name());
        }
    }
    names.len()
}
fn repos(data: &mut V, i: &Input, config: &Path) -> Result {
    let root = std::env::var_os("CHATCODER_SKILL_REPO_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| config.with_file_name("skill-repos"));
    let mut list = data["skill_repos"].as_array().cloned().unwrap_or_default();
    let synced = |id: &str| known_id(id) && dir(&root) && dir(&root.join(id));
    if i.method == "GET" {
        for entry in &mut list {
            let id = entry["id"].as_str().unwrap_or_default();
            let local = synced(id);
            let count = if local { count(&root.join(id)) } else { 0 };
            entry["synced"] = json!(local);
            entry["skill_count"] = json!(count);
        }
        return Ok(V::Array(list));
    }
    let result = if i.method == "DELETE" {
        let id = &i.ids["repo_id"];
        if synced(id) {
            return Err(fail(409, "该仓库已有同步内容，请在原后端确认清理"));
        }
        list.retain(|v| v["id"] != id.as_str());
        json!({"ok":true})
    } else {
        let url = i.required("url")?;
        if list.iter().any(|v| v["url"] == url) {
            return Err(fail(400, "该仓库已添加"));
        }
        if url.contains('@') || url.contains('?') {
            return Err(fail(400, "仅支持不含凭据的公开仓库地址"));
        }
        let name = i
            .text("name")?
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| url.trim_end_matches('/').rsplit('/').next().unwrap_or(""));
        let mut bytes = [0u8; 6];
        SystemRandom::new()
            .fill(&mut bytes)
            .map_err(|_| fail(500, "生成仓库编号失败"))?;
        let id = bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let record = json!({"id":id,"name":name,"url":url});
        list.push(record.clone());
        record
    };
    data["skill_repos"] = V::Array(list);
    Ok(result)
}
pub fn config(data: &mut V, i: &Input, file: &Path) -> Result {
    if i.route.starts_with("/api/skills/repos") {
        repos(data, i, file)
    } else {
        modes(data, i)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn generated_ids_are_hexadecimal() {
        assert!(known_id("a012345678ff"));
        assert!(!known_id("fe"))
    }
}
