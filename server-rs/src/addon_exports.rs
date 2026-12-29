//! Two strictly local operations: a single selected Markdown skill from a synced
//! repository and the session's deterministic project-memory Markdown export.
use super::{disk, local, random, root};
use crate::{
    input::{Input, invalid},
    microapps::blocked,
    store::*,
};
use regex::Regex;
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};
static HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^---\s*\n(.*?)\n---\s*\n").unwrap());
const ABSENT: &str = "技能不存在";
const UNSYNCED: &str = "仓库未同步";
const DOC_BUDGET: u64 = 1024 * 1024;
const MEMORY_BUDGET: usize = 8 * 1024 * 1024;

fn pair<T>(first: Result<T>, second: Result<T>) -> Result<(T, T)> {
    match (first, second) {
        (Ok(a), Ok(b)) => Ok((a, b)),
        (Err(mut a), Err(b)) => {
            if let (Some(xs), Some(ys)) = (a.1["detail"].as_array_mut(), b.1["detail"].as_array()) {
                xs.extend_from_slice(ys)
            }
            Err(a)
        }
        (Err(e), _) | (_, Err(e)) => Err(e),
    }
}

struct RepoSkill {
    path: String,
    display: String,
    description: String,
    content: String,
    trigger: String,
}
fn metadata(doc: &str, name: &str, rel: &Path) -> RepoSkill {
    let mut display = None;
    let mut description = None;
    let mut trigger = String::new();
    let mut content = doc.trim();
    if let Some(meta) = HEADER.captures(doc) {
        content = doc[meta.get(0).unwrap().end()..].trim();
        for line in meta[1].lines() {
            let Some((key, value)) = line.split_once(':') else {
                continue;
            };
            let v = value.trim().trim_matches(['\'', '"']);
            match key.trim().to_ascii_lowercase().as_str() {
                "name" => display = Some(v.to_owned()),
                "description" => description = Some(v.to_owned()),
                "trigger" => trigger = v.to_owned(),
                _ => {}
            }
        }
    }
    RepoSkill {
        path: rel.to_string_lossy().replace('\\', "/"),
        display: display
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| name.to_owned()),
        description: description.unwrap_or_else(|| {
            content
                .chars()
                .take(120)
                .collect::<String>()
                .replace('\n', " ")
        }),
        content: content.to_owned(),
        trigger,
    }
}

pub(super) fn card(doc: &str, name: &str, path: &Path) -> V {
    let entry = metadata(doc, name, path);
    json!({"name":name,"display_name":entry.display,"description":entry.description,"path":entry.path,
        "content":entry.content,"trigger":entry.trigger,"tools":[]})
}
fn selected(id: &str, name: &str) -> Result<RepoSkill> {
    if id.len() != 12 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(fail(404, UNSYNCED));
    }
    let base = root("CHATCODER_SKILL_REPO_DIR")?.join(id);
    local(&base)?;
    if !base.is_dir() {
        return Err(fail(404, UNSYNCED));
    }
    let folder = base.join("skills");
    local(&folder)?;
    let nested = folder.is_dir();
    let dir = if nested { &folder } else { &base };
    let mut direct = vec![];
    let mut folders = vec![];
    for (index, entry) in fs::read_dir(dir)
        .map_err(|_| fail(404, UNSYNCED))?
        .enumerate()
    {
        if index >= 4096 {
            return Err(fail(413, "仓库目录条目超限"));
        }
        let path = entry.map_err(|_| fail(404, ABSENT))?.path();
        if blocked(&path) {
            continue;
        }
        if path.is_file()
            && path
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("md"))
        {
            let n = if path
                .file_name()
                .is_some_and(|s| s.eq_ignore_ascii_case("skill.md"))
            {
                dir.file_name()
            } else {
                path.file_stem()
            };
            if n.and_then(|s| s.to_str()) == Some(name) {
                direct.push(path)
            }
        } else if nested && path.is_dir() && path.file_name().and_then(|s| s.to_str()) == Some(name)
        {
            for filename in ["SKILL.md", "skill.md"] {
                let p = path.join(filename);
                if !blocked(&p) && p.is_file() {
                    folders.push(p);
                    break;
                }
            }
        }
    }
    for path in direct.into_iter().chain(folders) {
        local(&path)?;
        let mut bytes = vec![];
        fs::File::open(&path)
            .and_then(|file| file.take(DOC_BUDGET + 1).read_to_end(&mut bytes))
            .map_err(|_| fail(404, ABSENT))?;
        if bytes.len() as u64 > DOC_BUDGET {
            return Err(fail(413, "仓库技能超过 1MB"));
        }
        let doc = String::from_utf8_lossy(&bytes)
            .replace("\r\n", "\n")
            .replace('\r', "\n");
        if !doc.trim().is_empty() {
            return Ok(metadata(
                &doc,
                name,
                path.strip_prefix(&base).map_err(|_| fail(404, ABSENT))?,
            ));
        }
    }
    Err(fail(404, ABSENT))
}
pub(super) async fn repo(db: &Db, i: Input) -> Result {
    let (id, name) = pair(i.required("repo_id"), i.required("skill_name"))?;
    let (id, name) = (id.to_owned(), name.to_owned());
    let (skill, name) = disk(move || Ok((selected(&id, &name)?, name))).await?;
    db.run(true,move|c|{
        let added=c.execute("INSERT INTO skills(name,display_name,description,content,source,path,[trigger],tools,tags,is_active,auto_load,meta)
            SELECT ?1,?2,?3,?4,'repo',?5,?6,'[]','null',1,1,'null' WHERE NOT EXISTS(SELECT 1 FROM skills WHERE name=?1)",
            params![name,skill.display,skill.description,skill.content,skill.path,skill.trigger])?;
        if added==0{return Err(fail(400,format!("技能 {name} 已存在")))}
        Ok(json!({"ok":true,"id":c.last_insert_rowid()}))
    }).await
}

fn summary(c: &Connection, session: i64, project: i64) -> Result<(String, Option<String>)> {
    let mut stmt = c.prepare_cached(
        "SELECT kind,scope,text FROM memory_entries WHERE session_id=?1 AND candidate=0
        ORDER BY usage_count DESC,generated_at DESC LIMIT 500",
    )?;
    let mut rows = stmt.query([session])?;
    let mut sections: Vec<(String, Vec<String>)> = vec![];
    let mut keys = HashMap::new();
    let mut budget = MEMORY_BUDGET;
    while let Some(row) = rows.next()? {
        let kind = row.get::<_, String>(0)?;
        let scope = row.get::<_, String>(1)?;
        let content = row.get::<_, String>(2)?;
        budget = budget
            .checked_sub(content.len() + kind.len() + scope.len() + 16)
            .ok_or_else(|| fail(413, "项目记忆过大"))?;
        let label = match kind.as_str() {
            "fact" => "Facts",
            "convention" => "Conventions",
            "pitfall" => "Pitfalls",
            "decision" => "Decisions",
            _ => &kind,
        };
        let suffix = match scope.as_str() {
            "global" => "（全局）",
            "project" => "（项目）",
            _ => "",
        };
        let title = format!("## {label}{suffix}");
        let idx = *keys.entry(title.clone()).or_insert_with(|| {
            sections.push((title, vec![]));
            sections.len() - 1
        });
        sections[idx].1.push(format!("- {content}"));
    }
    if sections.is_empty() {
        return Ok((String::new(), None));
    }
    let mut lines = vec!["# Project Memory".to_owned(), String::new()];
    for (title, items) in sections {
        lines.push(title);
        lines.extend(items);
        lines.push(String::new())
    }
    let path = c
        .query_row("SELECT path FROM projects WHERE id=?1", [project], |r| {
            r.get::<_, String>(0)
        })
        .optional()?;
    if path.is_some()
        && !c.query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND project_id=?2)",
            [session, project],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(fail(403, "会话与目标项目不匹配"));
    }
    Ok((lines.join("\n"), path))
}

fn publish(workspace: &Path, content: &str) -> Result<PathBuf> {
    if std::env::var_os("CHATCODER_MEMORY_WORKSPACE_ROOT").is_some() {
        let approved = root("CHATCODER_MEMORY_WORKSPACE_ROOT")?;
        if !workspace.starts_with(&approved) {
            return Err(fail(403, "仅允许写入宿主授权的项目目录"));
        }
    } else if std::env::var_os("CHATCODER_DESKTOP_INTERACTIVE").as_deref()
        != Some(std::ffi::OsStr::new("1"))
        || !workspace.is_absolute()
        || workspace.parent().is_none()
    {
        return Err(fail(403, "仅允许写入宿主授权的项目目录"));
    }
    let dir = workspace.join(".chatcoder").join("memory");
    let path = dir.join("MEMORY.md");
    local(&path)?;
    if !workspace.is_dir() {
        return Err(fail(404, "项目目录不存在"));
    }
    let io = |_| fail(503, "写入项目记忆失败");
    fs::create_dir_all(&dir).map_err(io)?;
    let tmp = dir.join(format!(".memory-{}.tmp", random()?));
    let mut file = fs::File::create_new(&tmp).map_err(io)?;
    let data = if cfg!(windows) {
        content.replace('\n', "\r\n")
    } else {
        content.to_owned()
    };
    let flushed = file
        .write_all(data.as_bytes())
        .and_then(|_| file.sync_all());
    drop(file);
    if flushed.and_then(|_| fs::rename(&tmp, &path)).is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(fail(503, "写入项目记忆失败，原文件未更改"));
    }
    Ok(path)
}

pub(super) async fn memory(db: &Db, i: Input) -> Result {
    let number = |k: &str| {
        i.int(k)?
            .ok_or_else(|| invalid("query", k, "missing", V::Null))
    };
    let (session, project) = pair(number("session_id"), number("project_id"))?;
    let (doc, workspace) = db.run(false, move |c| summary(c, session, project)).await?;
    let entries = doc.lines().count();
    let file = match workspace {
        Some(s) => json!(disk(move || publish(Path::new(&s), &doc)).await?),
        None => json!(""),
    };
    Ok(json!({"ok":true,"path":file,"entries":entries}))
}
