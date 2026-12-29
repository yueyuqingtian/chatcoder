//! plan-20261216-native-qa：旧版全量消息接口必须保留正文与顺序，不能用截断来换响应时间。
//! 事务里仅连续复制 SQLite 标量，事务外再做 JSON 校验、附件补全和序列化。
use super::{FIELDS, SELECT, enrich, uploads_root};
use crate::{input::Input, store::*};
use axum::{
    http::{HeaderValue, header::CONTENT_TYPE},
    response::{IntoResponse, Response},
};
use rusqlite::types::ValueRef;
use std::{path::Path, time::Duration};
use tokio::sync::Semaphore;

// 限制同时保留整段历史的任务数；取消后由仍在执行的工作线程释放名额。
static SLOTS: Semaphore = Semaphore::const_new(4);
#[derive(Clone, Copy)]
enum Cell {
    Null,
    Int(i64),
    Float(f64),
    Text(usize, usize),
}
struct Batch {
    values: Vec<Cell>,
    text: Vec<u8>,
    names: Vec<Vec<u8>>,
    content: usize,
}
fn large() -> Fault {
    fail(503, "会话过大，请使用分页消息接口")
}
fn invalid() -> Fault {
    fail(500, "历史记录格式异常")
}
fn encode_error(_: serde_json::Error) -> Fault {
    fail(500, "历史消息编码失败")
}

// 单键纯文本是全量历史的常见形状。只有 serde_json 能直接借用的完整 JSON 字符串
// 才可复用内容，不拼接未经验证的字节。额外键、转义、异常或附件一律走完整处理。
fn plain_message(content: &[u8]) -> Option<&str> {
    let raw = content.strip_prefix(br#"{"text":"#)?.strip_suffix(b"}")?;
    if raw.first() != Some(&b'"') && raw.first() != Some(&b' ') {
        return None;
    }
    if raw.last() != Some(&b'"') || raw.contains(&b'\\') {
        return None;
    }
    serde_json::from_slice::<&str>(raw).ok()
}

impl Batch {
    fn capture(c: &Connection, sid: i64, thread: Option<i64>) -> Result<Self> {
        let mut statement = c.prepare_cached(&format!("SELECT {FIELDS} {SELECT} ORDER BY id"))?;
        let mut batch = Self {
            values: Vec::new(),
            text: Vec::new(),
            names: Vec::with_capacity(statement.column_count()),
            content: usize::MAX,
        };
        for (idx, name) in statement.column_names().enumerate() {
            let (key, kind) = name.split_once('#').unwrap_or((name, ""));
            if kind == "json" {
                batch.content = idx;
            }
            let mut prefix = vec![if idx == 0 { b'{' } else { b',' }];
            serde_json::to_writer(&mut prefix, key).map_err(encode_error)?;
            prefix.push(b':');
            batch.names.push(prefix);
        }
        if batch.content == usize::MAX {
            return Err(invalid());
        }
        let mut result = statement.query(params![sid, thread])?;
        while let Some(row) = result.next()? {
            batch
                .values
                .try_reserve(batch.names.len())
                .map_err(|_| large())?;
            for idx in 0..batch.names.len() {
                batch.values.push(match row.get_ref(idx)? {
                    ValueRef::Null => Cell::Null,
                    ValueRef::Integer(i) => Cell::Int(i),
                    ValueRef::Real(f) => Cell::Float(f),
                    ValueRef::Text(t) => {
                        let start = batch.text.len();
                        batch.text.try_reserve(t.len()).map_err(|_| large())?;
                        batch.text.extend_from_slice(t);
                        Cell::Text(start, batch.text.len())
                    }
                    ValueRef::Blob(_) => return Err(fail(500, "响应不支持二进制字段")),
                });
            }
        }
        Ok(batch)
    }
    fn encode(self, root: Option<&Path>) -> Result<Vec<u8>> {
        let mut target = Vec::new();
        let rows = self.values.chunks_exact(self.names.len());
        let prefix = self.names.iter().map(|p| p.len() + 3).sum::<usize>();
        let capacity = prefix
            .checked_mul(rows.len())
            .and_then(|n| n.checked_add(self.text.len() + 2))
            .ok_or_else(large)?;
        target.try_reserve_exact(capacity).map_err(|_| large())?;
        target.push(b'[');
        for (n, row) in rows.enumerate() {
            if n != 0 {
                target.push(b',');
            }
            for (idx, cell) in row.iter().copied().enumerate() {
                target.extend_from_slice(&self.names[idx]);
                match cell {
                    Cell::Null => target.extend_from_slice(b"null"),
                    Cell::Int(i) => serde_json::to_writer(&mut target, &i).map_err(encode_error)?,
                    Cell::Float(f) => {
                        serde_json::to_writer(&mut target, &f).map_err(encode_error)?
                    }
                    Cell::Text(a, b) if idx == self.content => {
                        if let Some(text) = plain_message(&self.text[a..b]) {
                            target.extend_from_slice(b"{\"text\":\"");
                            target.extend_from_slice(text.as_bytes());
                            target.extend_from_slice(b"\"}");
                            continue;
                        }
                        let mut value: V =
                            serde_json::from_slice(&self.text[a..b]).map_err(|_| invalid())?;
                        if let Some(root) = root {
                            enrich(&mut value, root);
                        }
                        serde_json::to_writer(&mut target, &value).map_err(encode_error)?;
                    }
                    Cell::Text(a, b) => serde_json::to_writer(
                        &mut target,
                        &String::from_utf8_lossy(&self.text[a..b]),
                    )
                    .map_err(encode_error)?,
                }
            }
            target.push(b'}');
        }
        target.push(b']');
        Ok(target)
    }
}
pub(crate) async fn full(db: &Db, i: &Input) -> Result<Response> {
    let sid = i.id("session_id")?;
    let thread = i.int("thread_id")?;
    let slot = tokio::time::timeout(Duration::from_millis(900), SLOTS.acquire())
        .await
        .map_err(|_| fail(503, "请求排队超时"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
    let (batch, slot) = db
        .run(false, move |c| Ok((Batch::capture(c, sid, thread)?, slot)))
        .await?;
    let data = tokio::task::spawn_blocking(move || {
        let _held = slot;
        batch.encode(uploads_root().as_deref())
    })
    .await
    .map_err(|_| invalid())??;
    let mut response = data.into_response();
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::messages::Scope;
    fn fixture() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id INTEGER,turn_id INTEGER,thread_id INTEGER,
          sender_type TEXT,sender_id INTEGER,msg_type TEXT,content JSON,token_usage INTEGER,created_at TEXT,deleted BOOLEAN);
          CREATE INDEX window ON messages(session_id,thread_id,deleted,id);").unwrap();
        for (idx, body) in [
            json!({"text":"你好🙂\n引号\"与\\斜杠"}),
            json!({"attachments":[{"path":"item/一.png"},{"abs_path":"explicit","path":"2"}]}),
            json!({"arguments":[1,2,3.5,null,{"large":9_007_199_254_740_991i64}]}),
            V::Null,
        ]
        .into_iter()
        .enumerate()
        {
            c.execute(
                "INSERT INTO messages VALUES(?1,1,NULL,NULL,'user',NULL,'text',?2,3,'2025',0)",
                params![idx as i64 + 1, body.to_string()],
            )
            .unwrap();
        }
        c.execute_batch(
            "INSERT INTO messages VALUES (9,1,1,NULL,'user',NULL,'text','{}',4,'2026',1),
            (10,1,1,2,'agent',1,'text','{}',4,'2026',0),
            (11,2,1,NULL,'agent',1,'text','[]',9,'2026',0);",
        )
        .unwrap();
        c
    }
    #[test]
    fn same_bytes_for_main_side_deleted_and_absent_sessions() {
        let c = fixture();
        for (sid, thread) in [(1, None), (1, Some(2)), (2, None), (3, None)] {
            let previous = Scope { c: &c, sid, thread }.all().unwrap();
            let encoded = Batch::capture(&c, sid, thread)
                .unwrap()
                .encode(uploads_root().as_deref())
                .unwrap();
            assert_eq!(encoded, serde_json::to_vec(&previous).unwrap());
        }
    }
    #[test]
    fn malformed_json_never_leaves_the_process() {
        let c = fixture();
        c.execute("UPDATE messages SET content='bad' WHERE id=1", [])
            .unwrap();
        assert_eq!(
            Batch::capture(&c, 1, None)
                .unwrap()
                .encode(None)
                .unwrap_err()
                .0,
            500
        );
    }
    #[test]
    fn byte_budget_uses_utf8_not_characters() {
        let c = fixture();
        let pair=c.query_row("SELECT octet_length(content),length(cast(content AS BLOB)) FROM messages WHERE id=1",[],
           |r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?))).unwrap();
        assert_eq!(pair.0, pair.1);
        assert!(pair.0 > 10);
    }
}

#[cfg(test)]
#[path = "batch_card_tests.rs"]
mod card_tests;
