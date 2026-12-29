//! 扩展中心只读取清单和文件大小。不读入口脚本、不跟随链接、不启动服务或运行方法。
use crate::{input::Input, microvalidate::*, store::*};
use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
};
static READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
static ADMISSION: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
const MANIFEST: usize = 512 * 1024;

// Preserve the per-file compatibility cutoff, but also bound a whole request.
// Keep the version enumeration and file-tree quotas separate: a narrow search
// need not walk (or charge) assets which cannot occur in the response.
struct Budget {
    entries: usize,
    files: usize,
    bytes: usize,
    values: usize,
    encoded: usize,
}
fn over() -> Fault {
    fail(413, "微应用清单总量过大，请缩小库或按应用 ID 查看")
}
impl Budget {
    fn new() -> Self {
        Self {
            entries: 32768,
            files: 100000,
            bytes: 32 << 20,
            values: 500000,
            encoded: 32 << 20,
        }
    }
    fn retain(&mut self, v: &V) -> Result<()> {
        struct Counter<'a>(&'a mut usize);
        impl std::io::Write for Counter<'_> {
            fn write(&mut self, s: &[u8]) -> std::io::Result<usize> {
                *self.0 = self
                    .0
                    .checked_sub(s.len())
                    .ok_or_else(|| std::io::Error::other("limit"))?;
                Ok(s.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        serde_json::to_writer(Counter(&mut self.encoded), v).map_err(|_| over())
    }
}
pub fn blocked(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|m| linked(&m))
}
fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}
fn safe(p: &Path) -> bool {
    p.symlink_metadata()
        .is_ok_and(|m| !linked(&m) && m.is_dir())
}
fn plain(p: &Path) -> bool {
    p.symlink_metadata()
        .is_ok_and(|m| !linked(&m) && m.is_file())
}
fn dirs(root: &Path, budget: &mut Budget) -> Result<Vec<PathBuf>> {
    if !safe(root) {
        return Ok(vec![]);
    }
    let mut dirs = vec![];
    for item in fs::read_dir(root).map_err(|_| fail(500, "无法列出微应用库"))? {
        budget.entries = budget.entries.checked_sub(1).ok_or_else(over)?;
        let Ok(item) = item else { continue };
        if !item.file_name().to_string_lossy().starts_with('.')
            && item.metadata().is_ok_and(|m| !linked(&m) && m.is_dir())
        {
            if dirs.len() >= 1024 {
                return Err(fail(413, "微应用目录过大"));
            }
            dirs.push(item.path())
        }
    }
    dirs.sort();
    Ok(dirs)
}
fn scrub(v: &mut V, left: &mut usize) -> Result<bool> {
    *left = left.checked_sub(1).ok_or_else(over)?;
    let mut changed = false;
    match v {
        V::Array(a) => {
            for item in a {
                changed |= scrub(item, left)?
            }
        }
        V::Object(m) => {
            for (k, val) in m {
                let key = k.to_lowercase().replace(['_', '-'], "");
                if [
                    "env",
                    "environment",
                    "args",
                    "headers",
                    "authorization",
                    "cookie",
                    "password",
                    "apikey",
                    "accesskey",
                    "privatekey",
                    "secret",
                    "token",
                ]
                .iter()
                .any(|name| key.ends_with(name))
                {
                    *val = json!("[redacted]");
                    changed = true
                } else if matches!(key.as_str(), "url" | "devurl")
                    && val
                        .as_str()
                        .is_some_and(|s| s.contains('@') || s.contains('?') || s.contains('#'))
                {
                    let origin = val
                        .as_str()
                        .and_then(|s| reqwest::Url::parse(s).ok())
                        .map(|u| u.origin().ascii_serialization())
                        .unwrap_or_default();
                    *val = json!(origin);
                    changed = true
                } else {
                    changed |= scrub(val, left)?;
                }
            }
        }
        _ => {}
    };
    Ok(changed)
}
pub(crate) fn read(dir: &Path, name: &str) -> Option<(V, String)> {
    bounded_read(dir, name, true, &mut Budget::new())
        .ok()
        .flatten()
}
fn bounded_read(
    dir: &Path,
    name: &str,
    detail: bool,
    b: &mut Budget,
) -> Result<Option<(V, String)>> {
    let file = dir.join(name);
    if !safe(dir) {
        return Ok(None);
    }
    let Ok(meta) = file.symlink_metadata() else {
        return Ok(None);
    };
    if linked(&meta) || !meta.is_file() || meta.len() > MANIFEST as u64 {
        return Ok(None);
    }
    let Ok(f) = fs::File::open(file) else {
        return Ok(None);
    };
    let limit = b.bytes.min(MANIFEST) + 1;
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(limit));
    let status = f.take(limit as u64).read_to_end(&mut bytes);
    b.bytes = b.bytes.checked_sub(bytes.len()).ok_or_else(over)?;
    if status.is_err() || bytes.len() > MANIFEST {
        return Ok(None);
    }
    let Ok(content) = String::from_utf8(bytes) else {
        return Ok(None);
    };
    let Ok(mut m) = serde_json::from_str::<V>(&content) else {
        return Ok(None);
    };
    if !m.is_object() {
        return Ok(None);
    }
    let changed = scrub(&mut m, &mut b.values)?;
    let src = if !detail {
        String::new()
    } else if changed {
        m.to_string()
    } else if content.contains("\r\n") {
        content.replace("\r\n", "\n")
    } else {
        content
    };
    Ok(Some((m, src)))
}
fn origin(dir: &Path, b: &mut Budget) -> Result {
    let mut data = bounded_read(dir, ".origin.json", false, b)?
        .map(|(m, _)| m)
        .unwrap_or_else(|| json!({}));
    if data.get("source").is_none() {
        data["source"] = json!("local")
    }
    Ok(data)
}
fn size(root: &Path, left: &mut usize) -> Result<u64> {
    let mut total = 0u64;
    let mut todo = vec![root.to_owned()];
    while let Some(p) = todo.pop() {
        if !safe(&p) {
            continue;
        }
        let Ok(items) = fs::read_dir(p) else { continue };
        for entry in items {
            *left = left
                .checked_sub(1)
                .ok_or_else(|| fail(413, "微应用文件过多"))?;
            let Ok(entry) = entry else { continue };
            // DirEntry metadata doesn't follow links. Windows reuses enumeration
            // attributes here; a queued subdirectory is checked again on entry.
            let Ok(m) = entry.metadata() else { continue };
            if linked(&m) {
                continue;
            }
            if m.is_dir() {
                todo.push(entry.path())
            } else if m.is_file() {
                total = total.saturating_add(m.len())
            }
        }
    }
    Ok(total)
}
fn name(path: &Path) -> &str {
    path.file_name()
        .and_then(|k| k.to_str())
        .unwrap_or_default()
}
fn methods(v: &V, external: bool) -> Vec<&str> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let s = if external && m.is_string() {
                text(m)
            } else {
                text(&m["name"])
            };
            (!s.is_empty()).then_some(s)
        })
        .collect()
}
fn inspect_ext(
    root: &Path,
    key: &str,
    detail: bool,
    check: bool,
    b: &mut Budget,
) -> Result<Option<V>> {
    let dir = root.join(key);
    let Some((m, src)) = bounded_read(&dir, "microapp.json", detail && !check, b)? else {
        return Ok(None);
    };
    let issues = external(&m, key);
    let version = text(&m["version"]);
    if check {
        return Ok(Some(
            json!({"ok":issues.is_empty(),"microappId":key,"version":version,"path":dir,"issues":issues}),
        ));
    }
    if !detail && !issues.is_empty() {
        return Ok(None);
    }
    let has = m["server"].is_object();
    let mut result = json!({"id":key,"name":text(&m["name"]),"version":version,"description":text(&m["description"]),
 "frontendUrl":text(&m["frontend"]["url"]),"hasServer":has,"autostart":has&&m["server"]["autostart"]!=false,
 "methods":methods(&m["capabilities"]["methods"],true),"path":dir,"problems":issues});
    if detail {
        result["microappId"] = json!(key);
        result["manifest"] = m;
        result["manifestText"] = V::from(src);
        result["ok"] = V::from(issues.is_empty());
    }
    Ok(Some(result))
}
fn matches_query(key: &str, m: &V, query: &str) -> bool {
    query.is_empty()
        || [key, text(&m["name"]), text(&m["description"])]
            .iter()
            .any(|s| s.to_lowercase().contains(query))
}
fn inspect(
    root: &Path,
    key: &str,
    detail: bool,
    check: bool,
    b: &mut Budget,
    query: &str,
) -> Result<Option<V>> {
    let folder = root.join(key);
    let mut versions = dirs(&folder, b)?;
    versions.retain(|p| VERSION.is_match(name(p)));
    versions.sort_by_cached_key(|p| {
        let s = name(p);
        (
            s.split(['+', '-'])
                .next()
                .unwrap_or("")
                .split('.')
                .map(|v| v.parse::<u64>().unwrap_or(u64::MAX))
                .collect::<Vec<_>>(),
            s.to_owned(),
        )
    });
    let Some(latest) = versions.last() else {
        return Ok(None);
    };
    if check {
        let errors = match bounded_read(latest, "manifest.json", false, b)? {
            Some((m, _)) => internal(&m, key, latest),
            None if !plain(&latest.join("manifest.json")) => vec![format!(
                "缺少 manifest.json：{}",
                latest.join("manifest.json").display()
            )],
            None => vec!["manifest.json 存在但无法解析为 JSON 对象".into()],
        };
        return Ok(Some(
            json!({"ok":errors.is_empty(),"appId":key,"version":name(latest),"path":latest,"issues":errors}),
        ));
    }
    let mut active = None;
    for p in versions.iter().rev() {
        if let Some(v) = bounded_read(p, "manifest.json", detail, b)? {
            active = Some((p, v));
            break;
        }
    }
    let Some((dir, (m, src))) = active else {
        return Ok(None);
    };
    if !detail && !matches_query(key, &m, query) {
        return Ok(None);
    }
    let mut total = 0;
    let mut history = vec![];
    let mut selected = None;
    for p in &versions {
        let bytes = size(p, &mut b.files)?;
        total += bytes;
        if detail {
            let file = p.join("manifest.json");
            let mut row =
                json!({"version":name(p),"path":p,"sizeBytes":bytes,"hasManifest":plain(&file)});
            row["origin"] = origin(p, b)?;
            if p == dir {
                selected = Some(row["origin"].clone())
            }
            history.push(row)
        }
    }
    let permissions = m["permissions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(V::as_str)
        .collect::<Vec<_>>();
    let vendors = m["runtime"]["vendors"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v.is_object())
        .map(|v| json!({"name":text(&v["name"]),"version":text(&v["version"])}))
        .collect::<Vec<_>>();
    let mut entry = json!({"appId":key,"name":text(&m["name"]),"version":name(dir),"description":text(&m["description"]),"methods":methods(&m["methods"],false),
 "perms":permissions,"vendors":vendors,"installedVersions":versions.iter().map(|d|name(d)).collect::<Vec<_>>(),"sizeBytes":total,"path":dir});
    entry["origin"] = match selected {
        Some(value) => value,
        None => origin(dir, b)?,
    };
    if detail {
        entry["appDir"] = json!(folder);
        entry["versions"] = V::Array(history);
        entry["manifest"] = m;
        entry["manifestText"] = V::from(src);
    }
    Ok(Some(entry))
}
fn run(i: Input) -> Result {
    let ext = i.route.starts_with("/api/microapps-ext");
    let root = env::var_os(if ext {
        "CHATCODER_MICROAPP_EXT_ROOT"
    } else {
        "CHATCODER_MICROAPP_ROOT"
    })
    .map(PathBuf::from)
    .or_else(|| {
        env::home_dir().map(|p| {
            p.join(".chatcoder")
                .join(if ext { "microapps-ext" } else { "microapps" })
        })
    })
    .filter(|p| p.is_absolute() && p.parent().is_some() && !blocked(p))
    .ok_or_else(|| fail(409, "微应用库不可用"))?;
    let mut budget = Budget::new();
    let check = i.method == "POST";
    let id = if ext { "microappId" } else { "appId" };
    if let Some(key) = i.ids.get(id) {
        let key = key.trim();
        if !IDENT.is_match(key) {
            return Err(fail(400, format!("{id} 非法：'{key}'（须匹配 {ID}）")));
        }
        let item = if ext {
            inspect_ext(&root, key, true, check, &mut budget)?
        } else {
            inspect(&root, key, true, check, &mut budget, "")?
        }
        .ok_or_else(|| {
            fail(
                404,
                format!(
                    "未安装{}微应用：{key}（库根 {}）",
                    if ext { "外置" } else { "" },
                    root.display()
                ),
            )
        })?;
        budget.retain(&item)?;
        return Ok(item);
    }
    let query = i
        .query
        .get("q")
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    let mut apps = vec![];
    for dir in dirs(&root, &mut budget)? {
        let key = name(&dir);
        if !IDENT.is_match(key) {
            continue;
        }
        let item = if ext {
            inspect_ext(&root, key, false, false, &mut budget)?
        } else {
            inspect(&root, key, false, false, &mut budget, &query)?
        };
        if let Some(entry) = item {
            budget.retain(&entry)?;
            if !apps.is_empty() {
                budget.encoded = budget.encoded.checked_sub(1).ok_or_else(over)?
            }
            apps.push(entry)
        }
    }
    let mut result = json!({"apps":[],"count":apps.len(),"root":root});
    budget.retain(&result)?;
    result["apps"] = V::Array(apps);
    Ok(result)
}
pub async fn handle(i: Input) -> Result {
    let busy = || fail(503, "微应用目录繁忙");
    let waiting = ADMISSION.try_acquire().map_err(|_| busy())?;
    let permit = tokio::time::timeout(std::time::Duration::from_millis(1800), READS.acquire())
        .await
        .map_err(|_| busy())?
        .map_err(|_| busy())?;
    tokio::task::spawn_blocking(move || {
        let _admission = waiting;
        let _permit = permit;
        run(i)
    })
    .await
    .map_err(|_| fail(500, "微应用检查中断"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limit_uses_final_escaped_utf8_bytes() {
        let mut b = Budget::new();
        let row = json!({"id":"名称","text":"\n\t\u{0}\\\""});
        b.encoded = serde_json::to_vec(&row).unwrap().len();
        b.retain(&row).unwrap();
        assert_eq!(b.encoded, 0);
        assert_eq!(b.retain(&row).unwrap_err().0.as_u16(), 413);
    }
    #[test]
    fn declared_node_cap_is_cumulative() {
        let mut left = 4;
        let mut first = json!({"one":[false]});
        assert!(!scrub(&mut first, &mut left).unwrap());
        assert_eq!(left, 1);
        assert_eq!(
            scrub(&mut json!({"two":2}), &mut left)
                .unwrap_err()
                .0
                .as_u16(),
            413
        )
    }
    #[test]
    fn narrow_query_uses_selected_metadata_only() {
        let item = json!({"name":"名称","description":"Paper Book","runtime":{"name":"Other"}});
        for q in ["demo", "名", "paper", "book", ""] {
            assert!(matches_query("demo", &item, q))
        }
        assert!(!matches_query("demo", &item, "other"))
    }
}
