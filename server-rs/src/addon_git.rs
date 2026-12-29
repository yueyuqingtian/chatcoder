//! plan-20261216-91：Git 导入不直接覆盖工作目录。远程读取、审阅声明、
//! 复核配置、刊入本机目录互相分开。原配置发生变化或用户编辑过缓存即拒绝覆盖。
use super::{disk, exports, extras, local, random, root};
use crate::{App, input::Input, store::*, worktree_guard as guard};
use std::{
    collections::{BTreeSet, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};
use tokio::sync::Semaphore;
#[path = "addon_git_fetch.rs"]
mod fetch;
use fetch::{Files, Scratch, changed, unsupported};
static IMPORTS: Semaphore = Semaphore::const_new(1);
const MARK: &str = ".chatcoder-git.json";

fn digest(data: &[u8]) -> String {
    use std::fmt::Write;
    ring::digest::digest(&ring::digest::SHA256, data)
        .as_ref()
        .iter()
        .fold(String::new(), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
}
fn hashes(files: &Files) -> V {
    let mut out = json!({});
    for (path, data) in files {
        out[path.as_str()] = json!(digest(data))
    }
    out
}
fn choose(mut all: Files) -> Files {
    let nested = all.keys().any(|p| p.starts_with("skills/"));
    all.retain(|path, _| {
        let mut parts = path.split('/');
        let Some(first) = parts.next() else {
            return false;
        };
        if !nested {
            return parts.next().is_none();
        }
        if first != "skills" {
            return false;
        }
        let Some(second) = parts.next() else {
            return false;
        };
        match parts.next() {
            None => second.to_ascii_lowercase().ends_with(".md"),
            Some(file) => file.eq_ignore_ascii_case("SKILL.md") && parts.next().is_none(),
        }
    });
    all
}
fn cards(id: &str, files: &Files) -> Result<Vec<V>> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    // 一级文档优先，与旧版按名字去重的顺序一致。
    for directories in [false, true] {
        for (rel, bytes) in files {
            if (rel.matches('/').count() == 2) != directories {
                continue;
            }
            let path = Path::new(rel);
            let name = if path
                .file_name()
                .is_some_and(|x| x.eq_ignore_ascii_case("SKILL.md"))
            {
                path.parent()
                    .and_then(Path::file_name)
                    .and_then(|v| v.to_str())
                    .unwrap_or(id)
            } else {
                path.file_stem()
                    .and_then(|v| v.to_str())
                    .ok_or_else(unsupported)?
            };
            let text = std::str::from_utf8(bytes)
                .map_err(|_| unsupported())?
                .replace("\r\n", "\n")
                .replace('\r', "\n");
            if text.trim().is_empty() || !seen.insert(name) {
                continue;
            }
            out.push(exports::card(&text, name, path));
        }
    }
    Ok(out)
}
fn missing(p: &Path) -> bool {
    p.symlink_metadata()
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}
fn contents(
    base: &Path,
    folder: &Path,
    files: &mut Files,
    budget: &mut usize,
    dirs: &mut BTreeSet<String>,
) -> Result<()> {
    if !guard::local(folder, true) {
        return Err(changed());
    }
    for entry in fs::read_dir(folder).map_err(|_| changed())? {
        let path = entry.map_err(|_| changed())?.path();
        let rel = path
            .strip_prefix(base)
            .map_err(|_| changed())?
            .to_str()
            .ok_or_else(changed)?
            .replace('\\', "/");
        if rel.matches('/').count() > 2 || files.len() > 512 || dirs.len() > 513 {
            return Err(changed());
        }
        local(&path)?;
        if guard::local(&path, true) {
            dirs.insert(rel);
            contents(base, &path, files, budget, dirs)?;
        } else {
            if !guard::local(&path, false) {
                return Err(changed());
            }
            let mut bytes = Vec::new();
            fs::File::open(&path)
                .and_then(|f| f.take((1 << 20) + 1).read_to_end(&mut bytes))
                .map_err(|_| changed())?;
            if bytes.len() > 1 << 20 || bytes.len() > *budget {
                return Err(changed());
            }
            *budget -= bytes.len();
            files.insert(rel, bytes);
        }
    }
    Ok(())
}
fn owned(dir: &Path, id: &str, url: &str) -> Result<V> {
    let mut files = Files::new();
    let mut dirs = BTreeSet::new();
    let mut budget = fetch::LIMIT + (1 << 20);
    contents(dir, dir, &mut files, &mut budget, &mut dirs)?;
    let manifest: V =
        serde_json::from_slice(&files.remove(MARK).ok_or_else(changed)?).map_err(|_| changed())?;
    let expected_dirs: BTreeSet<_> = files
        .keys()
        .flat_map(|p| p.match_indices('/').map(|(n, _)| p[..n].to_owned()))
        .collect();
    if expected_dirs != dirs
        || manifest["owner"] != "chatcoder-skill-snapshot-v1"
        || manifest["id"] != id
        || manifest["url"] != url
        || manifest["files"] != hashes(&files)
    {
        return Err(changed());
    }
    Ok(manifest)
}
struct Prepared {
    stage: Scratch,
    revision: String,
    catalog: Vec<V>,
    target: PathBuf,
    manifest: V,
}
impl Prepared {
    fn new(id: &str, url: &str, revision: String, files: Files) -> Result<Self> {
        let base = root("CHATCODER_SKILL_REPO_DIR")?;
        let stage = Scratch::new(&base)?;
        let target = base.join(id);
        local(&target)?;
        let mut docs = choose(files);
        let catalog = cards(id, &docs)?;
        let manifest = json!({"owner":"chatcoder-skill-snapshot-v1","id":id,"url":url,
            "revision":revision,"files":hashes(&docs)});
        docs.insert(MARK.to_owned(), manifest.to_string().into_bytes());
        fetch::materialize(&stage.path, &docs)?;
        if owned(&stage.path, id, url)? != manifest {
            return Err(changed());
        }
        Ok(Self {
            stage,
            revision,
            catalog,
            target,
            manifest,
        })
    }
    fn publish(mut self, mut repo: V) -> Result {
        let id = repo["id"].as_str().ok_or_else(changed)?;
        let url = repo["url"].as_str().ok_or_else(changed)?;
        if self.manifest["id"] != id
            || self.manifest["url"] != url
            || self.manifest["revision"] != self.revision
        {
            return Err(changed());
        }
        let base = self.target.parent().ok_or_else(changed)?;
        if !guard::local(base, true) || !guard::local(&self.stage.path, true) {
            return Err(changed());
        }
        let current = if missing(&self.target) {
            None
        } else {
            Some(owned(&self.target, id, url)?)
        };
        if current.as_ref() != Some(&self.manifest) {
            let old = base.join(format!(".retained-{id}-{}", random()?));
            if !missing(&old) {
                return Err(changed());
            }
            if current.is_some() {
                fs::rename(&self.target, &old).map_err(|_| changed())?;
            }
            let mut install = || -> Result<()> {
                if !missing(&self.target) || owned(&self.stage.path, id, url)? != self.manifest {
                    return Err(changed());
                }
                if let Some(before) = current.as_ref()
                    && owned(&old, id, url)? != *before
                {
                    return Err(changed());
                }
                fs::rename(&self.stage.path, &self.target).map_err(|_| changed())?;
                self.stage.disarm();
                Ok(())
            };
            if let Err(err) = install() {
                if current.is_some() && missing(&self.target) && guard::local(&old, true) {
                    let _ = fs::rename(&old, &self.target);
                }
                return Err(err);
            }
        }
        repo["synced"] = json!(true);
        repo["skill_count"] = json!(self.catalog.len());
        Ok(json!({"repo":repo,"skills":self.catalog}))
    }
}

async fn sync(app: &App, i: Input) -> Result {
    let id = i
        .ids
        .get("repo_id")
        .filter(|id| id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        .cloned()
        .ok_or_else(|| fail(404, "仓库不存在"))?;
    let record = app.settings.with_repo(id.clone(), Ok).await?;
    let url = record["url"].as_str().ok_or_else(changed)?.to_owned();
    let (revision, files) = fetch::fetch(&url, false).await?;
    let item = id.clone();
    let prepared = disk(move || Prepared::new(&item, &url, revision, files)).await?;
    app.settings
        .with_repo(id, move |current| {
            if current != record {
                return Err(changed());
            }
            prepared.publish(current)
        })
        .await
}

async fn plugin(app: &App, mut i: Input) -> Result {
    let url = i.required("repo_url")?.to_owned();
    if i.body.get("market").is_some() {
        i.required("market")?;
    }
    let (revision, files) = fetch::fetch(&url, true).await?;
    let stage = disk(move || {
        for (key, value) in &files {
            if key == "plugin.json" || key.ends_with("/plugin.json") {
                let config: V = serde_json::from_slice(value).map_err(|_| unsupported())?;
                if config["name"].as_str().is_none_or(str::is_empty)
                    || [
                        "hooks",
                        "commands",
                        "scripts",
                        "executable",
                        "entry",
                        "main",
                        "agents",
                    ]
                    .iter()
                    .any(|field| !config[*field].is_null())
                {
                    return Err(unsupported());
                }
            }
        }
        let dir = Scratch::new(&root("CHATCODER_ADDON_SOURCE_ROOT")?)?;
        fetch::materialize(&dir.path, &files)?;
        Ok(dir)
    })
    .await?;
    i.body = json!({"path":stage.path});
    let reply = extras::from_git(app.db.clone(), i, url, revision).await;
    disk(move || {
        drop(stage);
        Ok(())
    })
    .await?;
    reply
}
pub(super) async fn handle(app: &App, i: Input) -> Result {
    let permit = IMPORTS
        .try_acquire()
        .map_err(|_| fail(409, "已有 Git 资料导入正在进行"))?;
    let app = app.clone();
    tokio::spawn(async move {
        let _permit = permit;
        let reply = if i.route == "/api/plugins/install-git" {
            plugin(&app, i).await
        } else {
            sync(&app, i).await
        };
        app.disk.clear();
        reply
    })
    .await
    .map_err(|_| changed())?
}
