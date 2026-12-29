use crate::{input::Input, store::*};
const SNAP: &str = r#"SELECT id,session_id,turn_id,user_message_id,git_head,file_list AS "file_list#json",new_files AS "new_files#json",rolled_back AS "rolled_back#bool",created_at FROM turn_snapshots"#;
/// v26 stores a path + checkpoint object internally. The public API still returns string[].
fn public_snapshots(mut snapshots: Vec<V>) -> Vec<V> {
    for snapshot in &mut snapshots {
        if let Some(items) = snapshot.get_mut("file_list").and_then(V::as_array_mut) {
            items.retain_mut(|item| {
                if item.is_string() {
                    return true;
                }
                let Some(path) = item.get_mut("path") else {
                    return false;
                };
                if path.as_str().is_none_or(str::is_empty) {
                    return false;
                }
                let visible = path.take();
                *item = visible;
                true
            });
        }
    }
    snapshots
}

// 正常首屏仍只取最近 50 轮；老消息定位时由前端显式选取至多 100 个当前会话的 ID。
// 不截掉较早轮次，不因空值、非法 ID 或缺少目标轮次回退到整批最近历史。
const TURN_FIELDS: &str = r#"t.id,t.session_id,t.inherited AS "inherited#bool",t.user_message_id,t.status,t.summary,
                 t.token_usage,t.started_at,t.completed_at,t.plan_doc_path,t.plan_status"#;
const CHANGE_HINT: &str = r#",CASE
                  WHEN EXISTS(SELECT 1 FROM rollback_writes w WHERE w.session_id=t.session_id AND w.turn_id=t.id) THEN 1
                  WHEN t.inherited IS 0 AND t.status IN ('completed','failed','cancelled','rolled_back') THEN 0
                 END AS "has_write_records#bool""#;
const SELECTED: &str = " FROM turns t NOT INDEXED WHERE t.session_id=?1
    AND t.id IN (SELECT value FROM json_each(?2)) ORDER BY t.id DESC";

fn selected_ids(raw: &str) -> Result<String> {
    let invalid = || fail(422, "turn_ids 须为 1 到 100 个逗号分隔的正整数");
    if raw.is_empty() || raw.len() > 1999 {
        return Err(invalid());
    }
    let mut ids = Vec::new();
    for token in raw.split(',') {
        if ids.len() >= 100
            || token.is_empty()
            || token.starts_with('0')
            || token.len() > 19
            || !token.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(invalid());
        }
        ids.push(token.parse::<i64>().map_err(|_| invalid())?);
    }
    Ok(json!(ids).to_string())
}

fn session_turns(c: &Connection, i: &Input, sid: i64) -> Result {
    let hint = if i.flag("with_change_hint")? {
        CHANGE_HINT
    } else {
        ""
    };
    let list = if let Some(raw) = i.query.get("turn_ids") {
        let ids = selected_ids(raw)?;
        // NOT INDEXED 仅抑制会话级二级索引，INTEGER PRIMARY KEY 仍逐个点查。
        rows(
            c,
            &format!("SELECT {TURN_FIELDS}{hint}{SELECTED}"),
            params![sid, ids],
        )?
    } else {
        rows(
            c,
            &format!(
                "SELECT {TURN_FIELDS}{hint} FROM turns t NOT INDEXED WHERE t.id IN (SELECT id FROM turns WHERE session_id=?1 ORDER BY id DESC LIMIT 50) ORDER BY t.id DESC"
            ),
            [sid],
        )?
    };
    Ok(V::Array(list))
}

pub(crate) fn history_list(c: &Connection, i: &Input) -> Result {
    session_turns(c, i, i.id("session_id")?)
}

pub fn handle(c: &Connection, i: &Input) -> Result {
    if i.route.ends_with("/snapshot") {
        return single(
            public_snapshots(rows(
                c,
                &format!("{SNAP} WHERE turn_id=? ORDER BY id DESC LIMIT 1"),
                [i.id("turn_id")?],
            )?),
            "该 turn 无快照",
        );
    }
    let sid = i.id("session_id")?;
    let sql = match i.route.rsplit('/').next().unwrap_or_default() {
        "artifacts" => {
            r#"SELECT a.id,a.task_id,a.type,a.title,a.storage_ref,a.summary,a.files AS "files#json" FROM artifacts a JOIN tasks t ON a.task_id=t.id WHERE t.session_id=? ORDER BY a.id DESC"#
        }
        "audit" => {
            r#"SELECT id,session_id,turn_id,action,detail AS "detail#json",created_at FROM audit_logs WHERE session_id=? ORDER BY id DESC LIMIT 200"#
        }
        "tasks" => {
            r#"SELECT id,session_id,turn_id,parent_task_id,kind,depends_on AS "depends_on#json",estimate,is_hidden AS "is_hidden#bool",title,description,acceptance_criteria,agent_id,subsession_id,status,priority,artifact_ids AS "artifact_ids#json",note FROM tasks WHERE session_id=? ORDER BY id"#
        }
        "snapshots" => {
            return Ok(V::Array(public_snapshots(rows(
                c,
                &format!("{SNAP} WHERE session_id=? ORDER BY id DESC"),
                [sid],
            )?)));
        }
        _ => return crate::messages::handle(c, i),
    };
    Ok(V::Array(rows(c, sql, [sid])?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshots_expose_only_file_names_and_keep_order() {
        let source = vec![
            json!({"file_list": ["a", {"path": "新文档.md", "ckpt": "internal"},
                                  {"ckpt": "other"}, null, 1, {"path": ""}, "a"],
                   "new_files": ["new.txt"]}),
            json!({"file_list": null}),
            json!({"file_list": []}),
        ];
        let visible = public_snapshots(source);
        assert_eq!(visible[0]["file_list"], json!(["a", "新文档.md", "a"]));
        assert_eq!(visible[0]["new_files"], json!(["new.txt"]));
        assert!(visible[1]["file_list"].is_null());
        assert_eq!(visible[2]["file_list"], json!([]));
    }

    fn fixture() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;")
            .unwrap();
        for ddl in [BASE, INDEXES, HOT] {
            c.execute_batch(ddl).unwrap();
        }
        c.execute_batch(r#"
            INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,message_revision)
                VALUES(1,'active',0,'default',0,'none',0,19),(2,'active',0,'default',0,'none',0,31);
            WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<12000)
            INSERT INTO turns(id,session_id,status,inherited,user_message_id,token_usage,summary)
                SELECT n,CASE WHEN n=2 THEN 2 ELSE 1 END,
                  CASE n WHEN 3 THEN 'failed' WHEN 4 THEN 'running' ELSE 'completed' END,
                  (n=5),100000+n,12,'轮次-'||n FROM seq;
            INSERT INTO rollback_writes(session_id,turn_id,tool,path,binary) VALUES (1,1,'fixture','a',0),(2,3,'other','b',0);
            PRAGMA query_only=ON;
        "#).unwrap();
        c
    }
    fn ask(c: &Connection, session: &str, ids: Option<&str>, hint: &str) -> Result {
        let mut query = std::collections::HashMap::from([("with_change_hint".into(), hint.into())]);
        if let Some(raw) = ids {
            query.insert("turn_ids".into(), raw.to_owned());
        }
        history_list(
            c,
            &Input {
                route: "/api/turns/sessions/{session_id}",
                method: "GET".into(),
                ids: std::collections::HashMap::from([("session_id".into(), session.into())]),
                query,
                body: V::Null,
            },
        )
    }
    #[test]
    fn visible_turns_are_scoped_stable_and_fully_shaped() {
        let c = fixture();
        let old = ask(&c, "1", None, "false").unwrap();
        assert_eq!(old.as_array().unwrap().len(), 50);
        assert_eq!(old[49]["id"], 11951);
        assert_eq!(old[0], ask(&c, "1", Some("12000"), "false").unwrap()[0]);
        assert!(old[0].get("has_write_records").is_none());
        let q = ask(&c, "1", Some("1,2,2,5,1,3,40000,4"), "true").unwrap();
        assert_eq!(
            q.as_array()
                .unwrap()
                .iter()
                .map(|v| v["id"].as_i64().unwrap())
                .collect::<Vec<_>>(),
            [5, 4, 3, 1]
        );
        for n in [0, 1] {
            assert_eq!(q[n].get("has_write_records"), Some(&V::Null));
        }
        assert_eq!(q[2]["has_write_records"], false);
        assert_eq!(q[3]["has_write_records"], true);
        assert_eq!(q[3]["user_message_id"], 100001);
        assert_eq!(q[3]["summary"], "轮次-1");
        assert_eq!(
            ask(&c, "1", Some("2,9223372036854775807"), "true").unwrap(),
            json!([])
        );
        assert_eq!(ask(&c, "2", Some("2,1"), "false").unwrap()[0]["id"], 2);
        assert_eq!(ask(&c, "3", Some("2,1"), "false").unwrap(), json!([]));
    }
    #[test]
    fn explicit_turn_selection_is_bounded_and_uses_primary_keys() {
        let c = fixture();
        let many = (1..=100)
            .map(|x| (1000 + x).to_string())
            .collect::<Vec<_>>()
            .join(",");
        assert_eq!(
            ask(&c, "1", Some(&many), "true")
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            100
        );
        for bad in [
            "",
            "1,",
            ",1",
            "1,,2",
            "0",
            "01",
            "-3",
            " 1",
            "1e2",
            "１２",
            "9223372036854775808",
            &format!("{many},1"),
        ] {
            assert_eq!(ask(&c, "1", Some(bad), "false").unwrap_err().0, 422);
        }
        assert_eq!(ask(&c, "1", Some("1"), "wrong").unwrap_err().0, 422);
        let mut stmt = c
            .prepare(&format!("SELECT {TURN_FIELDS}{CHANGE_HINT}{SELECTED}"))
            .unwrap();
        let count = stmt
            .query_map(params![1, "[1,5,8]"], |r| r.get::<_, i64>(0))
            .unwrap()
            .map(|x| x.unwrap())
            .collect::<Vec<_>>();
        assert_eq!(count, [8, 5, 1]);
        assert!(stmt.get_status(rusqlite::StatementStatus::VmStep) < 500);
    }
}
