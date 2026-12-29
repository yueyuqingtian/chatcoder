//! 只列目录元数据，不启动系统程序；搜索限于明确登记的项目根的邻近目录以及用户常用位置。
use crate::{
    files::plain,
    input::{Input, invalid},
    microapps::blocked,
    store::*,
};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

fn entry(path: &Path) -> V {
    let text = plain(path);
    let label = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| text.trim_end_matches(['\\', '/']).to_owned());
    json!({"path":text,"name":if label.is_empty(){&text}else{&label}})
}
fn places() -> Vec<V> {
    let Some(root) = std::env::home_dir() else {
        return vec![];
    };
    [
        ("主目录", ""),
        ("桌面", "Desktop"),
        ("文档", "Documents"),
        ("下载", "Downloads"),
    ]
    .into_iter()
    .filter_map(|(n, p)| {
        let dir = if p.is_empty() {
            root.clone()
        } else {
            root.join(p)
        };
        dir.is_dir().then(|| json!({"name":n,"path":dir}))
    })
    .collect()
}
#[cfg(windows)]
fn roots() -> Vec<V> {
    // 仅查询逻辑盘位掩码，避免逐个打开移动盘或等待网络盘响应。
    let drives = unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() };
    (0..26u8)
        .filter(|i| drives & (1 << i) != 0)
        .map(|i| {
            let key = format!("{}:", char::from(b'A' + i));
            json!({"name":key,"path":format!("{key}\\")})
        })
        .collect()
}
#[cfg(not(windows))]
fn roots() -> Vec<V> {
    vec![json!({"name":"/","path":"/"})]
}
fn directory(path: &Path, all: bool) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if !all
        && (name.starts_with(['.', '$'])
            || cfg!(windows)
                && matches!(
                    name.to_lowercase().as_str(),
                    "system volume information"
                        | "recovery"
                        | "config.msi"
                        | "documents and settings"
                ))
    {
        return false;
    }
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 || !all && meta.file_attributes() & 2 != 0 {
            return false;
        }
    }
    meta.is_dir() && !meta.is_symlink()
}
fn browse(i: Input) -> Result {
    let all = i.flag("show_hidden")?;
    let raw = i.query.get("path").map(|v| v.trim()).unwrap_or("");
    if raw.is_empty() {
        return Ok(
            json!({"path":"","parent":null,"crumbs":[],"entries":roots(),"places":places(),"truncated":false}),
        );
    }
    let path = if raw == "~" {
        std::env::home_dir().ok_or_else(|| fail(400, "路径无效"))?
    } else if cfg!(windows)
        && raw.len() == 2
        && raw.ends_with(':')
        && raw.as_bytes()[0].is_ascii_alphabetic()
    {
        PathBuf::from(format!("{raw}\\"))
    } else {
        PathBuf::from(raw)
    };
    if !path.is_absolute() || raw.starts_with("\\\\") || raw.starts_with("//") || raw.contains('\0')
    {
        return Err(fail(400, "路径无效"));
    }
    if blocked(&path) || !path.is_dir() {
        return Err(fail(404, "目录不存在或不可访问"));
    }
    let normalized = path.canonicalize().map_err(|_| fail(400, "路径无效"))?;
    let root = PathBuf::from(plain(&normalized));
    let mut names = std::collections::BTreeMap::new();
    let mut count = 0usize;
    for child in fs::read_dir(&root)
        .map_err(|_| fail(403, "没有权限读取该目录"))?
        .flatten()
    {
        let p = child.path();
        if !directory(&p, all) {
            continue;
        }
        count += 1;
        names.insert(
            (child.file_name().to_string_lossy().to_lowercase(), count),
            p,
        );
        if names.len() > 1000 {
            names.pop_last();
        }
    }
    let mut crumbs = root.ancestors().map(entry).collect::<Vec<_>>();
    crumbs.reverse();
    let children = names.values().map(|p| entry(p)).collect::<Vec<_>>();
    Ok(
        json!({"path":plain(&root),"parent":root.parent().map(plain).unwrap_or_default(),"crumbs":crumbs,"entries":children,"places":[],"truncated":count>1000}),
    )
}
fn resolve(i: &Input, projects: Vec<String>) -> Result {
    let key = i
        .query
        .get("name")
        .ok_or_else(|| invalid("query", "name", "missing", V::Null))?
        .trim()
        .trim_matches(['\\', '/']);
    if matches!(key, "" | "." | "..")
        || key.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|', '\0'])
    {
        return Ok(json!({"candidates":[]}));
    }
    let wanted: HashSet<_> = i
        .query
        .get("children")
        .map(String::as_str)
        .unwrap_or("")
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let mut roots = projects
        .iter()
        .filter_map(|path| Path::new(path).parent().map(Path::to_owned))
        .collect::<Vec<_>>();
    if let Some(home) = std::env::home_dir() {
        roots.push(home.clone());
        for p in [
            "Desktop",
            "Documents",
            "Downloads",
            "source",
            "work",
            "code",
            "projects",
            "dev",
        ] {
            roots.push(home.join(p))
        }
    }
    let mut matches = HashMap::new();
    let mut tried = HashSet::new();
    let until = Instant::now() + Duration::from_millis(2500);
    let mut seen = 0;
    let mut check = |base: &Path| {
        let path = base.join(key);
        if directory(&path, true) {
            matches.entry(plain(&path).to_lowercase()).or_insert(path);
        }
    };
    for base in roots {
        if Instant::now() >= until || seen >= 8000 {
            break;
        }
        if !base.is_absolute() || blocked(&base) || !tried.insert(plain(&base).to_lowercase()) {
            continue;
        }
        check(&base);
        if let Ok(entries) = fs::read_dir(base) {
            for child in entries.flatten() {
                if Instant::now() >= until || seen >= 8000 {
                    break;
                }
                seen += 1;
                if child.file_name() != "node_modules" && directory(&child.path(), false) {
                    check(&child.path())
                }
            }
        }
    }
    let mut result = vec![];
    for (raw, path) in matches {
        if Instant::now() >= until {
            break;
        }
        let score = if wanted.is_empty() {
            1.0
        } else {
            let have = fs::read_dir(&path)
                .into_iter()
                .flatten()
                .flatten()
                .take(8000)
                .map(|v| v.file_name().to_string_lossy().to_lowercase())
                .collect::<HashSet<_>>();
            wanted.intersection(&have).count() as f64 / wanted.len() as f64
        };
        if score >= 0.6 {
            result.push((score, raw, path))
        }
    }
    result.sort_by(|l, r| {
        r.0.total_cmp(&l.0)
            .then_with(|| (l.1.chars().count(), &l.1).cmp(&(r.1.chars().count(), &r.1)))
    });
    let out=result.into_iter().take(5).map(|(score,_,p)|json!({"name":key,"path":p,"score":(score*100.0).round_ties_even()/100.0})).collect::<Vec<_>>();
    Ok(json!({"candidates":out}))
}
pub async fn handle(db: &Db, i: Input) -> Result {
    let permit = SLOTS.try_acquire().map_err(|_| fail(503, "目录服务繁忙"))?;
    let search = i.route.ends_with("resolve-dir");
    let roots = if search {
        db.run(false, |c| {
            Ok(
                c.prepare("SELECT path FROM projects ORDER BY pinned DESC,updated_at DESC")?
                    .query_map([], |r| r.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?,
            )
        })
        .await?
    } else {
        vec![]
    };
    tokio::task::spawn_blocking(move || {
        let _guard = permit;
        if search {
            resolve(&i, roots)
        } else {
            browse(i)
        }
    })
    .await
    .map_err(|_| fail(500, "目录查询中断"))?
}
