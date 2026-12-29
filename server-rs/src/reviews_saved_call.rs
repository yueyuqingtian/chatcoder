//! A saved write from one terminal main-transcript call. No working-tree or
//! checkpoint fallback: legacy diffs keep their existing independent contract.
use crate::{input::Input, sessions::MAX_UI_ID, store::*, textdiff};
use rusqlite::types::ValueRef;
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;

pub(crate) const ROUTE: &str = "/api/turns/{turn_id}/changes/saved-call";
const RESULT_BYTES: i64 = 256 * 1024;
const COHORT_ROWS: i64 = 256;
const COHORT_BYTES: i64 = 4 * 1024 * 1024;
const TEXT_BYTES: usize = 512 * 1024;
const DISPLAY_BYTES: usize = 256 * 1024;
const DISPLAY_LINES: usize = 1024;

fn absent() -> Fault { fail(404, "没有可核实的本次工具改动记录") }
fn large() -> Fault { fail(413, "本次工具改动超过只读预览上限") }

#[derive(Clone, Copy)]
struct Owner { sid: i64, tid: i64, mid: i64 }

fn owner(i: &Input) -> Result<Owner> {
    if i.query.len() != 2 || !i.body.is_null() {
        return Err(fail(422, "只接受会话编号和工具结果消息编号"));
    }
    let id = |name: &str| -> Result<i64> {
        i.bounds(name, 1, MAX_UI_ID)?.ok_or_else(|| fail(422, "缺少需要核对的编号"))
    };
    let tid = i.id("turn_id")?;
    if !(1..=MAX_UI_ID).contains(&tid) {
        return Err(fail(422, "轮次编号无效"));
    }
    Ok(Owner { sid: id("session_id")?, tid, mid: id("message_id")? })
}

fn saved_path(v: &str) -> Result<String> {
    if v.is_empty() || v.len() > 1024 || v.chars().any(char::is_control) {
        return Err(absent());
    }
    // Preserve case, as the old writer does. Only its lexical spellings are
    // equivalent, never basenames, suffixes, absolute paths or dot ancestors.
    let normalized = crate::reviews::key(v);
    crate::merge_frame::path_ok(&normalized).map_err(|_| absent())?;
    Ok(normalized)
}

fn identity(raw: &str) -> Result<(String, String, String)> {
    let message: V = serde_json::from_str(raw).map_err(|_| absent())?;
    let tool = message["tool"].as_str().filter(|tool| matches!(
        *tool, "fs_write" | "editor_apply_diff" | "multi_file_edit"
    )).ok_or_else(absent)?;
    let key = message["call_key"].as_str().filter(|k|
        !k.is_empty() && k.len() <= 128 && k.trim() == *k &&
        !k.chars().any(char::is_control)
    ).ok_or_else(absent)?;
    if message["ok"] != true {
        return Err(absent());
    }
    let path = saved_path(message["change_stat"]["path"].as_str().ok_or_else(absent)?)?;
    Ok((tool.to_owned(), key.to_owned(), path))
}

fn unique_projection(c: &Connection, raw: &str) -> Result<()> {
    // identity has already validated the bounded JSON text. SQLite sees all
    // duplicate keys, not just the final value picked by serde_json::Value.
    let unique = c.query_row(
        "SELECT count(*) FILTER(WHERE key='tool')=1 AND count(*) FILTER(WHERE key='ok')=1
           AND count(*) FILTER(WHERE key='call_key')=1 AND count(*) FILTER(WHERE key='change_stat')=1
           AND (SELECT count(*) FROM json_each(?1,'$.change_stat') WHERE key='path')=1
         FROM json_each(?1)",
        [raw], |r| r.get::<_,bool>(0),
    ).map_err(|_| absent())?;
    if !unique { return Err(absent()); }
    Ok(())
}

fn text(v: ValueRef<'_>) -> Result<Option<&str>> {
    match v {
        ValueRef::Null => Ok(None),
        ValueRef::Text(v) => std::str::from_utf8(v).ok().filter(|s| !s.contains('\0'))
            .map(Some).ok_or_else(absent),
        _ => Err(absent()),
    }
}
fn fingerprint(s: Option<&str>) -> bool {
    s.is_some_and(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
        && s.bytes().any(|b| b != b'0'))
}

fn complete<'a>(
    op: &str, before: Option<&'a str>, after: Option<&'a str>,
    before_hash: Option<&str>, after_hash: Option<&str>,
) -> Result<&'static str> {
    // Old SHA-1 is an existence hint from the old writer, not an authentication
    // token or a proof of these decoded texts (the stored bytes can differ).
    // Only explicit, consistent operation metadata can prove a missing side
    // was recorded as absent. The empty string is always a present side.
    match op {
        "create" if before.is_none() && before_hash.is_none()
            && after.is_some() && fingerprint(after_hash) => Ok("added"),
        "modify" if before.is_some() && after.is_some()
            && fingerprint(before_hash) && fingerprint(after_hash) => Ok("modified"),
        "delete" if after.is_none() && after_hash.is_none()
            && before.is_some() && fingerprint(before_hash) => Ok("deleted"),
        _ => Err(absent()),
    }
}

struct Saved { owner: Owner, key: String, path: String, action: &'static str,
    before: Option<String>, after: Option<String> }
fn load(c: &Connection, owner: Owner) -> Result<Saved> {
    let raw: Option<String> = c.query_row(
        "SELECT CASE WHEN typeof(m.content)='text' AND length(CAST(m.content AS BLOB))<=?4
                  THEN m.content ELSE NULL END
         FROM turns t JOIN sessions s ON s.id=t.session_id
         JOIN projects p ON p.id=s.project_id JOIN messages m ON m.turn_id=t.id AND m.session_id=s.id
         WHERE t.id=?1 AND s.id=?2 AND m.id=?3 AND t.inherited IS 0
           AND t.status IN ('completed','failed','cancelled','interrupted') AND typeof(t.completed_at)='text' AND length(trim(t.completed_at))>0
           AND NOT EXISTS (SELECT 1 FROM turn_snapshots ts
             WHERE ts.session_id=s.id AND ts.turn_id=t.id AND ts.rolled_back IS NOT 0)
           AND s.status='active' AND s.side_parent_id IS NULL AND s.side_kind IS NULL
           AND p.archived IS 0 AND p.path<>''
           AND m.thread_id IS NULL AND m.deleted IS 0 AND m.sender_type='agent' AND m.msg_type='tool_result'",
        params![owner.tid, owner.sid, owner.mid, RESULT_BYTES],
        |r| r.get(0),
    ).optional().map_err(|_| absent())?.flatten();
    let raw = raw.as_deref().ok_or_else(absent)?;
    let (tool, key, path) = identity(raw)?;
    unique_projection(c,raw)?;
    // Count the full cohort or detect an extra row with a sentinel. Never
    // assert uniqueness just because a prefix of the turn fit the budget.
    let (count, bytes) = c.query_row(
        "SELECT count(*),coalesce(sum(bytes),0) FROM (
           SELECT min(coalesce(length(CAST(content AS BLOB)),0),?3+1) AS bytes FROM messages
           WHERE session_id=?1 AND turn_id=?2 AND thread_id IS NULL AND deleted IS 0 AND msg_type='tool_result'
           LIMIT ?4
         )",
        params![owner.sid,owner.tid,RESULT_BYTES,COHORT_ROWS+1],
        |r| Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?)),
    )?;
    if count>COHORT_ROWS || bytes>COHORT_BYTES { return Err(large()); }
    // A copied/replayed or corrupt saved result may reuse the key in the
    // same turn. Read only that scoped main thread and require exactly this
    // result. A malformed/oversized result is undecidable, so it vetoes.
    // json_each sees all top-level call_key occurrences, unlike json_extract,
    // which on malformed legacy duplicate keys may select a different one.
    let mut message_query = c.prepare_cached(
        "SELECT m.id FROM messages m
         WHERE m.session_id=?1 AND m.turn_id=?2 AND m.thread_id IS NULL
           AND m.deleted IS 0 AND m.msg_type='tool_result' AND CASE
             WHEN typeof(m.content)<>'text' OR length(CAST(m.content AS BLOB))>?4 THEN 1
             WHEN NOT json_valid(m.content) THEN 1
             WHEN json_type(m.content)<>'object' THEN 1
             ELSE EXISTS (SELECT 1 FROM json_each(m.content) field
                          WHERE field.key='call_key' AND field.type='text' AND field.value=?3 COLLATE BINARY)
           END LIMIT 2"
    )?;
    let mut messages = message_query.query(params![owner.sid, owner.tid, key, RESULT_BYTES])?;
    if !matches!(messages.next()?,Some(row) if row.get::<_,i64>(0)?==owner.mid)
        || messages.next()?.is_some()
    { return Err(absent()); }
    drop(messages);
    drop(message_query);
    // Don't pre-filter by path or tool. More than one row under this key is
    // ambiguous, even if a single row agrees with change_stat.path.
    let mut q = c.prepare_cached(
        "SELECT id FROM rollback_writes WHERE session_id=?1 AND turn_id=?2 AND call_key=?3 COLLATE BINARY LIMIT 2"
    )?;
    let mut rows = q.query(params![owner.sid, owner.tid, key])?;
    let id: i64 = rows.next()?.ok_or_else(absent)?.get(0)?;
    if rows.next()?.is_some() { return Err(absent()); }
    c.query_row(
        "SELECT tool,path,op,binary,old_content,new_content,
         CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN 1 ELSE diff_before IS NULL END,
         CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN 1 ELSE diff_after IS NULL END,before_hash,after_hash
         FROM rollback_writes WHERE id=?1 AND session_id=?2 AND turn_id=?3 AND call_key=?4 COLLATE BINARY",
        params![id, owner.sid, owner.tid, key],
        |row| {
            let parsed = (|| {
                if row.get_ref(0)?.as_str().ok()!=Some(tool.as_str())
                    || saved_path(row.get_ref(1)?.as_str().map_err(|_| absent())?)?!=path
                    || !matches!(row.get_ref(3)?, ValueRef::Integer(0))
                    || row.get::<_, i64>(6)?!=1 || row.get::<_, i64>(7)?!=1
                { return Err(absent()); }
                let left = row.get_ref(4)?;
                let right = row.get_ref(5)?;
                let len = |v| match v { ValueRef::Text(t) | ValueRef::Blob(t) => t.len(), _ => 0 };
                if len(left).saturating_add(len(right))>TEXT_BYTES { return Err(large()); }
                let (before, after) = (text(left)?, text(right)?);
                let op = row.get_ref(2)?.as_str().map_err(|_| absent())?;
                let action = complete(op,before,after,text(row.get_ref(8)?)?,text(row.get_ref(9)?)?)?;
                Ok(Saved { owner, key:key.clone(), path, action, before:before.map(str::to_owned),
                    after:after.map(str::to_owned) })
            })();
            Ok(parsed)
        },
    ).optional()?.ok_or_else(absent)?
}

fn display(s: Saved) -> Result {
    let mut diff = textdiff::payload(&s.path,s.before.as_deref(),s.after.as_deref(),s.action,true,false,None)?;
    let (mut count, mut bytes) = (0,0);
    let lines = diff["lines"].as_array_mut().ok_or_else(absent)?;
    let mut truncated = lines.len()>DISPLAY_LINES;
    for row in lines.iter_mut().take(DISPLAY_LINES) {
        let text = row["text"].as_str().ok_or_else(absent)?;
        bytes += text.len();
        if bytes>DISPLAY_BYTES { truncated = true; break; }
        count+=1;
        // Shared legacy rendering numbers context with the old position on
        // both sides. Only expose the known old number for context.
        if row["type"]=="ctx" { row["new_no"]=V::Null; }
    }
    lines.truncate(count);
    let lines = diff["lines"].take();
    Ok(json!({"basis":"saved_tool_edit","version":1,"session_id":s.owner.sid,
        "turn_id":s.owner.tid,"message_id":s.owner.mid,"call_key":s.key,"path":s.path,
        "action":s.action,"lines":lines,"truncated":truncated || diff["truncated"]==true,
        "additions":diff["additions"],"deletions":diff["deletions"]}))
}

pub(crate) async fn handle(db: &Db, i: &Input) -> Result {
    static LIMIT: std::sync::OnceLock<Arc<Semaphore>> = std::sync::OnceLock::new();
    // Older handlers reject this extra third query field before looking up any data.
    // It must never travel via the legacy changes endpoint (which can read a live file).
    let manifest = if i.query.contains_key("scope") {Some(crate::reviews::manifest_owner(i)?)} else {None};
    let single = if manifest.is_none() {Some(owner(i)?)} else {None};
    let ctx = crate::supervisor::active();
    let lane = LIMIT.get_or_init(|| Arc::new(Semaphore::new(2))).clone();
    let permit = tokio::time::timeout(Duration::from_millis(900), lane.acquire_owned()).await
        .map_err(|_| fail(503, "保存的改动预览繁忙"))?.map_err(|_| fail(503, "服务正在关闭"))?;
    if let Some(owner)=manifest {
        // plan-1223-changes-latency：SQL 快照留在 DB 线程，增删行数统计挪到阻塞线程池，
        // 否则整轮几十个文件的大文本差分会把读连接占住，轮次收尾时其它查询全部排队。
        let (rows, permit) = db.run(false, move |c| Ok((crate::reviews::saved_manifest(c,owner)?, permit))).await?;
        return tokio::task::spawn_blocking(move || {
            let _permit = permit;
            crate::reviews::saved_manifest_json(owner, rows)
        }).await.map_err(|_| fail(500, "变更清单统计失败"))?;
    }
    let owner=single.ok_or_else(absent)?;
    let (value, permit) = db.run(false,move |c| Ok((load(c,owner)?,permit))).await?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if let Some(ctx) = &ctx { ctx.check()?; }
        let result=display(value)?;
        if let Some(ctx) = &ctx { ctx.check()?; }
        Ok(result)
    }).await.map_err(|_| fail(500, "无法展示保存的改动"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    const HASH: &str = "a123456789012345678901234567890123456789";
    #[test]
    fn no_absence_is_inferred_from_a_missing_body() {
        assert_eq!(complete("create", None,Some(""),None,Some(HASH)).unwrap(),"added");
        assert_eq!(complete("delete",Some(""),None,Some(HASH),None).unwrap(),"deleted");
        assert_eq!(complete("modify",Some(""),Some("b"),Some(HASH),Some(HASH)).unwrap(),"modified");
        for (op,a,b,x,y) in [
            ("modify",Some("a"),None,Some(HASH),None),
            ("delete",Some("a"),None,Some(HASH),Some(HASH)),
            ("create",None,Some("b"),None,None),
            ("",Some("a"),None,Some(HASH),None),
        ] { assert_eq!(complete(op,a,b,x,y).unwrap_err().0.as_u16(),404); }
    }
    #[test]
    fn never_use_live_args_as_path_or_an_attempt_as_a_completed_call() {
        let good = json!({"tool":"fs_write","call_key":"a","ok":true,
            "change_stat":{"path":"./Dir\\p.txt"},"args":{"path":"other.txt"}});
        assert_eq!(identity(&good.to_string()).unwrap().2,"Dir/p.txt");
        assert_ne!(saved_path("Dir/p.txt").unwrap(),saved_path("dir/p.txt").unwrap());
        for bad in ["../Dir/p.txt","D:/dir/p.txt","/dir/p.txt",".git/config",
            "docs/../Dir/p.txt","docs/a\nb.txt"] { assert!(saved_path(bad).is_err()); }
        let mut wrong=good.clone(); wrong["ok"]=json!(1);
        assert!(identity(&wrong.to_string()).is_err());
        let mut wrong=good; wrong["change_stat"]=V::Null;
        assert!(identity(&wrong.to_string()).is_err());
    }
    #[test]
    fn readonly_scope_and_cardinality_fixture() {
        let c=Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE projects(id INTEGER PRIMARY KEY,path TEXT,archived INTEGER);
            CREATE TABLE sessions(id INTEGER PRIMARY KEY,project_id INTEGER,status TEXT,side_parent_id INTEGER,side_kind TEXT);
            CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id INTEGER,inherited INTEGER,status TEXT,completed_at TEXT);
            CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id INTEGER,turn_id INTEGER,thread_id INTEGER,deleted INTEGER,sender_type TEXT,msg_type TEXT,content TEXT);
            CREATE TABLE turn_snapshots(id INTEGER PRIMARY KEY,session_id INTEGER,turn_id INTEGER,rolled_back INTEGER);
            CREATE TABLE rollback_writes(id INTEGER PRIMARY KEY,session_id INTEGER,turn_id INTEGER,call_key TEXT,tool TEXT,path TEXT,op TEXT,binary INTEGER,
                old_content TEXT,new_content TEXT,diff_before TEXT,diff_after TEXT,before_hash TEXT,after_hash TEXT);
            INSERT INTO projects VALUES(1,'unopened-fixture',0); INSERT INTO sessions VALUES(2,1,'active',NULL,NULL);
            INSERT INTO turns VALUES(3,2,0,'completed','ts'); INSERT INTO turn_snapshots VALUES(5,2,3,0);
            INSERT INTO messages VALUES(4,2,3,NULL,0,'agent','tool_result','');
            INSERT INTO rollback_writes VALUES(6,2,3,'one','fs_write','src/p.txt','modify',0,'before','after',NULL,NULL,NULL,NULL);
            INSERT INTO rollback_writes VALUES(7,2,3,'two','fs_write','src/p.txt','modify',0,'other','do-not-expose',NULL,NULL,NULL,NULL);").unwrap();
        c.execute("UPDATE messages SET content=? WHERE id=4", [json!({"tool":"fs_write",
            "call_key":"one","ok":true,"change_stat":{"path":"src/p.txt"}}).to_string()]).unwrap();
        c.execute("UPDATE rollback_writes SET before_hash=?1,after_hash=?1",[HASH]).unwrap();
        assert!(unique_projection(&c,r#"{"tool":"read","tool":"fs_write","call_key":"a","ok":true,"change_stat":{"path":"a"}}"#).is_err());
        assert!(unique_projection(&c,r#"{"tool":"fs_write","call_key":"a","ok":true,"change_stat":{"path":"b","path":"a"}}"#).is_err());
        let owner=Owner{sid:2,tid:3,mid:4};
        let out=display(load(&c,owner).unwrap()).unwrap();
        assert_eq!(out["basis"],"saved_tool_edit"); assert_eq!(out["action"],"modified");
        assert_eq!(out["lines"][0]["text"],"before"); assert_eq!(out["lines"][1]["text"],"after");
        assert!(out.get("before").is_none() && out.get("after").is_none());
        c.execute("UPDATE rollback_writes SET diff_before='chatcoder:raw-preimage:v1:c2Vuc2l0aXZl',diff_after='chatcoder:raw-preimage:v1' WHERE id=6",[]).unwrap();
        let raw_presentation=display(load(&c,owner).unwrap()).unwrap();
        assert_eq!(out,raw_presentation);
        c.execute("UPDATE rollback_writes SET diff_after=NULL WHERE id=6",[]).unwrap();
        assert!(load(&c,owner).is_err()); // A legacy window alone is not an internal preimage.
        c.execute("UPDATE rollback_writes SET diff_before=NULL WHERE id=6",[]).unwrap();
        assert!(load(&c,Owner{sid:9,..owner}).is_err() && load(&c,Owner{mid:8,..owner}).is_err());
        c.execute("UPDATE turns SET status='interrupted'",[]).unwrap();
        assert!(load(&c,owner).is_ok());
        c.execute("UPDATE turns SET status='completed'",[]).unwrap();
        c.execute_batch("WITH RECURSIVE n(id) AS (SELECT 9 UNION ALL SELECT id+1 FROM n WHERE id<264)
            INSERT INTO messages SELECT id,2,3,NULL,0,'agent','tool_result','{}' FROM n;").unwrap();
        assert!(matches!(load(&c,owner),Err(f) if f.0.as_u16()==413));
        c.execute("DELETE FROM messages WHERE id>=9",[]).unwrap();
        for (change, restore) in [
            ("UPDATE turns SET inherited=1","UPDATE turns SET inherited=0"),
            ("UPDATE turn_snapshots SET rolled_back=1","UPDATE turn_snapshots SET rolled_back=0"),
            ("UPDATE turns SET status='rolled_back'","UPDATE turns SET status='completed'"),
            ("UPDATE projects SET archived=1","UPDATE projects SET archived=0"),
            ("UPDATE sessions SET status='archived'","UPDATE sessions SET status='active'"),
            ("UPDATE sessions SET status='unknown'","UPDATE sessions SET status='active'"),
            ("UPDATE turns SET completed_at=' '","UPDATE turns SET completed_at='ts'"),
            ("INSERT INTO messages SELECT 8,session_id,turn_id,thread_id,deleted,sender_type,msg_type,content FROM messages WHERE id=4",
             "DELETE FROM messages WHERE id=8"),
            ("INSERT INTO messages VALUES(8,2,3,NULL,0,'agent','tool_result','not-json')",
             "DELETE FROM messages WHERE id=8"),
            ("UPDATE messages SET thread_id=92","UPDATE messages SET thread_id=NULL"),
            ("UPDATE rollback_writes SET path='other/p.txt' WHERE id=6",
             "UPDATE rollback_writes SET path='src/p.txt' WHERE id=6"),
            ("UPDATE rollback_writes SET call_key='one',path='other/p.txt' WHERE id=7",
             "UPDATE rollback_writes SET call_key='two',path='src/p.txt' WHERE id=7"),
            ("UPDATE rollback_writes SET binary=1 WHERE id=6","UPDATE rollback_writes SET binary=0 WHERE id=6"),
        ] {
            c.execute(change,[]).unwrap();
            assert!(load(&c,owner).is_err(),"{change}");
            c.execute(restore,[]).unwrap();
        }
    }
}
