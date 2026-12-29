//! App-owned bookmarks and visit metadata. No WebView, filesystem, SQL or network capabilities.
use crate::{
    input::{Input, invalid},
    store::{Fault, Result, V, fail, json},
};

#[path = "browser_input.rs"]
mod form;

const BOOK: &str = "/api/browser/bookmarks";
const BOOK_ID: &str = "/api/browser/bookmarks/{bookmark_id}";
const EXPORT: &str = "/api/browser/bookmarks/export";
const IMPORT: &str = "/api/browser/bookmarks/import";
const HISTORY: &str = "/api/browser/history";
const HISTORY_ID: &str = "/api/browser/history/{history_id}";
pub(crate) const ID: &str = "browser_metadata";
pub(crate) const ROUTES: crate::kernel::Routes = &[
    ("GET POST", BOOK),
    ("PATCH DELETE", BOOK_ID),
    ("GET", EXPORT),
    ("POST", IMPORT),
    ("GET POST DELETE", HISTORY),
    ("DELETE", HISTORY_ID),
];

pub(crate) trait Reader {
    fn bookmarks(&self, folder: Option<&str>, query: Option<&str>) -> Result<Vec<V>>;
    fn folders(&self) -> Result<Vec<String>>;
    fn export(&self) -> Result<Vec<V>>;
    fn history(&self, query: Option<&str>, limit: i64) -> Result<Vec<V>>;
}
pub(crate) struct Bookmark<'a> {
    pub url: &'a str,
    pub title: Option<&'a str>,
    pub folder: Option<&'a str>,
    pub keep_empty_folder: bool,
    pub icon: Option<&'a str>,
    pub order: i64,
}
pub(crate) struct Edit<'a> {
    pub title: Option<&'a str>,
    pub url: Option<&'a str>,
    pub folder: Option<&'a str>,
    pub icon: Option<&'a str>,
    pub order: Option<i64>,
}
pub(crate) trait Writer {
    fn bookmark(&self, b: Bookmark<'_>, importing: bool) -> Result<(i64, bool)>;
    fn saved(&self, id: i64) -> Result;
    fn edit(&self, id: i64, change: Edit<'_>) -> Result;
    fn delete_bookmark(&self, id: i64) -> Result<usize>;
    fn delete_visit(&self, id: i64) -> Result<usize>;
    fn clear_history(&self, days: Option<i64>) -> Result<usize>;
    fn record(&self, url: &str, title: Option<&str>, icon: Option<&str>) -> Result;
}
fn valid(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https")
        && !host.contains('@')
        && host
            .parse::<axum::http::uri::Authority>()
            .is_ok_and(|v| !v.host().is_empty())
}
fn address() -> Fault {
    fail(400, "请输入有效的 HTTP 或 HTTPS 书签地址")
}
fn value<'a>(b: &'a V, key: &str, max: usize) -> Result<Option<&'a str>> {
    if b[key].is_null() {
        return Ok(None);
    }
    let s = b[key]
        .as_str()
        .ok_or_else(|| invalid("body", key, "string_type", b[key].clone()))?;
    if s.chars().count() > max {
        return Err(fail(422, format!("{key} 超过最大长度 {max}")));
    }
    Ok(Some(s.trim()))
}

pub(crate) fn read(repo: &dyn Reader, i: &Input) -> Result {
    let q = i.query.get("q").map(|s| format!("%{}%", s.trim()));
    match (i.method.as_str(), i.route) {
        ("GET", HISTORY) => {
            let limit = i
                .int("limit")?
                .filter(|n| *n != 0)
                .unwrap_or(50)
                .clamp(1, 500);
            let items = repo.history(q.as_deref(), limit)?;
            Ok(json!({"total":items.len(), "items":items}))
        }
        ("GET", BOOK) => {
            let items = repo.bookmarks(i.query.get("folder").map(|s| s.trim()), q.as_deref())?;
            Ok(json!({"total":items.len(), "items":items, "folders":repo.folders()?}))
        }
        ("GET", EXPORT) => Ok(json!({"version":1, "items":repo.export()?})),
        _ => Err(fail(405, "Method Not Allowed")),
    }
}
fn save(repo: &dyn Writer, b: &V) -> Result {
    let (id, created) = repo.bookmark(form::parse(b, false)?, false)?;
    Ok(json!({"item":repo.saved(id)?, "created":created}))
}
fn import(repo: &dyn Writer, i: &Input) -> Result {
    let list = i.body["items"]
        .as_array()
        .ok_or_else(|| fail(422, "请选择书签列表"))?;
    if list.len() > 2000 {
        return Err(fail(422, "最多一次导入 2000 条书签"));
    }
    // 先校验每行再去重：即使后面有相同 URL 的合法行，前面的坏字段也不能静默吞掉。
    let mut entries: Vec<Bookmark<'_>> = Vec::with_capacity(list.len());
    let mut positions = std::collections::HashMap::new();
    for raw in list {
        let item = form::parse(raw, true)?;
        if let Some(&index) = positions.get(item.url) {
            entries[index] = item;
        } else {
            positions.insert(item.url, entries.len());
            entries.push(item);
        }
    }
    let mut n = 0;
    for item in entries {
        if repo.bookmark(item, true)?.1 { n += 1 }
    }
    Ok(json!({"imported":n}))
}

pub(crate) fn write(repo: &dyn Writer, i: &Input) -> Result {
    let b = &i.body;
    match (i.method.as_str(), i.route) {
        ("POST", BOOK) => save(repo, b),
        ("POST", IMPORT) => import(repo, i),
        ("POST", HISTORY) => {
            let url = value(b, "url", 2000)?.unwrap_or_default();
            if !valid(url) {
                return Ok(json!({"ok":true,"ignored":true,"item":null}));
            }
            let title = value(b, "title", 300)?.filter(|s| !s.is_empty());
            let icon = value(b, "favicon_url", 2000)?.filter(|s| !s.is_empty());
            Ok(json!({"ok":true,"ignored":false,"item":repo.record(url,title,icon)?}))
        }
        ("PATCH", BOOK_ID) => {
            let id = i.id("bookmark_id")?;
            let title = value(b, "title", 300)?;
            if title == Some("") {
                return Err(fail(400, "书签标题不能为空"));
            }
            let url = value(b, "url", 2000)?;
            if url.is_some_and(|s| !valid(s)) {
                return Err(address());
            }
            Ok(
                json!({"item":repo.edit(id, Edit {title, url, folder:value(b,"folder",120)?,
                icon:value(b,"favicon_url",2000)?, order:i.number("sort_order")?})?}),
            )
        }
        ("DELETE", HISTORY) => {
            Ok(json!({"ok":true, "deleted":repo.clear_history(i.inclusive("days",1,365)?)?}))
        }
        ("DELETE", BOOK_ID) => {
            if repo.delete_bookmark(i.id("bookmark_id")?)? == 0 {
                return Err(fail(404, "书签不存在"));
            }
            Ok(json!({"ok":true}))
        }
        ("DELETE", HISTORY_ID) => {
            if repo.delete_visit(i.id("history_id")?)? == 0 {
                return Err(fail(404, "历史记录不存在"));
            }
            Ok(json!({"ok":true}))
        }
        _ => Err(fail(405, "Method Not Allowed")),
    }
}
