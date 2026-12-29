//! 一次 JOIN 收集所有摘要预览，恢复时在同一写事务更新水位、摘要和父检查点。
use crate::{input::Input, messages, store::*};
use std::collections::BTreeSet;
#[path="compaction_index.rs"]
pub(crate) mod index;
#[path="compaction_read.rs"]
pub(crate) mod read;

fn preview(src: &str) -> String {
    let inner = src
        .split_once("<compacted-summary>")
        .map(|(_, s)| s.split_once("</compacted-summary>").map_or(s, |(v, _)| v))
        .unwrap_or(src);
    inner.trim().chars().take(300).collect()
}
fn list(c: &Connection, sid: i64) -> Result {
    // CASE is lazy in SQLite; an invalid legacy JSON value must never reach a JSON accessor.
    // Keep enumeration and the same-session preview JOIN in a single read snapshot.
    let entries = rows_project(
        c,
        r#"
 WITH blocks AS (
   SELECT s.id AS sid, j.key AS seq, CASE j.type WHEN 'object' THEN j.value END AS block
   FROM sessions s
   JOIN json_each(CASE WHEN json_valid(s.shared_context) THEN
     CASE WHEN json_type(s.shared_context,'$.compactions')='array'
          THEN json_extract(s.shared_context,'$.compactions') END END) j
   WHERE s.id=?
 ), refs AS (
   SELECT *, block->>'$.summary_message_id' AS ref
   FROM blocks WHERE block IS NOT NULL
 ), ids AS (
   SELECT *, CASE WHEN substr(trim(ref),1,1) IN ('+','-') THEN substr(trim(ref),2)
                  ELSE trim(ref) END AS digits
   FROM refs
 )
 SELECT block->>'$.index' AS [index],block->>'$.compaction_id' AS compaction_id,
 ref AS summary_message_id,
 CASE WHEN json_type(block,'$.shadowed_ids')='array' THEN block->'$.shadowed_ids' END AS shadowed_ids,
 coalesce(block->>'$.shadowed_tokens',0) AS shadowed_tokens,coalesce(block->>'$.saved_tokens',0) AS saved_tokens,
 coalesce(block->>'$.trigger','pressure') AS [trigger],block->>'$.created_at' AS created_at,
 CASE WHEN json_valid(m.content) THEN
   CASE WHEN json_type(m.content,'$.text')='text' THEN m.content->>'$.text'
        WHEN json_type(m.content,'$.summary')='text' THEN m.content->>'$.summary' END
 END AS summary_preview
 FROM ids LEFT JOIN messages m ON m.session_id=ids.sid AND m.id<>0 AND m.id=CASE
   WHEN typeof(ref)='integer' THEN ref
   WHEN typeof(ref)='real' AND ref=CAST(ref AS INTEGER) THEN ref
   WHEN typeof(ref)='text' AND digits<>'' AND digits NOT GLOB '*[^0-9]*' THEN trim(ref)
 END ORDER BY seq"#,
        [sid],
        |mut row| {
            let ids = row["shadowed_ids"]
                .as_str()
                .and_then(|value| serde_json::from_str::<V>(value).ok())
                .unwrap_or_else(|| json!([]));
            row["shadowed_ids"] = ids;
            row["summary_preview"] =
                json!(preview(row["summary_preview"].as_str().unwrap_or_default()));
            Some(row)
        },
    )?;
    Ok(V::Array(entries))
}
fn ids(v: &V) -> Vec<i64> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(V::as_i64)
        .collect()
}
pub fn handle(c: &Connection, i: &Input) -> Result {
    let sid = i.id("session_id")?;
    if i.route.ends_with("/compactions") {
        return list(c, sid);
    }
    let key = &i.ids["compaction_id"];
    let mut found = rows(
        c,
        r#"SELECT shared_context AS "ctx#json" FROM sessions WHERE id=?"#,
        [sid],
    )?;
    if found.is_empty() && i.method == "POST" {
        return Err(fail(404, "'会话不存在'"));
    }
    let mut ctx = found.pop().unwrap_or_default()["ctx"].take();
    let target = ctx["compactions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|block| block["compaction_id"].as_str() == Some(key))
        .ok_or_else(|| fail(404, format!("'压缩块不存在: {key}'")))?;
    let shadowed = ids(&target["shadowed_ids"]);
    if i.method == "GET" {
        let mut result = rows(
            c,
            &format!(
                "SELECT {} FROM messages WHERE session_id=? AND id IN (SELECT value FROM json_each(?))
                    AND NOT deleted AND thread_id IS NULL AND NOT EXISTS(SELECT 1 FROM turns t
                      WHERE t.id=messages.turn_id AND t.status='rolled_back') ORDER BY id",
                messages::FIELDS
            ),
            params![sid, json!(shadowed)],
        )?;
        messages::with_uploads(&mut result);
        return Ok(V::Array(result));
    }
    let summary = target["summary_message_id"].as_i64();
    if target["restored"]==true{return Err(fail(409,"压缩块已恢复，请刷新历史"));}
    let merged = target["merged"].as_bool().unwrap_or(false);
    let mut compacted: BTreeSet<_> = ids(&ctx["compacted_ids"]).into_iter().collect();
    for id in &shadowed {
        compacted.remove(id);
    }
    ctx["compacted_ids"] = json!(compacted);
    if let Some(lo) = shadowed.iter().min() {
        let floor = lo.saturating_sub(1).max(0);
        ctx["compacted_floor"] = V::from(floor);
        let mut exceptions = ids(&ctx["compacted_exceptions"]);
        exceptions.retain(|n| *n <= floor);
        exceptions.sort_unstable();
        ctx["compacted_exceptions"] = json!(exceptions);
    }
    for block in ctx["compactions"].as_array_mut().into_iter().flatten() {
        if block["compaction_id"].as_str() == Some(key) {
            block["restored"] = V::Bool(true)
        } else if !merged && block["merged_into"].as_str() == Some(key) && block["restored"] != true
        {
            block["merged"] = V::Bool(false);
            block["merged_into"] = V::Null
        }
    }
    let active = ctx["injected_compactions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v.as_str() != Some(key))
        .collect::<Vec<_>>();
    ctx["injected_compactions"] = json!(active);
    if let Some(id) = summary {
        // The optional display marker cannot invalidate the session restore.
        // SQLite evaluates this CASE lazily, so malformed JSON never reaches
        // json_type or the SET clause. Valid markers still share the write transaction.
        c.execute(
            "UPDATE messages SET content=json_set(content,'$.restored',json('true'))
             WHERE id=? AND session_id=?
               AND CASE WHEN json_valid(content) THEN json_type(content)='object' ELSE 0 END",
            [id, sid],
        )?;
    }
    if c.execute(
        "UPDATE sessions SET shared_context=?,last_prompt_tokens=0,message_revision=message_revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?",
        params![ctx, sid],
    )?!=1{return Err(fail(409,"恢复压缩时会话状态已变化"));}
    if index::exists(c)? {index::sync(c,sid,&ctx)?;}
    Ok(json!({"ok":true,"restored_messages":shadowed.len()}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_hides_preamble_and_limits_characters() {
        assert_eq!(
            preview("资源<compacted-summary>摘要🛠</compacted-summary>尾部"),
            "摘要🛠"
        );
        assert_eq!(preview(&"字".repeat(480)).chars().count(), 300);
    }

    #[test]
    fn restore_keeps_the_context_commit_when_the_optional_marker_is_unusable() {
        for (owner, content, marked) in [
            (1, r#"{"text":"own summary","restored":false}"#, true),
            (1, r#"{"text":"unterminated"#, false),
            (1, r#"["not an object"]"#, false),
            (2, r#"{"text":"foreign summary"}"#, false),
        ] {
            let mut c = Connection::open_in_memory().unwrap();
            c.execute_batch(
                "CREATE TABLE sessions (id INTEGER PRIMARY KEY, shared_context TEXT, last_prompt_tokens INTEGER, updated_at TEXT,message_revision INTEGER DEFAULT 0);
                 CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id INTEGER, content TEXT);",
            )
            .unwrap();
            let original = json!({
                "compacted_ids":[2,3,40], "compacted_floor":39, "compacted_exceptions":[4,1],
                "injected_compactions":["old","piece"],
                "compactions":[
                    {"compaction_id":"old","merged":true,"merged_into":"piece"},
                    {"compaction_id":"piece","summary_message_id":10,"shadowed_ids":[2,3]},
                ],
            });
            c.execute("INSERT INTO sessions(id,shared_context) VALUES (1,?),(2,'{}')", [original.to_string()])
                .unwrap();
            c.execute("INSERT INTO messages VALUES (10,?,?)", params![owner, content])
                .unwrap();
            let input = Input {
                route: "/api/sessions/{session_id}/compactions/{compaction_id}/restore",
                method: "POST".to_owned(),
                ids: [("session_id".to_owned(), "1".to_owned()), ("compaction_id".to_owned(), "piece".to_owned())]
                    .into_iter().collect(),
                query: Default::default(),
                body: V::Null,
            };
            let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap();
            assert_eq!(handle(&tx, &input).unwrap(), json!({"ok":true,"restored_messages":2}));
            tx.commit().unwrap();
            let read_context = |id| -> String {
                c.query_row("SELECT shared_context FROM sessions WHERE id=?", [id], |row| row.get(0)).unwrap()
            };
            let after: V = serde_json::from_str(&read_context(1)).unwrap();
            assert_eq!(after["compacted_ids"], json!([40]));
            assert_eq!(after["compacted_floor"], 1);
            assert_eq!(after["compacted_exceptions"], json!([1]));
            assert_eq!(after["injected_compactions"], json!(["old"]));
            assert_eq!(after["compactions"][0]["merged"], false);
            assert_eq!(after["compactions"][0]["merged_into"], V::Null);
            assert_eq!(after["compactions"][1]["restored"], true);
            assert_eq!(read_context(2), "{}");
            let marker: String = c.query_row("SELECT content FROM messages WHERE id=10", [], |row| row.get(0)).unwrap();
            if marked {
                assert_eq!(serde_json::from_str::<V>(&marker).unwrap(), json!({"text":"own summary","restored":true}));
            } else {
                assert_eq!(marker, content);
            }
        }
    }

    #[test]
    fn legacy_index_keeps_good_rows_after_corrupt_or_foreign_content() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE sessions (id INTEGER PRIMARY KEY, shared_context TEXT);
             CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id INTEGER, content TEXT);",
        )
        .unwrap();
        let index = json!({"compactions":[
            {"compaction_id":"old","summary_message_id":10,"merged":true},
            "non-object legacy entry",
            {"compaction_id":"foreign","summary_message_id":11,"restored":true,"shadowed_ids":[2,3]},
            {"compaction_id":"not-an-int","summary_message_id":"12.0","shadowed_ids":"bad"},
            {"compaction_id":"good","summary_message_id":" +12 "},
        ]});
        c.execute(
            "INSERT INTO sessions VALUES (1,?),(2,'broken'),(3,'{}')",
            [index.to_string()],
        )
        .unwrap();
        for (id, owner, content) in [
            (10, 1, "malformed"),
            (11, 2, r#"{"text":"foreign body"}"#),
            (12, 1, r#"{"text":"private preamble<compacted-summary>local preview</compacted-summary>trailer"}"#),
        ] {
            c.execute(
                "INSERT INTO messages VALUES (?,?,?)",
                params![id, owner, content],
            )
            .unwrap();
        }
        let result = list(&c, 1).unwrap();
        let values = result.as_array().unwrap();
        assert_eq!(values.len(), 4);
        assert_eq!(values[0]["compaction_id"], "old");
        assert!(values[0].get("merged").is_none());
        assert_eq!(values[0]["summary_preview"], "");
        assert!(values[1].get("restored").is_none());
        assert_eq!(values[1]["shadowed_ids"], json!([2,3]));
        assert_eq!(values[1]["summary_preview"], "");
        assert_eq!(values[2]["summary_preview"], "");
        assert_eq!(values[2]["shadowed_ids"], json!([]));
        assert_eq!(values[3]["summary_preview"], "local preview");
        assert_eq!(values[3].as_object().unwrap().len(), 9);
        for sid in [2, 3, 4] {
            assert_eq!(list(&c, sid).unwrap(), json!([]));
        }
    }
}
