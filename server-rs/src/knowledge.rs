//! 手工任务建议状态，保留给会话与生成宿主。
use crate::{input::Input, store::*};

// 只允许接受中但超时（两分钟）或等待中的建议被取消；写事务内做条件更新。
pub(crate) const PENDING: &str = "(status='pending' OR (status='accepting' AND coalesce(decided_at,'')<>'' AND (julianday(decided_at) IS NULL OR julianday('now')-julianday(decided_at)>120.0/86400)))";
pub fn suggestions(c: &Connection, i: &Input) -> Result {
    if i.method == "POST" {
        let id = i.id("suggestion_id")?;
        let changed=c.execute(&format!("UPDATE task_suggestions SET status='dismissed',decided_at=? WHERE id=? AND {PENDING}"),params![now(c)?,id])?;
        if changed == 0 {
            let exists = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM task_suggestions WHERE id=?)",
                [id],
                |r| r.get(0),
            )?;
            return Err(fail(
                400,
                if exists {
                    "该建议已处理过"
                } else {
                    "建议不存在"
                },
            ));
        }
        return Ok(json!({"ok":true}));
    }
    let sid = i.id("session_id")?;
    if !c.query_row(
        "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?)",
        [sid],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(fail(404, "会话不存在"));
    }
    let sql = format!(
        r#"SELECT id,session_id,turn_id,payload_json AS "payload#json" FROM task_suggestions WHERE id=(SELECT id FROM task_suggestions WHERE session_id=? AND status IN ('pending','accepting') ORDER BY id DESC LIMIT 1) AND {PENDING}"#
    );
    let result = if let Some(mut row) = rows(c, &sql, [sid])?.pop() {
        let map = row.as_object_mut().unwrap();
        if let Some(V::Object(payload)) = map.remove("payload") {
            map.extend(payload)
        }
        row
    } else {
        V::Null
    };
    Ok(json!({"suggestion":result}))
}
