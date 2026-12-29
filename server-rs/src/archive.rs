//! 归档与显式清理。只处理库内已明确选中的关联行，不删除项目工作目录和未知归属的文件。
use crate::{
    App,
    input::{Input, invalid},
    session_life::{EntityKey, SessionDelta},
    store::*,
};
use std::collections::BTreeSet;
type Ids = BTreeSet<i64>;
fn values(i: &Input, key: &str) -> Result<Ids> {
    let Some(v) = i.body.get(key) else {
        return Ok(Ids::new());
    };
    let list = v
        .as_array()
        .ok_or_else(|| invalid("body", key, "list_type", v.clone()))?;
    if list.len() > 5000 {
        return Err(fail(422, "清理范围过大"));
    }
    list.iter()
        .map(|n| {
            n.as_i64()
                .or_else(|| n.as_str()?.parse().ok())
                .ok_or_else(|| invalid("body", key, "int_parsing", n.clone()))
        })
        .collect()
}
fn ids(c: &Connection, sql: &str, args: impl rusqlite::Params) -> Result<Ids> {
    let mut s = c.prepare_cached(sql)?;
    let out = s
        .query_map(args, |r| r.get(0))?
        .collect::<rusqlite::Result<Ids>>()?;
    Ok(out)
}
fn record(c: &Connection, key: &str, sql: &str, scope: &str, counts: &mut V) -> Result<()> {
    let n = c.execute(sql, [scope])?;
    counts[key] = json!(counts[key].as_u64().unwrap_or(0) + n as u64);
    Ok(())
}
fn ensure_sessions_idle(c: &Connection, data: &str) -> Result<()> {
    let active:i64=c.query_row("SELECT EXISTS(SELECT 1 FROM turns WHERE session_id IN (SELECT value FROM json_each(?1)) AND status='running') OR EXISTS(SELECT 1 FROM workflow_runs WHERE session_id IN (SELECT value FROM json_each(?1)) AND status='running') OR EXISTS(SELECT 1 FROM tasks AS t JOIN agents AS a ON a.id=t.agent_id AND a.session_id=t.session_id AND a.turn_id=t.turn_id WHERE t.session_id IN (SELECT value FROM json_each(?1)) AND t.kind='step' AND t.status='running' AND a.kind='sub' AND a.status='running')",[data],|r|r.get(0))?;
    if active != 0 {
        return Err(fail(409, "请先停止运行中的会话和工作流"));
    }
    Ok(())
}
fn cascade(c: &Connection, group: &Ids, delta: &mut SessionDelta) -> Result {
    let mut counts = json!({});
    if group.is_empty() {
        return Ok(counts);
    }
    let data = json!(group).to_string();
    ensure_sessions_idle(c, &data)?;
    let scope = "session_id IN (SELECT value FROM json_each(?1))";
    let runs = format!("SELECT id FROM workflow_runs WHERE {scope}");
    let nodes = format!("SELECT id FROM workflow_nodes WHERE run_id IN ({runs})");
    let turns = format!("SELECT id FROM turns WHERE {scope}");
    let tasks = format!("SELECT id FROM tasks WHERE {scope}");
    for (table, pred) in [
        ("workflow_tool_calls", format!("node_id IN ({nodes})")),
        (
            "workflow_messages",
            format!("attempt_id IN (SELECT id FROM workflow_attempts WHERE node_id IN ({nodes}))"),
        ),
        ("workflow_attempts", format!("node_id IN ({nodes})")),
        ("workflow_nodes", format!("run_id IN ({runs})")),
        ("workflow_events", format!("run_id IN ({runs})")),
        ("workflow_plan_revisions", format!("run_id IN ({runs})")),
        (
            "workflow_runs",
            format!("{scope} AND parent_run_id IS NOT NULL"),
        ),
        ("workflow_runs", scope.to_owned()),
        ("artifacts", format!("task_id IN ({tasks})")),
        ("file_reviews", format!("turn_id IN ({turns})")),
        (
            "memory_entries",
            format!("{scope} AND (scope='session' OR scope IS NULL)"),
        ),
    ] {
        record(
            c,
            table,
            &format!("DELETE FROM {table} WHERE {pred}"),
            &data,
            &mut counts,
        )?;
    }
    for table in [
        "messages",
        "tool_calls",
        "rollback_writes",
        "turn_snapshots",
        "audit_logs",
        "exec_policy_rules",
        "scheduled_tasks",
    ] {
        record(
            c,
            table,
            &format!("DELETE FROM {table} WHERE {scope}"),
            &data,
            &mut counts,
        )?;
    }
    record(
        c,
        "memory_entries_detached",
        &format!(
            "UPDATE memory_entries SET session_id=NULL WHERE {scope} AND scope IS NOT NULL AND scope!='session'"
        ),
        &data,
        &mut counts,
    )?;
    record(
        c,
        "usage_records_detached",
        &format!(
            "UPDATE usage_records SET session_id=NULL,turn_id=NULL,agent_id=NULL WHERE {scope}"
        ),
        &data,
        &mut counts,
    )?;
    for table in ["tasks", "agents", "turns"] {
        record(
            c,
            table,
            &format!("DELETE FROM {table} WHERE {scope}"),
            &data,
            &mut counts,
        )?;
    }
    c.execute(
        "DELETE FROM task_suggestions WHERE session_id IN (SELECT value FROM json_each(?))",
        [&data],
    )?;
    delta.delete(
        c, EntityKey::Session,
        "DELETE FROM sessions WHERE id IN (SELECT value FROM json_each(?))",
        [&data],
    )?;
    Ok(counts)
}
fn children(c: &Connection, project_ids: &Ids, session_ids: &Ids) -> Result<Ids> {
    let selected=ids(c,"WITH RECURSIVE picked(id) AS (
        SELECT id FROM sessions WHERE id IN (SELECT value FROM json_each(?1)) OR project_id IN (SELECT value FROM json_each(?2))
        UNION SELECT s.id FROM sessions s JOIN picked p ON s.side_parent_id=p.id LIMIT 100001)
        SELECT id FROM picked",params![json!(session_ids),json!(project_ids)])?;
    if selected.len() > 100000 {
        return Err(fail(409, "关联会话超过批次上限，未删除"));
    }
    Ok(selected)
}

fn resolve(c: &Connection, projects: &Ids, sessions: &Ids) -> Result<Scope> {
    let requested = ids(
        c,
        "SELECT id FROM projects WHERE id IN (SELECT value FROM json_each(?))",
        [json!(projects)],
    )?;
    let mut all = requested.clone();
    all.extend(ids(
        c,
        "SELECT id FROM projects WHERE parent_project_id IN (SELECT value FROM json_each(?))",
        [json!(requested)],
    )?);
    let selected = children(c, &all, sessions)?;
    Ok(Scope { requested, all, selected })
}

struct Scope {
    requested: Ids,
    all: Ids,
    selected: Ids,
}
fn archive_scope(c: &Connection, projects: &Ids, sessions: &Ids, scope: &Scope) -> Result {
    let projects_json = json!(projects).to_string();
    let sessions_json = json!(sessions).to_string();
    let roots_project: i64 = c.query_row(
        "SELECT count(*) FROM projects WHERE archived AND id IN (SELECT value FROM json_each(?))",
        [&projects_json],
        |r| r.get(0),
    )?;
    let roots_session: i64 = c.query_row(
        "SELECT count(*) FROM sessions WHERE status='archived' AND side_parent_id IS NULL AND id IN (SELECT value FROM json_each(?))",
        [&sessions_json],
        |r| r.get(0),
    )?;
    if roots_project as usize != projects.len() || roots_session as usize != sessions.len() {
        return Err(fail(409, "选择中有项目或会话已被恢复或移除，请重新核对"));
    }

    // 仅对已确认范围内的项目、会话及归属和版本取摘要；不返回路径或会话正文。
    let all = json!(scope.all).to_string();
    let selected = json!(scope.selected).to_string();
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    for part in ["archive-v1", &projects_json, &sessions_json, "projects"] {
        hash.update(part.as_bytes());
        hash.update(b"\n");
    }
    let mut p = c.prepare_cached(
        "SELECT json_array(id,parent_project_id,name,path,archived,created_at,updated_at) FROM projects
         WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
    )?;
    for row in p.query_map([&all], |r| r.get::<_, String>(0))? {
        hash.update(row?.as_bytes());
        hash.update(b"\n");
    }
    hash.update(b"sessions\n");
    let mut q = c.prepare_cached(
        "SELECT json_array(id,project_id,side_parent_id,side_kind,title,status,created_at,updated_at,message_revision),
         side_parent_id IS NULL, status!='archived' FROM sessions
         WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
    )?;
    let mut main = 0;
    let mut active = 0;
    for row in q.query_map([&selected], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?, r.get::<_, bool>(2)?))
    })? {
        let (fields, is_main, is_active) = row?;
        hash.update(fields.as_bytes());
        hash.update(b"\n");
        if is_main {
            main += 1;
            if is_active {
                active += 1;
            }
        }
    }
    ensure_sessions_idle(c, &selected)?;
    ensure_project_idle(c, &all)?;
    let fingerprint: String = hash.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect();
    Ok(json!({"scope":fingerprint,"projects":scope.all.len(),
        "linked_projects":scope.all.len()-projects.len(),"main_sessions":main,
        "active_main_sessions":active,"related_sessions":scope.selected.len()-main}))
}
fn ensure_project_idle(c: &Connection, scope: &str) -> Result<()> {
    let busy:i64=c.query_row("SELECT EXISTS (SELECT 1 FROM collaboration_rounds rr JOIN collaboration_rooms r ON r.id=rr.room_id WHERE rr.running AND r.project_id IN (SELECT value FROM json_each(?)))",[scope],|r|r.get(0))?;
    if busy != 0 {
        return Err(fail(409, "请先停止运行中的协作"));
    }
    Ok(())
}
fn purge(
    c: &Connection,
    projects: Ids,
    sessions: Ids,
    strict: bool,
    expected_scope: Option<&str>,
    delta: &mut SessionDelta,
) -> Result<(V, Ids)> {
    let scope = resolve(c, &projects, &sessions)?;
    if strict && scope.requested != projects {
        return Err(fail(404, "项目不存在"));
    }
    if let Some(expected) = expected_scope {
        // 与删除在同一个写事务；其他窗口不能插入新的关联记录或恢复根记录。
        let fresh = archive_scope(c, &projects, &sessions, &scope)?;
        if fresh["scope"].as_str() != Some(expected) {
            return Err(fail(409, "影响范围已变化，请核对列表后重新确认"));
        }
    }
    let Scope { requested, all, selected } = scope;
    let mut out = json!({"ok":true,"deleted_projects":all.len(),"deleted_sessions":selected.len(),"files_removed":0,
        "compacted":false,"freed_bytes":0,"tool_output_dirs_removed":0,"missing":{
        "projects":projects.difference(&requested).collect::<Vec<_>>(),"sessions":sessions.difference(&selected).collect::<Vec<_>>() }});
    if selected.is_empty() && all.is_empty() {
        return Ok((out, selected));
    }
    let mut counts = cascade(c, &selected, delta)?;
    if !selected.is_empty() {
        counts["sessions"] = json!(selected.len())
    }
    if !all.is_empty() {
        let scope = json!(all).to_string();
        ensure_project_idle(c, &scope)?;
        for (table, pred) in [
            (
                "collaboration_rounds",
                "room_id IN (SELECT id FROM collaboration_rooms WHERE project_id IN (SELECT value FROM json_each(?)))",
            ),
            (
                "collaboration_rooms",
                "project_id IN (SELECT value FROM json_each(?))",
            ),
            (
                "config_profiles",
                "project_id IN (SELECT value FROM json_each(?))",
            ),
            (
                "memory_entries",
                "project_id IN (SELECT value FROM json_each(?)) AND scope='project'",
            ),
            (
                "db_connections",
                "project_id IN (SELECT value FROM json_each(?))",
            ),
            (
                "db_policies",
                "project_id IN (SELECT value FROM json_each(?))",
            ),
            (
                "projects",
                "id IN (SELECT value FROM json_each(?)) AND parent_project_id IS NOT NULL",
            ),
            ("projects", "id IN (SELECT value FROM json_each(?))"),
        ] {
            let sql = format!("DELETE FROM {table} WHERE {pred}");
            if table == "collaboration_rooms" {
                let n = delta.delete(c, EntityKey::Room, &sql, [&scope])?;
                counts[table] = json!(counts[table].as_u64().unwrap_or(0) + n as u64);
            } else {
                record(c, table, &sql, &scope, &mut counts)?;
            }
        }
    }
    if let Some(obj) = counts.as_object_mut() {
        obj.retain(|_, n| n.as_u64() != Some(0))
    }
    out["counts"] = counts;
    let free: i64 = c.query_row(
        "SELECT freelist_count*page_size FROM pragma_freelist_count,pragma_page_size",
        [],
        |r| r.get(0),
    )?;
    out["skipped"] = json!(if free < 1024 * 1024 {
        "small"
    } else {
        "deferred"
    });
    Ok((out, selected))
}
pub async fn handle(app: &App, i: Input) -> Result {
    let (answer, disconnected) = if i.route == "/api/sessions/{session_id}" {
        let sid = i.id("session_id")?;
        if !i.flag("permanent")? {
            return crate::workflow_ctrl::archive(app, sid).await;
        }
        app.db
            .run_sessions(true, move |c, _, delta| {
                let group = children(c, &Ids::new(), &Ids::from([sid]))?;
                if !group.contains(&sid) {
                    return Err(fail(404, "会话不存在"));
                }
                let mut sub = group.clone();
                sub.remove(&sid);
                cascade(c, &sub, delta)?;
                let counts = cascade(c, &Ids::from([sid]), delta)?;
                Ok((json!({"ok":true,"deleted":counts,"files_removed":0}), group))
            })
            .await?
    } else if i.route == "/api/projects/{project_id}" {
        let pid = i.id("project_id")?;
        app.db
            .run_sessions(true, move |c, _, delta| purge(c, Ids::from([pid]), Ids::new(), true, None, delta))
            .await?
    } else {
        if let Some(action) = i.text("archive_action")? {
            // 不接受旧字段混入。新客户端在不识别预览的旧服务上也不会意外触发删除。
            if i.body.get("project_ids").is_some() || i.body.get("session_ids").is_some() {
                return Err(fail(400, "不能混用旧清理字段"));
            }
            let p = values(&i, "scope_project_ids")?;
            let s = values(&i, "scope_session_ids")?;
            if (p.is_empty() && s.is_empty()) || p.len() > 2000 {
                return Err(fail(400, "未选择有效的归档范围"));
            }
            if action == "preview" {
                return app.db.run(false, move |c| {
                    let scope = resolve(c, &p, &s)?;
                    archive_scope(c, &p, &s, &scope)
                }).await;
            }
            if action != "confirm" {
                return Err(fail(400, "无效的归档操作"));
            }
            let expected = i.required("expected_scope")?.to_owned();
            if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(fail(400, "未提供有效的归档确认范围"));
            }
            app.db.run_sessions(true, move |c, _, delta| purge(c, p, s, false, Some(&expected), delta)).await?
        } else {
            // 已有调用方和旧版契约继续走未扩展的批量接口。
            let p = values(&i, "project_ids")?;
            let s = values(&i, "session_ids")?;
            if p.is_empty() && s.is_empty() {
                return Err(fail(400, "没有要删除的项目或会话"));
            }
            app.db.run_sessions(true, move |c, _, delta| purge(c, p, s, false, None, delta)).await?
        }
    };
    if !app.db.session_book().tracked() {
        app.hub.forget(&disconnected);
    }
    Ok(answer)
}
