//! 仅读取插件声明和技能名。拒绝注册目录越界，不解释脚本或连接器配置。
use crate::{
    config,
    input::{Input, invalid},
    market::CATALOG,
    microapps::{blocked, read},
    microvalidate::text,
    store::*,
};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};
pub(crate) static UPDATES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
fn home() -> Result<PathBuf> {
    std::env::home_dir()
        .filter(|p| p.is_absolute() && p.parent().is_some())
        .ok_or_else(|| fail(409, "插件根目录无效"))
}
pub(crate) fn root() -> Result<PathBuf> {
    // plan-r0108-2：正式版优先读取宿主透传的真实用户 ~/.chatcoder/plugins 目录，恢复 / 菜单与拓展中心已安装插件列表。
    if let Some(explicit) = std::env::var_os("CHATCODER_HOST_PLUGINS_ROOT") {
        let path = PathBuf::from(explicit);
        if path.is_absolute() && !blocked(&path) && !blocked(&path.join("installed_plugins.json")) {
            return Ok(path);
        }
    }
    let base = home()?.join(".chatcoder");
    let path = base.join("plugins");
    if blocked(&base) || blocked(&path) || blocked(&path.join("installed_plugins.json")) {
        return Err(fail(409, "插件目录包含链接"));
    }
    Ok(path)
}
fn beneath(dir: &Path, path: &Path) -> bool {
    let Ok(parts) = path.strip_prefix(dir) else {
        return false;
    };
    let mut check = dir.to_path_buf();
    for part in parts.components() {
        if !matches!(part, std::path::Component::Normal(_)) {
            return false;
        }
        check.push(part);
        if blocked(&check) {
            return false;
        }
    }
    true
}
fn property<'a>(m: &'a V, key: &str, alt: &'a str) -> &'a str {
    m[key].as_str().filter(|s| !s.is_empty()).unwrap_or(alt)
}
fn array<'a>(m: &'a V, key: &str) -> Vec<&'a str> {
    m[key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(V::as_str)
        .collect()
}
fn author<'a>(m: &'a V, alt: &'a str) -> &'a str {
    property(m, "author", property(&m["author"], "name", alt))
}
fn card(m: &V, n: &str, cat: &str, who: &str) -> V {
    json!({"name":n,"displayName":property(m,"displayName",n),"version":text(&m["version"]),
 "description":text(&m["description"]),"descriptionZh":text(&m["descriptionZh"]),
 "category":property(m,"category",cat),"tags":array(m,"tags"),"author":author(m,who)})
}
pub fn installed() -> Result<Vec<V>> {
    let root = root()?;
    let data = config::read(&root.join("installed_plugins.json"))?;
    let mut out = vec![];
    for (key, entries) in data["plugins"].as_object().into_iter().flatten() {
        for entry in entries.as_array().into_iter().flatten() {
            let p = Path::new(text(&entry["installPath"]));
            if !p.is_absolute() || !beneath(&root, p) {
                continue;
            }
            let meta=read(p,"plugin.json").map(|(m,_)|m).filter(|m|!text(&m["name"]).trim().is_empty()).unwrap_or_else(||json!({"name":key.split('@').next().unwrap(),"displayName":property(entry,"displayName",key)}));
            let mut item = card(&meta, text(&meta["name"]), "其他", "");
            item["installed"] = V::from(true);
            item["path"] = json!(p);
            item["enabled"] = json!(entry["enabled"] == true);
            item["installedAt"] = entry["installedAt"].clone();
            item["keywords"] = json!(array(&meta, "keywords"));
            item["marketplaceName"] = json!(property(&meta, "marketplaceName", "local"));
            item["skillsDir"] = json!(text(&meta["skills"]));
            for key in ["logo", "marketId"] {
                item[key] = json!(property(&meta, key, text(&entry[key])))
            }
            out.push(item)
        }
    }
    Ok(out)
}
fn children(dir: &Path) -> Vec<PathBuf> {
    if blocked(dir) {
        return vec![];
    }
    let mut found = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .take(2048)
        .map(|x| x.path())
        .filter(|p| !blocked(p))
        .collect::<Vec<_>>();
    found.sort();
    found
}
fn names(directory: &Path, m: &V) -> Vec<String> {
    let raw = m["skills"]
        .as_str()
        .or_else(|| m["skills"][0].as_str())
        .unwrap_or("");
    for candidate in [raw, "skills"] {
        if candidate.is_empty() {
            continue;
        }
        let path = directory.join(candidate.trim_start_matches("./"));
        if !beneath(directory, &path) {
            continue;
        }
        let mut out = vec![];
        for file in children(&path) {
            if file.is_dir() {
                let f = file.join("SKILL.md");
                if !blocked(&f) && f.is_file() {
                    out.push(file.file_name().unwrap().to_string_lossy().to_string())
                }
            } else if file
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("md"))
            {
                out.push(file.file_stem().unwrap().to_string_lossy().to_string())
            }
        }
        if !out.is_empty() {
            return out;
        }
    }
    vec![]
}
pub fn marketplace(rows: &[V]) -> Result {
    let mut seen = HashSet::<String>::new();
    let mut cards = vec![];
    let home = home()?;
    let tools = if std::env::var("CHATCODER_DISCOVER_PLUGIN_DIRS").as_deref() == Ok("1") {
        &[
            "qoder",
            "claude",
            "cursor",
            "trae",
            "codebuddy",
            "chatcoder",
        ][..]
    } else {
        &["chatcoder"][..]
    };
    let mut available = 5000;
    for tool in tools {
        let base = home.join(format!(".{tool}"));
        if blocked(&base) {
            continue;
        }
        let mut pending = vec![(base.join("plugins"), 0)];
        while let Some((dir, depth)) = pending.pop() {
            for p in children(&dir) {
                if !p.is_dir() {
                    continue;
                }
                let name = p.file_name().unwrap().to_string_lossy();
                if matches!(
                    &*name,
                    "node_modules" | "dist" | "build" | "__pycache__" | ".qoder-plugin"
                ) {
                    continue;
                }
                available -= 1;
                if available < 0 {
                    return Err(fail(413, "插件目录过多"));
                }
                let manifest = ["", ".qoder-plugin", ".chatcoder-plugin", ".claude-plugin"]
                    .iter()
                    .find_map(|suffix| {
                        read(&p.join(suffix), "plugin.json")
                            .map(|(m, _)| m)
                            .filter(|m| !text(&m["name"]).trim().is_empty())
                    });
                let has = [".mcp.json", "mcp.json"]
                    .iter()
                    .any(|s| p.join(s).is_file() && !blocked(&p.join(s)));
                if manifest.is_none() && !p.join("skills").is_dir() && !has {
                    if depth < 3 {
                        pending.push((p, depth + 1))
                    }
                    continue;
                }
                let m = manifest.unwrap_or(V::Null);
                let key = property(&m, "name", &name);
                let skills = names(&p, &m);
                if (m.is_null() && skills.is_empty()) || !seen.insert(key.to_string()) {
                    continue;
                }
                let hit = rows.iter().rev().find(|v| v["name"] == key);
                let mut item = card(&m, key, "本地插件", tool);
                item["installed"] = json!(hit.is_some());
                item["enabled"] = json!(hit.is_some_and(|v| v["enabled"] == true));
                item["source"] = json!(tool);
                item["path"] = json!(p);
                item["skillCount"] = json!(skills.len());
                item["skills"] = json!(skills);
                item["hasMcp"] = V::from(has);
                cards.push(item)
            }
        }
    }
    for row in rows {
        let n = text(&row["name"]);
        if !seen.insert(n.to_string()) {
            continue;
        }
        let mut item = card(row, n, "已安装", "");
        item["source"] = json!("installed");
        item["path"] = row["path"].clone();
        item["featured"] = json!(false);
        item["installed"] = json!(true);
        item["enabled"] = row["enabled"].clone();
        cards.push(item)
    }
    if cards.is_empty() {
        for row in CATALOG["fallback"].as_array().unwrap() {
            let mut item = card(row, text(&row["name"]), "其他", "");
            item["installed"] = json!(false);
            item["enabled"] = json!(false);
            item["featured"] = json!(row["featured"] == true);
            item["source"] = json!(text(&row["source"]));
            item["path"] = json!("");
            item["skillCount"] = json!(0);
            item["skills"] = json!([]);
            cards.push(item)
        }
    }
    let count = rows
        .iter()
        .map(|v| text(&v["name"]))
        .collect::<HashSet<_>>()
        .len();
    Ok(json!({"ok":true,"items":cards,"installedCount":count}))
}
pub async fn change(db: &Db, i: Input) -> Result {
    if !db.writable() {
        return Err(fail(403, "当前数据库为只读"));
    }
    let enabled = i
        .boolean("enabled")?
        .ok_or_else(|| invalid("body", "enabled", "missing", i.body.clone()))?;
    let name = i.ids["name"].clone();
    let _guard = UPDATES.lock().await;
    let (path, before, after, key) = tokio::task::spawn_blocking(move || -> Result<_> {
        let dir = root()?;
        let path = dir.join("installed_plugins.json");
        let before = config::read(&path)?;
        let mut data = before.clone();
        for (key, entries) in data["plugins"].as_object_mut().into_iter().flatten() {
            let base = key.split('@').next().unwrap_or("");
            for entry in entries.as_array_mut().into_iter().flatten() {
                if !entry.is_object() || !(base == name || entry["displayName"] == name) {
                    continue;
                }
                if !beneath(&dir, Path::new(text(&entry["installPath"]))) {
                    return Err(fail(403, "插件路径不在注册目录内"));
                }
                entry["enabled"] = V::from(enabled);
                let id = base.to_string();
                config::save(&path, &data)?;
                return Ok((path, before, data, id));
            }
        }
        Err(fail(404, "插件未安装"))
    })
    .await
    .map_err(|_| fail(500, "插件状态更新异常"))??;
    let result=db.run(true,move|c|{
   for table in ["skills","mcp_servers"]{
       c.execute(&format!("UPDATE {table} SET is_active=?1,updated_at=CURRENT_TIMESTAMP WHERE source='plugin' AND substr(name,1,length(?2)+1)=?2||':'"),params![enabled,key])?;
   }
   Ok(())
 }).await;
    if let Err(err) = result {
        tokio::task::spawn_blocking(move || {
            if config::read(&path)? == after {
                config::save(&path, &before)
            } else {
                Err(fail(409, "插件设置已变化，请重新核对"))
            }
        })
        .await
        .map_err(|_| fail(503, "插件设置恢复失败"))??;
        return Err(err);
    }
    Ok(json!({"ok":true,"name":i.ids["name"],"enabled":enabled}))
}
