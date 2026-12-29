//! Explicit local metadata imports. Never copy or evaluate plugin executables.
//! Share the enable/disable lock and publish registry + contributions as one update.
use super::{disk, local, random, root, source, valid_name};
use crate::{
    config,
    input::Input,
    microapps::{blocked, read},
    microvalidate::text,
    plugins,
    store::*,
};
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

const NOT_FOUND: &str = "插件未安装";
const PACKAGE: &str = "该目录不是有效插件：既无 plugin.json，也没有 skills 目录";
const LOCATION: &str = "路径不存在或不是目录";
fn bad() -> Fault {
    fail(400, "仅支持授权目录中的本机声明式插件")
}
fn fs_error(_: std::io::Error) -> Fault {
    fail(503, "本机插件资料读写失败")
}
fn conflict() -> Fault {
    fail(409, "插件已存在或注册表已变化，请先核对")
}
fn name_ok(s: &str) -> bool {
    valid_name(s) && !s.starts_with('.') && !s.contains('@') && s.len() <= 120
}
pub(super) fn plugin_root() -> Result<PathBuf> {
    let approved = root("CHATCODER_ADDON_PLUGIN_ROOT")?;
    let home = std::env::home_dir().ok_or_else(bad)?;
    if approved != home.join(".chatcoder/plugins") || approved != plugins::root()? {
        return Err(bad());
    }
    Ok(approved)
}
fn fallback<'a>(m: &'a V, k: &str, default: &'a str) -> &'a str {
    m[k].as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default)
}
fn manifest(dir: &Path) -> Result<V> {
    for folder in ["", ".qoder-plugin", ".chatcoder-plugin", ".claude-plugin"] {
        let p = dir.join(folder);
        if blocked(&p) {
            return Err(bad());
        }
        if let Some((m, _)) = read(&p, "plugin.json")
            && !text(&m["name"]).trim().is_empty()
        {
            return Ok(m);
        }
    }
    let skills = dir.join("skills");
    if blocked(&skills) || !skills.is_dir() {
        return Err(fail(400, PACKAGE));
    }
    let name = dir.file_name().and_then(|s| s.to_str()).ok_or_else(bad)?;
    Ok(json!({"name":name,"displayName":name}))
}
fn child(folder: &Path, rel: &str) -> Result<PathBuf> {
    let rel = rel.strip_prefix("./").unwrap_or(rel);
    if !rel.split(['/', '\\']).all(valid_name) {
        return Err(bad());
    }
    let path = folder.join(rel);
    local(&path)?;
    Ok(path)
}
struct Doc {
    name: String,
    rel: PathBuf,
    content: String,
    desc: String,
    trigger: Option<String>,
}
fn markdown(path: &Path, dir: &Path, budget: &mut u64) -> Result<Doc> {
    local(path)?;
    let mut raw = vec![];
    let cap = (*budget).min(1024 * 1024);
    fs::File::open(path)
        .and_then(|f| f.take(cap + 1).read_to_end(&mut raw))
        .map_err(fs_error)?;
    if raw.len() as u64 > cap {
        return Err(fail(413, "插件技能文档超出大小限制"));
    }
    *budget -= raw.len() as u64;
    let content = String::from_utf8_lossy(&raw)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let name = if path
        .file_name()
        .is_some_and(|n| n.eq_ignore_ascii_case("skill.md"))
        && path.parent().is_some_and(|d| d.file_name().is_some())
    {
        path.parent().and_then(Path::file_name)
    } else {
        path.file_stem()
    }
    .and_then(|n| n.to_str())
    .ok_or_else(bad)?
    .to_owned();
    let (mut desc, mut trigger) = ("", None);
    let mut start = 0;
    if content.lines().next().is_some_and(|l| l.trim() == "---") {
        for (n, line) in content.lines().take(80).enumerate().skip(1) {
            if line.trim() == "---" {
                start = n + 1;
                break;
            }
            if let Some((key, v)) = line.split_once(':') {
                let v = v.trim().trim_matches(['\'', '"']);
                if !v.is_empty() {
                    match key.trim() {
                        "description" => desc = v,
                        "trigger" => trigger = Some(v.to_owned()),
                        _ => {}
                    }
                }
            }
        }
    }
    if desc.is_empty() {
        desc = content
            .lines()
            .skip(start)
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with("---"))
            .unwrap_or("");
    }
    let rel = path.strip_prefix(dir).map_err(|_| bad())?.to_owned();
    Ok(Doc {
        name,
        rel,
        desc: desc.chars().take(200).collect(),
        trigger,
        content,
    })
}
fn documents(dir: &Path, m: &V) -> Result<Vec<Doc>> {
    let rel = m["skills"]
        .as_str()
        .or_else(|| m["skills"][0].as_str())
        .unwrap_or("skills");
    let mut budget = 8 * 1024 * 1024;
    for key in [rel, "skills"] {
        if key.is_empty() {
            continue;
        }
        let folder = child(dir, key)?;
        if !folder.is_dir() {
            continue;
        }
        let mut docs = vec![];
        for (n, entry) in fs::read_dir(&folder).map_err(fs_error)?.enumerate() {
            if n >= 2048 || docs.len() >= 512 {
                return Err(fail(413, "插件技能目录过大"));
            }
            let p = entry.map_err(fs_error)?.path();
            if blocked(&p) {
                return Err(bad());
            }
            let nested = p.is_dir();
            let path = if nested { p.join("SKILL.md") } else { p };
            if !blocked(&path)
                && path.is_file()
                && path
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("md"))
            {
                let mut doc = markdown(&path, dir, &mut budget)?;
                if !nested {
                    doc.name = path.file_stem().unwrap().to_string_lossy().into_owned()
                }
                docs.push(doc)
            }
        }
        if !docs.is_empty() {
            docs.sort_by(|a, b| a.rel.cmp(&b.rel));
            return Ok(docs);
        }
    }
    Ok(vec![])
}

// Only inert loopback connector declarations without commands, arguments or environment.
struct Connector {
    name: String,
    transport: String,
    url: String,
    source: String,
}
fn connectors(dir: &Path, m: &V) -> Result<Vec<Connector>> {
    let mut found = vec![];
    let mut seen = HashSet::new();
    let mut push = |specs: &V, source: &str| -> Result<()> {
        for (name, spec) in specs.as_object().into_iter().flatten() {
            let name = name.trim();
            if name.is_empty() || !spec.is_object() || !seen.insert(name.to_owned()) {
                continue;
            }
            if !name_ok(name) || found.len() >= 128 {
                return Err(bad());
            }
            let url = text(&spec["url"]).trim();
            if !spec["command"].is_null()
                || !spec["args"].is_null()
                || !spec["env"].is_null()
                || !spec["headers"].is_null()
            {
                return Err(bad());
            }
            if url.is_empty() {
                continue;
            }
            let u = reqwest::Url::parse(url).map_err(|_| bad())?;
            if !matches!(u.scheme(), "http" | "ws")
                || !matches!(u.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))
                || u.port().is_none()
                || u.query().is_some()
                || u.fragment().is_some()
                || !u.username().is_empty()
                || u.password().is_some()
            {
                return Err(bad());
            }
            let transport = match fallback(spec, "type", text(&spec["transport"])) {
                "sse" => "sse",
                "websocket" => "websocket",
                "" | "http" | "streamable_http" => "http",
                _ => return Err(bad()),
            };
            found.push(Connector {
                name: name.to_owned(),
                url: url.to_owned(),
                transport: transport.to_owned(),
                source: source.to_owned(),
            })
        }
        Ok(())
    };
    let decl = &m["mcpServers"];
    if decl.is_object() {
        push(decl, "plugin.json#mcpServers")?
    }
    for rel in [text(decl).trim(), ".mcp.json", "mcp.json"] {
        if rel.is_empty() {
            continue;
        }
        let p = child(dir, rel)?;
        if !p.is_file() {
            continue;
        }
        if p.extension()
            .is_none_or(|ext| !ext.eq_ignore_ascii_case("json"))
        {
            return Err(bad());
        }
        let (data, _) = read(
            p.parent().ok_or_else(bad)?,
            p.file_name().and_then(|s| s.to_str()).ok_or_else(bad)?,
        )
        .ok_or_else(bad)?;
        push(
            if data["mcpServers"].is_object() {
                &data["mcpServers"]
            } else {
                &data
            },
            rel,
        )?
    }
    Ok(found)
}

struct Update {
    name: String,
    market: String,
    registry: PathBuf,
    before: V,
    after: V,
    dest: PathBuf,
    temp: PathBuf,
    install: bool,
    moved: bool,
    saved: bool,
    committed: bool,
    docs: Vec<Doc>,
    links: Vec<Connector>,
}
impl Update {
    fn prepare(i: Input, origin: Option<(String, String)>) -> Result<Self> {
        let dir = plugin_root()?;
        let registry = dir.join("installed_plugins.json");
        let before = config::read(&registry)?;
        let mut after = before.clone();
        after["version"] = json!(2);
        if after["plugins"].is_null() {
            after["plugins"] = json!({})
        }
        let map = after["plugins"].as_object_mut().ok_or_else(conflict)?;
        let install = i.method == "POST";
        let mut docs = vec![];
        let mut links = vec![];
        let mut card = None;
        let (name, market, dest) = if install {
            let src = source(i.required("path")?).map_err(|err| {
                if err.0.as_u16() == 404 {
                    fail(400, LOCATION)
                } else {
                    err
                }
            })?;
            if !src.is_dir() {
                return Err(fail(400, LOCATION));
            }
            if src.starts_with(&dir) || dir.starts_with(&src) {
                return Err(bad());
            }
            let m = manifest(&src)?;
            let name = text(&m["name"]).trim().to_owned();
            let market = fallback(&m, "marketplaceName", "local").to_owned();
            if !name_ok(&name) || !name_ok(&market) {
                return Err(bad());
            }
            let dest = dir.join(&market).join(&name);
            local(&dest)?;
            if dest.exists() || map.keys().any(|k| k.split('@').next() == Some(&name)) {
                return Err(conflict());
            }
            docs = documents(&src, &m)?;
            links = connectors(&src, &m)?;
            let mut metadata = json!({"name":name,"marketplaceName":market,"defaultEnabled":false});
            for key in [
                "displayName",
                "description",
                "descriptionZh",
                "author",
                "category",
                "tags",
                "keywords",
                "version",
                "logo",
                "marketId",
                "skills",
            ] {
                if !m[key].is_null() {
                    metadata[key] = m[key].clone()
                }
            }
            card = Some(metadata);
            map.insert(format!("{name}@{market}"),json!([{
                "enabled":false,"installPath":dest,"version":text(&m["version"]),"source":src,
                "installedAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs,true),
                "displayName":fallback(&m,"displayName",&name),"logo":text(&m["logo"]),"marketId":text(&m["marketId"]),
                "managedBy":"chatcoder-local-catalog"
            }]));
            if let Some((url, revision)) = origin {
                let entry = &mut map
                    .get_mut(&format!("{name}@{market}"))
                    .ok_or_else(conflict)?[0];
                entry["source"] = json!(url);
                entry["sourceRevision"] = json!(revision);
            }
            (name, market, dest)
        } else {
            let name = i.ids["name"].clone();
            let key = map
                .keys()
                .find(|k| k.split('@').next() == Some(&name))
                .cloned()
                .ok_or_else(|| fail(404, NOT_FOUND))?;
            let market = key.split_once('@').ok_or_else(bad)?.1.to_owned();
            if !name_ok(&name) || !name_ok(&market) {
                return Err(bad());
            }
            let dest = dir.join(&market).join(&name);
            local(&dest)?;
            let entries = map.remove(&key).ok_or_else(conflict)?;
            let entry = &entries[0];
            if entries.as_array().is_none_or(|v| v.len() != 1)
                || entry["managedBy"] != "chatcoder-local-catalog"
                || Path::new(text(&entry["installPath"])) != dest
            {
                return Err(fail(403, "仅可删除本机资料库管理的插件"));
            }
            (name, market, dest)
        };
        let temp = dir.join(format!(".stage-{}", random()?));
        let job = Self {
            name,
            market,
            registry,
            before,
            after,
            dest,
            temp,
            install,
            docs,
            links,
            moved: false,
            saved: false,
            committed: false,
        };
        if let Some(card) = card {
            fs::create_dir_all(job.dest.parent().ok_or_else(bad)?).map_err(fs_error)?;
            fs::create_dir(&job.temp).map_err(fs_error)?;
            config::save(&job.temp.join("plugin.json"), &card)?;
            for doc in &job.docs {
                let p = job.temp.join(&doc.rel);
                fs::create_dir_all(p.parent().ok_or_else(bad)?).map_err(fs_error)?;
                fs::write(p, doc.content.as_bytes()).map_err(fs_error)?;
            }
        }
        Ok(job)
    }
    fn register(&self, c: &Connection) -> Result {
        let mut skills = 0;
        for doc in &self.docs {
            let name = format!("{}:{}", self.name, doc.name);
            let path = self.dest.join(&doc.rel);
            let meta = json!({"plugin":self.name,"plugin_dir":self.dest,"skills_root":self.dest.join("skills"),"source_file":path});
            skills+=c.execute("INSERT INTO skills(name,display_name,description,content,source,path,[trigger],is_active,auto_load,meta)
                SELECT ?1,?2,?3,?4,'plugin',?5,?6,0,1,?7 WHERE NOT EXISTS(SELECT 1 FROM skills WHERE name=?1)",
                params![name,doc.name,doc.desc,doc.content.chars().take(20000).collect::<String>(),path.to_string_lossy(),doc.trigger,meta.to_string()])?;
        }
        let mut count = 0;
        for link in &self.links {
            let name = format!("{}:{}", self.name, link.name);
            let meta = json!({"plugin":self.name,"plugin_dir":self.dest,"market":self.market,"source_file":link.source});
            count+=c.execute("INSERT INTO mcp_servers(name,display_name,description,source,transport,url,is_active,meta)
                SELECT ?1,?2,?3,'plugin',?4,?5,0,?6 WHERE NOT EXISTS(SELECT 1 FROM mcp_servers WHERE name=?1)",
                params![name,link.name,format!("由插件「{}」提供，安装后默认未启用",self.name),link.transport,link.url,meta.to_string()])?;
        }
        Ok(
            json!({"ok":true,"name":self.name,"path":self.dest,"skills":skills,"connectorCount":count}),
        )
    }
    fn apply(&mut self, c: &Connection) -> Result {
        if config::read(&self.registry)? != self.before {
            return Err(conflict());
        }
        local(&self.dest)?;
        let result = if self.install {
            if self.dest.exists() {
                return Err(conflict());
            }
            let response = self.register(c)?;
            fs::rename(&self.temp, &self.dest).map_err(fs_error)?;
            self.moved = true;
            response
        } else {
            for table in ["skills", "mcp_servers"] {
                c.execute(&format!("DELETE FROM {table} WHERE source='plugin' AND substr(name,1,length(?1)+1)=?1||':' AND json_valid(meta) AND json_extract(meta,'$.plugin')=?1 AND json_extract(meta,'$.plugin_dir')=?2"),
                    params![self.name,self.dest.to_string_lossy()])?;
            }
            if self.dest.exists() {
                fs::rename(&self.dest, &self.temp).map_err(fs_error)?;
                self.moved = true;
            }
            json!({"ok":true,"name":self.name})
        };
        config::save(&self.registry, &self.after)?;
        self.saved = true;
        Ok(result)
    }
}
impl Drop for Update {
    fn drop(&mut self) {
        if !self.committed {
            if self.saved && config::read(&self.registry).is_ok_and(|v| v == self.after) {
                let _ = config::save(&self.registry, &self.before);
            }
            if self.moved {
                let (from, to) = if self.install {
                    (&self.dest, &self.temp)
                } else {
                    (&self.temp, &self.dest)
                };
                if !to.exists() && local(from).is_ok() && local(to).is_ok() {
                    let _ = fs::rename(from, to);
                }
            }
        }
        if ((self.install && !self.committed) || (!self.install && self.committed && self.moved))
            && local(&self.temp).is_ok()
        {
            let _ = fs::remove_dir_all(&self.temp);
        }
    }
}
pub(super) async fn change(db: Db, i: Input) -> Result {
    update(db, i, None).await
}
pub(super) async fn from_git(db: Db, i: Input, url: String, revision: String) -> Result {
    update(db, i, Some((url, revision))).await
}
async fn update(db: Db, i: Input, origin: Option<(String, String)>) -> Result {
    // If the HTTP caller disconnects, still finish the DB commit or compensate the files.
    tokio::spawn(async move {
        let _lock = tokio::time::timeout(Duration::from_secs(3), plugins::UPDATES.lock())
            .await
            .map_err(|_| fail(503, "插件注册表繁忙"))?;
        let mut update = disk(move || Update::prepare(i, origin)).await?;
        let (mut update, reply) = db
            .run(true, move |c| {
                let reply = update.apply(c)?;
                Ok((update, reply))
            })
            .await?;
        update.committed = true;
        tokio::task::spawn_blocking(move || drop(update))
            .await
            .map_err(|_| fail(503, "插件暂存目录整理中断"))?;
        Ok(reply)
    })
    .await
    .map_err(|_| fail(503, "插件资料更新中断"))?
}
