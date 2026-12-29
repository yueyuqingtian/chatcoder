//! Infrastructure adapter: the kernel already owns the enclosing read / IMMEDIATE write transaction.
use crate::{
    browser::{Bookmark, Edit, Reader, Writer},
    store::*,
};
const BOOK: &str = "SELECT id,title,url,folder,favicon_url,sort_order,created_at,updated_at FROM browser_bookmarks";
const HISTORY: &str =
    "SELECT id,title,url,favicon_url,visit_count,last_visited_at FROM browser_history";
const ORDER: &str = "ORDER BY sort_order,id";

pub(crate) const PLUGIN: crate::kernel::SqlDomain = crate::kernel::SqlDomain {
    id: crate::browser::ID,
    routes: crate::browser::ROUTES,
    read: Some(read),
    write: Some(write),
    group: crate::kernel::Group::Interactive,
    read_timeout_ms: None,
};
fn read(c: &Connection, i: &crate::input::Input) -> Result {
    crate::browser::read(c, i)
}
fn write(c: &Connection, i: &crate::input::Input) -> Result {
    crate::browser::write(c, i)
}

impl Reader for Connection {
    fn bookmarks(&self, folder: Option<&str>, q: Option<&str>) -> Result<Vec<V>> {
        rows(
            self,
            &format!(
                "{BOOK} WHERE (?1 IS NULL OR folder=?1) AND (?2 IS NULL OR title LIKE ?2 OR url LIKE ?2 OR folder LIKE ?2) {ORDER}"
            ),
            params![folder, q],
        )
    }
    fn folders(&self) -> Result<Vec<String>> {
        let mut st = self.prepare_cached(
            "SELECT DISTINCT folder FROM browser_bookmarks WHERE folder!='' ORDER BY folder",
        )?;
        Ok(st
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }
    fn export(&self) -> Result<Vec<V>> {
        rows(self, &format!("{BOOK} {ORDER}"), [])
    }
    fn history(&self, q: Option<&str>, limit: i64) -> Result<Vec<V>> {
        rows(
            self,
            &format!(
                "{HISTORY} WHERE ?1 IS NULL OR title LIKE ?1 OR url LIKE ?1 ORDER BY last_visited_at DESC,id DESC LIMIT ?2"
            ),
            params![q, limit],
        )
    }
}
impl Writer for Connection {
    fn bookmark(&self, b: Bookmark<'_>, importing: bool) -> Result<(i64, bool)> {
        let time = now(self)?;
        let existing = self
            .query_row(
                "SELECT id FROM browser_bookmarks WHERE url=? LIMIT 1",
                [b.url],
                |r| r.get::<_, i64>(0),
            )
            .optional()?;
        if let Some(id) = existing {
            if !importing {
                self.execute("UPDATE browser_bookmarks SET title=coalesce(?,title),folder=coalesce(?,folder),favicon_url=coalesce(?,favicon_url),sort_order=coalesce(nullif(?,0),sort_order),updated_at=? WHERE id=?",params![b.title,b.folder.filter(|_| b.keep_empty_folder),b.icon,b.order,time,id])?;
            }
            Ok((id, false))
        } else {
            let name = b
                .title
                .unwrap_or(b.url)
                .chars()
                .take(300)
                .collect::<String>();
            self.execute("INSERT INTO browser_bookmarks(url,title,folder,favicon_url,sort_order,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?6)",params![b.url,name,b.folder.unwrap_or_default(),b.icon,b.order,time])?;
            Ok((self.last_insert_rowid(), true))
        }
    }
    fn saved(&self, id: i64) -> Result {
        single(
            rows(self, &format!("{BOOK} WHERE id=?"), [id])?,
            "书签不存在",
        )
    }
    fn edit(&self, id: i64, b: Edit<'_>) -> Result {
        self.execute("UPDATE browser_bookmarks SET title=coalesce(?,title),url=coalesce(?,url),folder=coalesce(?,folder),favicon_url=nullif(coalesce(?,favicon_url),''),sort_order=coalesce(?,sort_order),updated_at=? WHERE id=?",params![b.title,b.url,b.folder,b.icon,b.order,now(self)?,id])?;
        self.saved(id)
    }
    fn delete_bookmark(&self, id: i64) -> Result<usize> {
        Ok(self.execute("DELETE FROM browser_bookmarks WHERE id=?", [id])?)
    }
    fn delete_visit(&self, id: i64) -> Result<usize> {
        Ok(self.execute("DELETE FROM browser_history WHERE id=?", [id])?)
    }
    fn clear_history(&self, days: Option<i64>) -> Result<usize> {
        Ok(self.execute("DELETE FROM browser_history WHERE ?1 IS NULL OR julianday(last_visited_at)>=julianday('now')-?1",[days])?)
    }
    fn record(&self, url: &str, title: Option<&str>, icon: Option<&str>) -> Result {
        let name = title.unwrap_or(url).chars().take(300).collect::<String>();
        self.execute("INSERT INTO browser_history(url,title,favicon_url,visit_count,last_visited_at) VALUES(?,?,?,1,?) ON CONFLICT(url) DO UPDATE SET title=coalesce(?,title),favicon_url=coalesce(excluded.favicon_url,favicon_url),visit_count=visit_count+1,last_visited_at=excluded.last_visited_at",params![url,name,icon,now(self)?,title])?;
        single(
            rows(self, &format!("{HISTORY} WHERE url=?"), [url])?,
            "历史记录不存在",
        )
    }
}
