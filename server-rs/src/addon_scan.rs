//! Host-selected *exported* configuration only. There is no user-home fallback;
//! the client cannot supply search roots. A scan never launches a connector.
use super::{disk, local, root, skills::title, valid_name};
use crate::{
    input::Input,
    microapps::{blocked, read},
    microvalidate::text,
    store::*,
};
use regex::Regex;
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    io::Read,
    path::{Path, PathBuf},
    sync::LazyLock,
};
static HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^---\s*\n(.*?)\n---\s*\n").unwrap());
const LIMIT: u64 = 1024 * 1024;
fn forbidden() -> Fault {
    fail(403, "仅可读取宿主明确批准的离线导出目录")
}
fn large() -> Fault {
    fail(413, "本机导出资料超过扫描上限")
}
fn catalog(kind: &str) -> Result<(PathBuf, Vec<V>)> {
    let base = root("CHATCODER_ADDON_SCAN_ROOT")?;
    if !base.is_dir() || env::home_dir().as_ref() == Some(&base) {
        return Err(forbidden());
    }
    let config = env::var("CHATCODER_ADDON_SCAN_CATALOG").map_err(|_| forbidden())?;
    let entries = serde_json::from_str::<V>(&config).map_err(|_| forbidden())?;
    let list = entries[kind]
        .as_array()
        .filter(|v| !v.is_empty() && v.len() <= 32)
        .ok_or_else(forbidden)?;
    Ok((base, list.clone()))
}
fn selected(base: &Path, name: &str) -> Result<PathBuf> {
    if name.len() > 1024 || !name.split(['/', '\\']).all(valid_name) {
        return Err(forbidden());
    }
    let mut p = base.to_owned();
    for part in name.split(['/', '\\']) {
        p.push(part)
    }
    if !p.starts_with(base) {
        return Err(forbidden());
    }
    local(&p)?;
    Ok(p)
}

pub(super) async fn connectors() -> Result {
    disk(||{
        let (base,items)=catalog("mcp")?;
        let mut candidates=vec![];
        let mut seen=HashSet::new();
        for item in items{
            let path=selected(&base,text(&item))?;
            if path.extension().is_none_or(|s|!s.eq_ignore_ascii_case("json")){return Err(forbidden())}
            let Some((doc,_))=read(path.parent().ok_or_else(forbidden)?,path.file_name().and_then(|s|s.to_str()).ok_or_else(forbidden)?)else{continue};
            let Some(servers)=doc["mcpServers"].as_object().filter(|m|!m.is_empty()).or_else(||doc["mcp_servers"].as_object())else{continue};
            for (name,spec) in servers{
                if name.is_empty()||name.len()>120||!matches!(text(&spec["type"]),"sse"|"http"){continue}
                if !spec.as_object().is_some_and(|m|m.keys().all(|k|matches!(k.as_str(),"type"|"url"))){continue}
                let url=text(&spec["url"]);
                let Ok(u)=reqwest::Url::parse(url)else{continue};
                if u.scheme()!="http"||!matches!(u.host_str(),Some("127.0.0.1"|"localhost"|"[::1]"))||u.port().is_none()
                    ||u.query().is_some()||u.fragment().is_some()||!u.username().is_empty()||u.password().is_some(){continue}
                if !seen.insert(name.clone()){continue}
                if candidates.len()>=256{return Err(large())}
                candidates.push(json!({"name":name,"transport":"sse","command":null,"args":[],"env":{},"url":url,"source_path":path}))
            }
        }
        Ok(V::Array(candidates))
    }).await
}

struct Skill {
    name: String,
    display: String,
    desc: String,
    src: String,
    path: String,
    content: String,
    trigger: String,
    tools: V,
    tags: V,
    global: bool,
}
fn words(s: &str) -> V {
    json!(
        s.split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
    )
}
fn parse(path: &Path, doc: &str, src: &str, global: bool) -> Result<Skill> {
    let md = path
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("md"));
    let name = if path
        .file_name()
        .is_some_and(|s| s.eq_ignore_ascii_case("skill.md"))
    {
        path.parent().and_then(Path::file_name)
    } else {
        path.file_stem()
    }
    .and_then(|s| s.to_str())
    .ok_or_else(forbidden)?;
    let mut skill = Skill {
        name: name.to_owned(),
        display: title(name),
        desc: String::new(),
        src: src.to_owned(),
        path: path.to_string_lossy().into_owned(),
        content: doc.to_owned(),
        trigger: String::new(),
        tools: json!([]),
        tags: json!([]),
        global,
    };
    let fields = if !md {
        doc
    } else if let Some(header) = HEADER.captures(doc) {
        let body = doc[header.get(0).unwrap().end()..].trim();
        if !body.is_empty() {
            skill.content = body.to_owned()
        }
        header.get(1).unwrap().as_str()
    } else {
        let first = doc.trim().lines().next().unwrap_or("");
        if first.starts_with('#') {
            skill.display = first.trim_start_matches('#').trim().to_owned()
        }
        ""
    };
    for line in fields.lines() {
        let Some((k, value)) = line.split_once(':') else {
            continue;
        };
        let v = value.trim().trim_matches('"').trim_matches('\'');
        match k.trim().to_ascii_lowercase().as_str() {
            "name" | "title" => skill.display = v.to_owned(),
            "display_name" if md => skill.display = v.to_owned(),
            "description" | "desc" => skill.desc = v.to_owned(),
            "trigger" | "when" => skill.trigger = v.to_owned(),
            "tool" | "tools" => skill.tools = words(v),
            "tag" | "tags" => skill.tags = words(v),
            "content" | "instructions" | "body" if !md => skill.content = v.to_owned(),
            _ => {}
        }
    }
    if skill.desc.is_empty() {
        skill.desc = skill.display.clone()
    }
    Ok(skill)
}
fn list(dir: &Path, remaining: &mut usize) -> Result<Vec<PathBuf>> {
    if !dir.is_dir() {
        return Ok(vec![]);
    }
    let mut files = vec![];
    for e in fs::read_dir(dir).map_err(|_| forbidden())? {
        *remaining = remaining.checked_sub(1).ok_or_else(large)?;
        let p = e.map_err(|_| forbidden())?.path();
        if !blocked(&p) {
            files.push(p)
        }
    }
    files.sort();
    let mut order = vec![];
    for ext in ["md", "yaml", "yml"] {
        order.extend(
            files
                .iter()
                .filter(|p| {
                    p.is_file() && p.extension().is_some_and(|s| s.eq_ignore_ascii_case(ext))
                })
                .cloned(),
        );
    }
    for p in files {
        if !p.is_dir()
            || p.file_name()
                .is_none_or(|s| s.to_string_lossy().starts_with('.'))
        {
            continue;
        }
        for file in ["SKILL.md", "skill.md"] {
            let sub = p.join(file);
            if !blocked(&sub) && sub.is_file() {
                order.push(sub);
                break;
            }
        }
    }
    Ok(order)
}
fn scan(i: Input) -> Result<Vec<Skill>> {
    let (base, specs) = catalog("skills")?;
    let workspace = i
        .query
        .get("workspace")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    if workspace.as_ref().is_some_and(|p| !p.starts_with(&base)) {
        return Err(forbidden());
    }
    let mut remaining = 4096usize;
    let mut budget = 8 * LIMIT;
    let mut seen = HashSet::new();
    let mut result = vec![];
    let mut matched = workspace.is_none();
    for spec in specs {
        let source = text(&spec["source"]);
        if !matches!(
            source,
            "claude" | "codex" | "codebuddy" | "qoder" | "trae" | "plugin"
        ) {
            return Err(forbidden());
        }
        let folder = selected(&base, text(&spec["path"]))?;
        let global = spec["workspace"].is_null();
        if !global {
            let declared = selected(&base, text(&spec["workspace"]))?;
            if !folder.starts_with(&declared) {
                return Err(forbidden());
            }
            if workspace.as_ref().is_some_and(|ws| *ws != declared) {
                continue;
            }
            if workspace.is_none() && spec["default"] != true {
                continue;
            }
            matched = true;
        }
        for path in list(&folder, &mut remaining)? {
            local(&path)?;
            let mut bytes = vec![];
            let cap = budget.min(LIMIT);
            fs::File::open(&path)
                .and_then(|f| f.take(cap + 1).read_to_end(&mut bytes))
                .map_err(|_| forbidden())?;
            if bytes.len() as u64 > cap || result.len() >= 512 {
                return Err(large());
            }
            budget -= bytes.len() as u64;
            let Ok(raw) = String::from_utf8(bytes) else {
                continue;
            };
            let doc = raw.replace("\r\n", "\n").replace('\r', "\n");
            let item = parse(&path, &doc, source, global)?;
            if seen.insert(item.name.clone()) {
                result.push(item)
            }
        }
    }
    if !matched {
        return Err(forbidden());
    }
    Ok(result)
}
pub(super) async fn skills(db: &Db, i: Input) -> Result {
    let items = disk(move || scan(i)).await?;
    db.run(true,move|c|{
        let names=json!(items.iter().map(|v|v.name.as_str()).collect::<Vec<_>>()).to_string();
        let mut stmt=c.prepare_cached("SELECT name,id,source,path FROM skills WHERE name IN (SELECT value FROM json_each(?1)) ORDER BY id DESC")?;
        let prior=stmt.query_map([names],|r|Ok((r.get::<_,String>(0)?,(r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,Option<String>>(3)?))))?
            .collect::<rusqlite::Result<HashMap<_,_>>>()?;
        let mut add=c.prepare_cached("INSERT INTO skills(name,display_name,description,source,path,content,[trigger],tools,tags,meta,is_active,auto_load)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,0,0)")?;
        let mut edit=c.prepare_cached("UPDATE skills SET content=?2,display_name=?3,is_active=0,auto_load=0,updated_at=CURRENT_TIMESTAMP
            WHERE id=?1 AND (content IS NOT ?2 OR display_name IS NOT ?3)")?;
        let (mut added,mut updated)=(0,0);
        for item in &items{
            if let Some((id,src,path))=prior.get(&item.name){
                // Never replace a hand-authored item or a contribution from another source.
                if src==&item.src&&path.as_deref()==Some(item.path.as_str()){
                    updated+=edit.execute(params![id,item.content,item.display])?;
                }
            }else{
                added+=add.execute(params![item.name,item.display,item.desc,item.src,item.path,item.content,item.trigger,
                    item.tools.to_string(),item.tags.to_string(),json!({"is_global":item.global}).to_string()])?;
            }
        }
        Ok(json!({"added":added,"updated":updated,"unchanged":items.len()-added-updated,"total_scanned":items.len()}))
    }).await
}
