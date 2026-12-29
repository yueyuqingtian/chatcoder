//! Explicitly selected Markdown only. Never scan IDE profiles or execute skill text.
use super::{disk, local, source};
use crate::{
    input::{Input, invalid},
    microapps::blocked,
    store::*,
};
use regex::Regex;
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::LazyLock,
};
const LIMIT: u64 = 1024 * 1024;
static HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^---\s*\n(.*?)\n---\s*\n").unwrap());

pub(super) fn title(value: &str) -> String {
    let mut start = true;
    let mut word = String::new();
    for ch in value.replace(['_', '-'], " ").chars() {
        if start {
            word.extend(ch.to_uppercase())
        } else {
            word.extend(ch.to_lowercase())
        }
        start = !ch.is_lowercase() && !ch.is_uppercase()
    }
    word
}

pub(super) struct Skill {
    pub name: String,
    pub display: String,
    pub description: String,
    pub trigger: Option<String>,
    pub tools: Option<String>,
    pub auto: bool,
    pub path: String,
    pub content: Option<String>,
}
pub(super) fn parse(path: &Path, raw: &str, link: bool) -> Skill {
    let name = if path
        .file_name()
        .is_some_and(|n| n.eq_ignore_ascii_case("skill.md"))
    {
        path.parent().and_then(Path::file_name)
    } else {
        path.file_stem()
    }
    .unwrap_or_default()
    .to_string_lossy()
    .into_owned();
    let mut item = Skill {
        name,
        display: String::new(),
        description: String::new(),
        auto: true,
        trigger: None,
        tools: None,
        path: path.to_string_lossy().into_owned(),
        content: None,
    };
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut content = normalized.trim();
    if let Some(meta) = HEADER.captures(&normalized) {
        content = normalized[meta.get(0).unwrap().end()..].trim();
        for row in meta[1].lines() {
            let Some((key, v)) = row.split_once(':') else {
                continue;
            };
            let value = v.trim().trim_matches(['\'', '"']);
            if value.is_empty() {
                continue;
            }
            match key.trim().to_ascii_lowercase().as_str() {
                "description" | "desc" => item.description = value.to_owned(),
                "trigger" | "when" => item.trigger = Some(value.to_owned()),
                "name" | "title" | "display_name" => item.display = value.to_owned(),
                "tools" | "tool" => {
                    item.tools = Some(
                        json!(
                            value
                                .split(',')
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .collect::<Vec<_>>()
                        )
                        .to_string(),
                    )
                }
                "auto_load" | "autoload" => {
                    item.auto = matches!(
                        value.to_ascii_lowercase().as_str(),
                        "true" | "1" | "yes" | "on"
                    )
                }
                _ => {}
            }
        }
    }
    if item.display.is_empty() {
        let first = content.lines().next().unwrap_or("").trim();
        if first.starts_with('#') {
            item.display = first.trim_start_matches('#').trim().to_owned()
        }
        if item.display.is_empty() {
            item.display = title(&item.name)
        }
    }
    if !link {
        item.content = Some(content.to_owned())
    }
    item
}
fn markdown(p: &Path) -> bool {
    p.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"))
}
fn files(dir: &Path) -> Result<Vec<PathBuf>> {
    if dir.is_file() {
        if !markdown(dir) {
            return Err(fail(400, "仅支持 .md 文件"));
        }
        return Ok(vec![dir.to_owned()]);
    }
    let main = dir.join("SKILL.md");
    if !blocked(&main) && main.is_file() {
        return Ok(vec![main]);
    }
    let mut direct = vec![];
    let mut nested = vec![];
    let bad = || fail(400, "无法列出技能目录");
    for (n, entry) in fs::read_dir(dir).map_err(|_| bad())?.enumerate() {
        if n >= 4096 {
            return Err(fail(413, "技能目录过大"));
        }
        let p = entry.map_err(|_| bad())?.path();
        if blocked(&p) {
            continue;
        }
        if p.is_file() && markdown(&p) {
            direct.push(p)
        } else if p.is_dir() {
            let child = p.join("SKILL.md");
            if !blocked(&child) && child.is_file() {
                nested.push(child)
            }
        }
    }
    direct.extend(nested);
    if direct.is_empty() {
        return Err(fail(400, "该目录下未发现技能（需含 SKILL.md 或 *.md）"));
    }
    Ok(direct)
}
fn load(name: &str, link: bool) -> Result<Vec<Skill>> {
    let mut left = 8 * LIMIT;
    let mut results = vec![];
    for path in files(&source(name)?)? {
        local(&path)?;
        let mut raw = vec![];
        let limit = left.min(LIMIT);
        fs::File::open(&path)
            .and_then(|f| f.take(limit + 1).read_to_end(&mut raw))
            .map_err(|_| fail(400, "技能文件读取失败"))?;
        if raw.len() as u64 > limit || results.len() >= 512 {
            return Err(fail(413, "单个技能上限 1MB；每批最多 512 个技能、8MB"));
        }
        left -= raw.len() as u64;
        results.push(parse(&path, &String::from_utf8_lossy(&raw), link))
    }
    Ok(results)
}

pub(super) async fn import(db: &Db, i: Input) -> Result {
    let path = i.required("path")?.to_owned();
    let link = match i.body.get("mode") {
        None => false,
        Some(v) => {
            v.as_str()
                .ok_or_else(|| invalid("body", "mode", "string_type", v.clone()))?
                == "link"
        }
    };
    let items = disk(move || load(&path, link)).await?;
    db.run(true,move|c|{
        let mut imported=vec![];
        let mut skipped=vec![];
        let mut add=c.prepare_cached("INSERT INTO skills(name,display_name,description,source,path,content,[trigger],tools,tags,is_active,auto_load,meta)
            SELECT ?1,?2,?3,'local',?4,?5,?6,COALESCE(?7,'null'),'null',1,?8,'null'
            WHERE NOT EXISTS(SELECT 1 FROM skills WHERE name=?1)")?;
        for item in items{
            if add.execute(params![item.name,item.display,item.description,item.path,item.content,item.trigger,item.tools,item.auto])?==0{
                skipped.push(item.name)
            }else{imported.push(item.name)}
        }
        Ok(json!({"ok":true,"imported":imported,"skipped":skipped,"count":imported.len()}))
    }).await
}
