//! 技能和 MCP 配置。摘要只选可展示列，不加载内容/命令/环境。文件与握手在 SQL 事务外。
use crate::{App, input::Input, store::*};
#[path = "catalog_limits.rs"]
mod limits;
use limits::*;
const BASE: &str = r#"id,name,display_name,description,source,is_active AS "is_active#bool""#;
const SKILL: &str = r#"path,content,[trigger],tools AS "tools#json",tags AS "tags#json",
    auto_load AS "auto_load#bool",meta AS "meta#json""#;
const SERVER: &str = r#"transport,command,args AS "args#json",env AS "env#json",url,
    tools AS "tools#json",meta AS "meta#json""#;

fn fields(mcp: bool, summary: bool) -> (&'static str, &'static str) {
    match (mcp, summary) {
        (true, true) => ("mcp_servers", "transport"),
        (true, false) => ("mcp_servers", SERVER),
        (false, true) => ("skills", r#"auto_load AS "auto_load#bool""#),
        (false, false) => ("skills", SKILL),
    }
}
fn get(c: &Connection, mcp: bool, id: i64) -> Result {
    let (table, extra) = fields(mcp, false);
    let available=if mcp{crate::extensions::AVAILABLE_MCP_ROW}else{"1"};
    single(
        rows(
            c,
            &format!("SELECT {BASE},{extra} FROM {table} WHERE id=? AND {available}"),
            [id],
        )?,
        if mcp {
            "mcp server not found"
        } else {
            "skill not found"
        },
    )
}
// Keep only SQLite scalars and one contiguous text arena while the read lane is
// leased. Encoding, JSON validation and linked Markdown I/O happen *after* commit.
#[derive(Clone, Copy)]
enum Cell {
    Null,
    Int(i64),
    Real(f64),
    Text { offset: usize, len: usize },
}
impl Cell {
    fn bytes(self, arena: &[u8]) -> Option<&[u8]> {
        if let Self::Text { offset, len } = self {
            Some(&arena[offset..offset + len])
        } else {
            None
        }
    }
}
struct Column {
    key: Vec<u8>,
    boolean: bool,
    json: bool,
}
struct Batch {
    columns: Vec<Column>,
    cells: Vec<Cell>,
    arena: Vec<u8>,
    content_path: Option<(usize, usize)>,
    has_links: bool,
}
impl Batch {
    fn read(c: &Connection, sql: &str, args: impl rusqlite::Params) -> Result<Self> {
        use rusqlite::types::ValueRef;
        let mut statement = c.prepare_cached(sql)?;
        let mut columns = Vec::with_capacity(statement.column_count());
        let (mut content, mut path) = (None, None);
        for (ix, name) in statement.column_names().enumerate() {
            let (name, kind) = name.split_once('#').unwrap_or((name, ""));
            if name == "content" {
                content = Some(ix)
            }
            if name == "path" {
                path = Some(ix)
            }
            let mut key = serde_json::to_vec(name).map_err(encode_error)?;
            key.push(b':');
            columns.push(Column {
                key,
                boolean: kind == "bool",
                json: kind == "json",
            });
        }
        let mut batch = Self {
            columns,
            cells: Vec::new(),
            arena: Vec::new(),
            content_path: content.zip(path),
            has_links: false,
        };
        let mut query = statement.query(args)?;
        let mut links = 0;
        while let Some(row) = query.next()? {
            let first = batch.cells.len();
            if first / batch.columns.len() >= MAX_ROWS {
                return Err(large());
            }
            reserve(
                &mut batch.cells,
                batch.columns.len(),
                MAX_BATCH - batch.arena.capacity(),
            )?;
            let start = batch.arena.len();
            for n in 0..batch.columns.len() {
                let field = match row.get_ref(n)? {
                    ValueRef::Null => Cell::Null,
                    ValueRef::Integer(v) => Cell::Int(v),
                    ValueRef::Real(v) => Cell::Real(v),
                    ValueRef::Text(raw) => {
                        let offset = batch.arena.len();
                        if raw.len() > MAX_ROW - (offset - start)
                            || batch.columns[n].json && raw.len() > MAX_META
                        {
                            return Err(large());
                        }
                        reserve(
                            &mut batch.arena,
                            raw.len(),
                            MAX_BATCH - batch.cells.capacity() * size_of::<Cell>(),
                        )?;
                        batch.arena.extend_from_slice(raw);
                        Cell::Text {
                            offset,
                            len: raw.len(),
                        }
                    }
                    ValueRef::Blob(_) => return Err(fail(500, "响应不支持二进制字段")),
                };
                batch.cells.push(field)
            }
            if let Some((body, file)) = batch.content_path
                && matches!(batch.cells[first+file],Cell::Text{len,..} if len>0)
                && !matches!(batch.cells[first+body],Cell::Text{len,..} if len>0)
            {
                links += 1;
                if links > MAX_LINKS {
                    return Err(large());
                }
                batch.has_links = true;
            }
        }
        Ok(batch)
    }
    fn output(self) -> Result<Vec<u8>> {
        let names: usize = self.columns.iter().map(|c| c.key.len() + 1).sum();
        let rows = self.cells.chunks_exact(self.columns.len());
        let mut output =
            Body::new(2 + self.arena.len() + (names + 4) * rows.len() + self.cells.len() * 3)?;
        let mut budget = MAX_LINKED;
        let mut probes = MAX_PROBES;
        output.put(b"[")?;
        for (n, row) in rows.enumerate() {
            if n != 0 {
                output.put(b",")?
            }
            output.put(b"{")?;
            for (i, (&cell, col)) in row.iter().zip(&self.columns).enumerate() {
                if i != 0 {
                    output.put(b",")?
                }
                output.put(&col.key)?;
                let data = cell.bytes(&self.arena);
                if self.has_links
                    && let Some((body, path)) = self.content_path
                    && i == body
                    && data.is_none_or(|s| s.is_empty())
                    && let Some(raw) = row[path].bytes(&self.arena).filter(|raw| raw.len() <= 4096)
                    && let Some(text) =
                        linked(&String::from_utf8_lossy(raw), &mut budget, &mut probes)?
                {
                    serde_json::to_writer(&mut output, &text).map_err(encode_error)?;
                    continue;
                }
                match cell {
                    Cell::Null => output.put(b"null")?,
                    Cell::Int(v) if col.boolean => {
                        output.put(if v == 0 { b"false" } else { b"true" })?
                    }
                    Cell::Int(v) => serde_json::to_writer(&mut output, &v).map_err(encode_error)?,
                    Cell::Real(v) => {
                        serde_json::to_writer(&mut output, &v).map_err(encode_error)?
                    }
                    Cell::Text { .. } => {
                        let raw = data.expect("text span");
                        if col.json {
                            if matches!(raw, b"[]" | b"{}" | b"null") {
                                output.put(raw)?
                            } else {
                                bound_json(raw)?;
                                let parsed: V = serde_json::from_slice(raw)
                                    .map_err(|_| fail(500, "历史记录格式异常"))?;
                                serde_json::to_writer(&mut output, &parsed).map_err(encode_error)?
                            }
                        } else {
                            serde_json::to_writer(&mut output, &String::from_utf8_lossy(raw))
                                .map_err(encode_error)?
                        }
                    }
                }
            }
            output.put(b"}")?
        }
        output.put(b"]")?;
        Ok(output.finish())
    }
}
fn listing(
    c: &Connection,
    mcp: bool,
    summary: bool,
    source: Option<String>,
    id: Option<i64>,
) -> Result<Batch> {
    let (table, extra) = fields(mcp, summary);
    let icon = if summary {
        r#",CASE WHEN json_type(meta,'$.market_icon_url')='text' THEN json_object('market_icon_url',json_extract(meta,'$.market_icon_url')) END AS "meta#json""#
    } else {
        ""
    };
    let source = source.filter(|s| !s.is_empty());
    let projection = format!("SELECT {BASE},{extra}{icon} FROM {table}");
    let available=if mcp{crate::extensions::AVAILABLE_MCP_ROW}else{"1"};
    if let Some(id) = id {
        Batch::read(
            c,
            &format!("{projection} WHERE id=?1 AND (?2 IS NULL OR source=?2) AND {available}"),
            params![id, source],
        )
    } else if let Some(source) = source {
        Batch::read(
            c,
            &format!("{projection} WHERE source=?1 AND {available} ORDER BY source,name"),
            [source],
        )
    } else {
        Batch::read(c, &format!("{projection} WHERE {available} ORDER BY source,name"), [])
    }
}
fn string_list<'a>(i: &'a Input, key: &str) -> Result<Option<&'a V>> {
    match &i.body[key] {
        V::Null => Ok(None),
        V::Array(vals) if vals.iter().all(V::is_string) => Ok(Some(&i.body[key])),
        _ => Err(fail(422, format!("{key} 应为字符串列表"))),
    }
}
fn save(c: &Connection, i: &Input, mcp: bool) -> Result {
    if i.method == "DELETE" {
        let id = i.id(if mcp { "server_id" } else { "skill_id" })?;
        let check = get(c, mcp, id)?;
        if mcp && check["source"] == "builtin" {
            return Err(fail(400, "内置连接器不支持删除"));
        }
        let (table, _) = fields(mcp, false);
        c.execute(&format!("DELETE FROM {table} WHERE id=?"), [id])?;
        return Ok(json!({"ok":true}));
    }
    let desc = i.text("description")?;
    let display = i.text("display_name")?;
    let active = i.boolean("is_active")?;
    let env = match &i.body["env"] {
        V::Null => None,
        V::Object(map) if map.values().all(V::is_string) => Some(&i.body["env"]),
        _ => return Err(fail(422, "env 应为字符串键值对")),
    };
    let id = if i.method == "POST" {
        let name = i.body["name"]
            .as_str()
            .ok_or_else(|| crate::input::invalid("body", "name", "missing", json!({})))?;
        let display = display.filter(|s| !s.is_empty()).unwrap_or(name);
        let source = i.text("source")?.unwrap_or("manual");
        if mcp {
            if crate::extensions::retired_builtin(source,name){return Err(fail(410,"内置调试连接器已下线"));}
            c.execute("INSERT INTO mcp_servers(name,display_name,description,source,transport,command,args,env,url,is_active,path)
          VALUES(?,?,?,?,?,?,coalesce(?,'[]'),?,?,?,?)",params![name,display,desc,source,i.text("transport")?.unwrap_or("stdio"),
          i.text("command")?.map(str::trim).filter(|s|!s.is_empty()),string_list(i,"args")?,env,i.text("url")?,active.unwrap_or(true),i.text("path")?])?;
        } else {
            c.execute("INSERT INTO skills(name,display_name,description,source,content,[trigger],tools,tags,is_active,auto_load)
         VALUES(?,?,?,?,?,?,?,?,?,?)",params![name,display,desc,source,i.text("content")?,i.text("trigger")?,
         string_list(i,"tools")?,string_list(i,"tags")?,active.unwrap_or(true),i.boolean("auto_load")?.unwrap_or(true)])?;
        }
        c.last_insert_rowid()
    } else if mcp {
        let id = i.id("server_id")?;
        crate::schema_copy::migration_intent::review(c,"mcp",id,&i.body)?;
        let retired:bool=c.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM mcp_servers WHERE id=? AND NOT {})",crate::extensions::AVAILABLE_MCP_ROW),
            [id],|r|r.get(0))?;
        if retired{return Err(fail(404,"mcp server not found"));}
        let has_desc = i.body.get("description").is_some();
        let has_cmd = i.body.get("command").is_some();
        let has_args = i.body.get("args").is_some();
        let has_env = i.body.get("env").is_some();
        let has_url = i.body.get("url").is_some();
        c.execute("UPDATE mcp_servers SET display_name=coalesce(?1,display_name),
       description=CASE WHEN ?10 THEN ?2 ELSE description END,
       transport=coalesce(?3,transport),
       command=CASE WHEN ?11 THEN ?4 ELSE command END,
       args=CASE WHEN ?12 THEN coalesce(?5,'[]') ELSE args END,
       env=CASE WHEN ?13 THEN ?6 ELSE env END,
       url=CASE WHEN ?14 THEN ?7 ELSE url END,
       is_active=coalesce(?8,is_active),updated_at=CURRENT_TIMESTAMP,
       tools=CASE WHEN coalesce(?3,transport) IS NOT transport
         OR (CASE WHEN ?11 THEN ?4 ELSE command END) IS NOT command
         OR (CASE WHEN ?12 THEN coalesce(?5,'[]') ELSE args END) IS NOT args
         OR (CASE WHEN ?13 THEN ?6 ELSE env END) IS NOT env
         OR (CASE WHEN ?14 THEN ?7 ELSE url END) IS NOT url THEN NULL ELSE tools END
       WHERE id=?9",params![display,desc,i.text("transport")?,i.text("command")?.map(str::trim).filter(|s|!s.is_empty()),string_list(i,"args")?,env,i.text("url")?,active,id,has_desc,has_cmd,has_args,has_env,has_url])?;
        id
    } else {
        let id = i.id("skill_id")?;
        c.execute("UPDATE skills SET display_name=coalesce(?,display_name),description=coalesce(?,description),content=coalesce(?,content),
       [trigger]=coalesce(?,[trigger]),tools=coalesce(?,tools),tags=coalesce(?,tags),is_active=coalesce(?,is_active),
       auto_load=coalesce(?,auto_load),updated_at=CURRENT_TIMESTAMP WHERE id=?",
       params![display,desc,i.text("content")?,i.text("trigger")?,string_list(i,"tools")?,
        string_list(i,"tags")?,active,i.boolean("auto_load")?,id])?;
        id
    };
    let saved=get(c,mcp,id)?;
    if mcp && i.method=="PATCH" && active==Some(true) && saved["is_active"]==true{
        crate::schema_copy::migration_intent::resolved(c,"mcp",id)?;
    }
    Ok(saved)
}

// Limit simultaneously materialized lists. A disconnected client cannot release
// this permit midway through the blocking encoding operation.
static LISTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

pub async fn response(app: &App, i: Input) -> Result<axum::response::Response> {
    use axum::{http::header, response::IntoResponse};
    if i.method != "GET" {
        return Ok(axum::Json(change(app, i).await?).into_response());
    }
    let mcp = i.route.starts_with("/api/mcp-servers");
    let source = i.query.get("source").cloned();
    let summary = i.flag("summary")?;
    let id = i.int("id")?;
    let busy = || fail(503, "目录读取繁忙");
    let permit = tokio::time::timeout(std::time::Duration::from_millis(900), LISTS.acquire())
        .await
        .map_err(|_| busy())?
        .map_err(|_| busy())?;
    let batch = app
        .db
        .run(false, move |c| listing(c, mcp, summary, source, id))
        .await?;
    let linked = if batch.has_links {
        Some(app.extensions.acquire_linked().await?)
    } else {
        None
    };
    let payload = tokio::task::spawn_blocking(move || {
        let _held = (permit, linked);
        batch.output()
    })
    .await
    .map_err(|_| fail(500, "读取目录失败"))??;
    Ok(([(header::CONTENT_TYPE, "application/json")], payload).into_response())
}
async fn change(app: &App, i: Input) -> Result {
    let mcp = i.route.starts_with("/api/mcp-servers");
    let refresh = i.route.ends_with("/refresh-tools");
    let patch = i.method == "PATCH";
    let mut saved = if refresh {
        let id = i.id("server_id")?;
        app.db.run(false, move |c| get(c, true, id)).await?
    } else {
        app.db.run(true, move |c| save(c, &i, mcp)).await?
    };
    if !mcp || !saved["id"].is_i64() {
        return Ok(saved);
    }
    if refresh
        && saved["command"].as_str().unwrap_or_default().is_empty()
        && saved["url"].as_str().unwrap_or_default().is_empty()
    {
        return Err(fail(400, "该服务器未配置 command 或 url，无法握手"));
    }
    if !refresh
        && (saved["is_active"] != true
            || saved["transport"] != "stdio"
            || !saved["command"].is_string()
            || saved["tools"].as_array().is_some_and(|v| !v.is_empty()))
    {
        return Ok(saved);
    }
    let discovered = app.extensions.list(&saved).await;
    if refresh && discovered.is_err() {
        return discovered;
    }
    if !refresh && !patch && discovered.is_err() {
        return Ok(saved);
    }
    let id = saved["id"].as_i64().unwrap();
    let changed = app
        .db
        .run(true, move |c| {
            let mut latest = get(c, true, id)?;
            for key in [
                "name",
                "transport",
                "command",
                "args",
                "env",
                "url",
                "is_active",
            ] {
                if saved[key] != latest[key] {
                    return Err(fail(409, "握手期间配置已变化，请重新刷新"));
                }
            }
            let status = match discovered {
                Ok(tools) => {
                    let n = tools.as_array().map_or(0, Vec::len);
                    c.execute(
                        "UPDATE mcp_servers SET tools=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
                        params![tools, id],
                    )?;
                    json!({"ok":true,"count":n})
                }
                Err(e) => json!({"ok":false,"error":e.1["message"]}),
            };
            if refresh || patch {
                if !latest["meta"].is_object() {
                    latest["meta"] = json!({})
                }
                latest["meta"]["tools_status"] = status;
                c.execute(
                    "UPDATE mcp_servers SET meta=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
                    params![latest["meta"], id],
                )?;
            }
            get(c, true, id)
        })
        .await?;
    saved = changed;
    if refresh {
        Ok(json!({"ok":true,"count":saved["tools"].as_array().map_or(0,Vec::len),"server":saved}))
    } else {
        Ok(saved)
    }
}

#[cfg(test)]
mod catalog_tests {
    use super::*;

    #[test]
    fn raw_batch_serializes_like_rows() {
        let c = Connection::open_in_memory().unwrap();
        let q = r#"SELECT 42 AS id, '中"\文'||char(10) AS name, 1 AS "flag#bool", -1.5 AS float,
                '[1,"two",{"n":null}]' AS "tools#json",NULL AS missing,CAST(X'80' AS TEXT) AS broken
                UNION ALL SELECT 10, '', 0, 0, '[]', NULL, 'text'"#;
        let expected = serde_json::to_vec(&rows(&c, q, []).unwrap()).unwrap();
        let batch = Batch::read(&c, q, []).unwrap();
        assert!(!batch.has_links);
        assert_eq!(batch.output().unwrap(), expected);
        let bad = Batch::read(&c, r#"SELECT '{' AS "tags#json""#, []).unwrap();
        assert!(bad.output().is_err());
        assert!(Batch::read(&c, "SELECT X'4142' AS content", []).is_err());
    }
    #[test]
    fn filters_summary_projection_and_links() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(r#"CREATE TABLE skills(id INTEGER PRIMARY KEY,name,display_name,description,source,path,content,[trigger],tools,tags,is_active,auto_load,meta);
         INSERT INTO skills VALUES(1,'a','A',NULL,'repo','relative.md',NULL,NULL,'[]','[]',0,0,'{"market_icon_url":"x","n":1}');
         INSERT INTO skills VALUES(2,'b','B','note','manual','relative.md','inline',NULL,'[]',NULL,1,1,NULL);"#).unwrap();
        let all = listing(&c, false, false, None, None).unwrap();
        assert!(all.has_links);
        let data: V = serde_json::from_slice(&all.output().unwrap()).unwrap();
        assert_eq!(data[0]["name"], "b");
        assert_eq!(data[0]["content"], "inline");
        assert_eq!(data[1]["content"], V::Null);
        let short = listing(&c, false, true, Some("repo".into()), None).unwrap();
        assert!(!short.has_links);
        let row: V = serde_json::from_slice(&short.output().unwrap()).unwrap();
        assert!(row[0].get("content").is_none());
        assert_eq!(row[0]["meta"], json!({"market_icon_url":"x"}));
        let none = listing(&c, false, false, Some("manual".into()), Some(1)).unwrap();
        assert_eq!(none.output().unwrap(), b"[]");
    }

    #[test]
    fn directory_parameters_and_mcp_types() {
        let mut i = Input {
            route: "/api/mcp-servers",
            method: "GET".into(),
            query: Default::default(),
            ids: Default::default(),
            body: V::Null,
        };
        assert_eq!(i.int("id").unwrap(), None);
        assert!(!i.flag("summary").unwrap());
        i.query.insert("id".into(), "1".into());
        i.query.insert("summary".into(), "YES".into());
        assert_eq!(i.int("id").unwrap(), Some(1));
        assert!(i.flag("summary").unwrap());
        i.query.insert("id".into(), "bad".into());
        i.query.insert("summary".into(), "bad".into());
        assert!(i.int("id").is_err() && i.flag("summary").is_err());
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(r#"CREATE TABLE mcp_servers(id INTEGER PRIMARY KEY,name,display_name,description,source,is_active,transport,command,args,env,url,tools,meta);
            INSERT INTO mcp_servers VALUES (1,'test','文字','頁面','manual',0,'http',NULL,'[]',NULL,NULL,NULL,'[1,2]');"#).unwrap();
        let short = listing(&c, true, true, None, Some(1)).unwrap();
        let summary: V = serde_json::from_slice(&short.output().unwrap()).unwrap();
        assert_eq!(summary[0]["meta"], V::Null);
        assert!(summary[0].get("env").is_none());
        let all = listing(&c, true, false, None, None).unwrap();
        let full: V = serde_json::from_slice(&all.output().unwrap()).unwrap();
        assert_eq!(full[0]["meta"], json!([1, 2]));
        assert_eq!(full[0]["args"], json!([]));
        assert_eq!(full[0]["is_active"], false);
    }

    #[test]
    fn linked_utf8_after_read_transaction() {
        use std::io::Write;
        let mut c = Connection::open_in_memory().unwrap();
        let path = std::env::temp_dir().join(format!(
            "chatcoder-catalog-test-{}-{}.md",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let links = {
            let tx = c.transaction().unwrap();
            let b = Batch::read(
                &tx,
                "SELECT ?1 AS path, '' AS content UNION ALL SELECT ?1,'inline'",
                [path.to_str().unwrap()],
            )
            .unwrap();
            tx.commit().unwrap();
            b
        };
        assert!(links.has_links);
        let mut file = std::fs::File::create_new(&path).unwrap();
        file.write_all("汉字 🏔\r\n\r\nñ".as_bytes()).unwrap();
        drop(file);
        let mut tiny = 2;
        let mut probes = MAX_PROBES;
        assert_eq!(
            linked(path.to_str().unwrap(), &mut tiny, &mut probes)
                .unwrap_err()
                .0
                .as_u16(),
            413
        );
        let raw = links.output();
        std::fs::remove_file(&path).unwrap();
        let body: V = serde_json::from_slice(&raw.unwrap()).unwrap();
        assert_eq!(body[0]["content"], "汉字 🏔\n\nñ");
        assert_eq!(body[1]["content"], "inline");
        let mut budget = 100;
        assert!(
            linked(path.to_str().unwrap(), &mut budget, &mut probes)
                .unwrap()
                .is_none()
        );
        assert_eq!(budget, 100);
    }

    #[test]
    fn a_large_row_never_returns_a_partial_batch() {
        let c = Connection::open_in_memory().unwrap();
        let q = r#"SELECT '[]' AS "meta#json" UNION ALL SELECT CAST(zeroblob(1048577) AS TEXT)"#;
        let failure = Batch::read(&c, q, []).err().unwrap();
        assert_eq!(failure.0.as_u16(), 413);
        let q = "SELECT CAST(zeroblob(4194305) AS TEXT) AS content, CAST(zeroblob(4194304) AS TEXT) AS description";
        let failure = Batch::read(&c, q, []).err().unwrap();
        assert_eq!(failure.0.as_u16(), 413);
        let q = "WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<100001) SELECT n FROM t";
        let failure = Batch::read(&c, q, []).err().unwrap();
        assert_eq!(failure.0.as_u16(), 413);
    }

    #[test]
    fn empty_or_unavailable_linked_documents_are_not_unbounded() {
        let c = Connection::open_in_memory().unwrap();
        let query = "WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<2049)
            SELECT ?1 AS path,?2 AS content FROM t";
        let fail = Batch::read(&c, query, ["missing.md", ""]).err().unwrap();
        assert_eq!(fail.0.as_u16(), 413);
        for args in [["missing.md", "inline"], ["", ""]] {
            let batch = Batch::read(&c, query, args).unwrap();
            assert!(!batch.has_links);
            assert!(!batch.output().unwrap().is_empty());
        }
        let (mut budget, mut probes) = (MAX_LINKED, 4);
        assert_eq!(
            linked("unavailable.md", &mut budget, &mut probes)
                .unwrap_err()
                .0
                .as_u16(),
            413
        );
        assert_eq!(budget, MAX_LINKED);
    }
}
