//! plan-20261216-rust：会话聚合单 SQL 投影，保持归档、子会话和工作流语义。
use crate::{
    input::{Input, invalid},
    session_life::{EntityKey, Phase, SessionBook, SessionDelta},
    store::*,
};
const PROJECT: &str = r#"SELECT id,name,path,rules_docs AS "rules_docs#json",auto_scan_rules AS "auto_scan_rules#bool",pinned AS "pinned#bool",archived AS "archived#bool",is_worktree AS "is_worktree#bool",parent_project_id,worktree_branch,icon,color,created_at,updated_at FROM projects"#;
// plan-20261217-kernel W08：不增加相关子查询。复用原 has_running 的覆盖索引查找；
// NULL 代表空，0 代表歧义，只有唯一且可被 JS 精确表示的正整数才是可操作轮号。
pub(crate) const MAX_UI_ID: i64 = (1 << 53) - 1;
const SESSION: &str = r#"SELECT s.id,s.project_id,s.title,s.model_id,s.status,s.pinned AS "pinned#bool",s.pinned_at,s.created_at,s.permission_mode,s.approval_mode,NULLIF(s.reasoning_effort,'') AS reasoning_effort,s.fork_parent_id,s.fork_info AS "fork_info#json",s.side_parent_id,s.side_kind,s.worktree_path,s.goal_text,s.goal_status,s.goal_turns_used,
 (SELECT CASE count(*) WHEN 0 THEN NULL WHEN 1 THEN min(t.id) ELSE 0 END
    FROM turns t WHERE t.session_id=s.id AND t.status='running') AS has_running,
 (SELECT max(t.started_at) FROM turns t WHERE t.session_id=s.id AND t.status='running') AS running_started_at,
 EXISTS(SELECT 1 FROM turns t WHERE t.session_id=s.id AND t.status='interrupted') AS "has_interrupted_turn#bool",
 (SELECT min(t.id) FROM turns t WHERE t.session_id=s.id AND t.status='awaiting_confirmation') AS plan_awaiting_turn_id,
 COALESCE((SELECT max(m.created_at) FROM messages m WHERE m.session_id=s.id AND m.deleted IS 0),s.created_at) AS last_activity_at,
 EXISTS(SELECT 1 FROM workflow_runs w WHERE w.session_id=s.id AND w.status='running') AS "workflow_running#bool",
 "#;
// 仅主会话列表返回 workflow_state；单会话及分支一直返回 null，不必再排序后丢弃。
// 对同一会话的顶层工作流用四级最小值，免开每卡的临时排序表。
const STATE: &str = " (SELECT CASE min(CASE w.status WHEN 'waiting_human' THEN 1 WHEN 'paused' THEN 2 WHEN 'running' THEN 3 ELSE 4 END)
         WHEN 1 THEN 'attention' WHEN 2 THEN 'paused' WHEN 3 THEN 'running' WHEN 4 THEN 'draft' END
       FROM workflow_runs w WHERE w.session_id=s.id AND w.parent_run_id IS NULL AND w.status IN ('waiting_human','paused','running','draft'))";
const MAIN_ALL: &str = "WHERE (?2 OR s.status!='archived') AND s.side_parent_id IS NULL ORDER BY s.pinned DESC,s.pinned_at DESC,s.updated_at DESC";
// 旧侧栏通过 ix_sessions_children 取同时间的主会话。改走项目索引时显式保留 side_kind、id 的原先顺序。
const MAIN_PROJECT: &str = "WHERE s.project_id=?1 AND (?2 OR s.status!='archived') AND s.side_parent_id IS NULL ORDER BY s.pinned DESC,s.pinned_at DESC,s.updated_at DESC,s.side_kind,s.id";
const CHILD_ALL: &str = "JOIN sessions p ON p.id=s.side_parent_id WHERE s.side_kind='sub' AND s.status!='archived' AND p.status!='archived' ORDER BY s.id";
const CHILD_PROJECT: &str = "JOIN sessions p ON p.id=s.side_parent_id WHERE s.side_kind='sub' AND s.status!='archived' AND p.status!='archived' AND s.project_id=? ORDER BY s.id";
const ARCHIVED_ALL: &str = "WHERE s.status='archived' AND s.side_parent_id IS NULL ORDER BY s.pinned DESC,s.pinned_at DESC,s.updated_at DESC";
// 跨项目归档仍走原归档排序索引；单项目先按现有覆盖索引找主键，再只投影该项目的归档卡片。
const ARCHIVED_PROJECT:&str="WHERE s.id IN (SELECT id FROM sessions WHERE project_id=? AND status='archived' AND side_parent_id IS NULL)
    ORDER BY s.pinned DESC,s.pinned_at DESC,s.updated_at DESC,s.id";
fn statement(clause: &str, list: bool) -> String {
    let state = if list { STATE } else { "NULL" };
    format!("{SESSION}{state} AS workflow_state FROM sessions s {clause}")
}
fn execution(s: &str) -> &str {
    match s.trim() {
        "" | "default" | "accept_edits" | "full" | "full_access" | "full-access" => "agent",
        mode => mode,
    }
}
fn approval(s: &str) -> &str {
    match s.trim() {
        "auto" | "workspace-write" => "auto",
        "full" | "never" | "danger-full-access" | "full-access" => "full",
        _ => "ask",
    }
}
fn effort(s: Option<&str>) -> Option<String> {
    s.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(20).collect())
}
fn sessions(
    c: &Connection,
    clause: &str,
    args: impl rusqlite::Params,
    list: bool,
) -> Result<Vec<V>> {
    let mut values = rows(c, &statement(clause, list), args)?;
    for v in &mut values {
        v["permission_mode"] = json!(execution(v["permission_mode"].as_str().unwrap_or_default()));
        v["approval_mode"] = json!(approval(v["approval_mode"].as_str().unwrap_or_default()));
        v["plan_awaiting"] = V::Bool(!v["plan_awaiting_turn_id"].is_null());
        let active = v["has_running"].as_i64();
        v["has_running"] = V::Bool(active.is_some());
        v["running_turn_id"] = json!(active.filter(|id| (1..=MAX_UI_ID).contains(id)));
    }
    Ok(values)
}
// Python's batched card projection also falls back on a literal empty
// timestamp; single receipts preserve it. Keep this independent of whether
// the card exposes the main-session workflow_state.
fn card_activity(row: &mut V) {
    if row["last_activity_at"].as_str() == Some("") {
        row["last_activity_at"] = row["created_at"].clone();
    }
}
fn session_cards(
    c: &Connection,
    clause: &str,
    args: impl rusqlite::Params,
    workflow_state: bool,
) -> Result<Vec<V>> {
    let mut values = sessions(c, clause, args, workflow_state)?;
    values.iter_mut().for_each(card_activity);
    Ok(values)
}
// 停止目标须为该会话唯一可见运行轮次且非继承；统计歧义时保留所有运行行。
pub(crate) fn reserve_pet_stop(c: &Connection, sid: i64, tid: i64) -> Result<()> {
    let saved = c.execute(
        "INSERT INTO audit_logs(session_id,turn_id,action,detail)
         SELECT ?1,?2,'turn.cancel',json_object('source','pet')
         WHERE (SELECT count(*)=1 AND min(id)=?2 AND max(NOT inherited)=1
                FROM turns WHERE session_id=?1 AND status='running')
           AND NOT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action='turn.cancel')",
        [sid, tid],
    )?;
    if saved != 1 {
        return Err(fail(409, "当前轮次已变化，请刷新后再停止"));
    }
    Ok(())
}

pub(crate) fn session(c: &Connection, sid: i64) -> Result {
    single(sessions(c, "WHERE s.id=?", [sid], false)?, "会话不存在")
}
fn project(c: &Connection, pid: i64) -> Result {
    single(
        rows(c, &format!("{PROJECT} WHERE id=?"), [pid])?,
        "项目不存在",
    )
}
fn projects(c: &Connection, i: &Input) -> Result {
    let request = i.method.as_str();
    if i.route == "/api/projects" && request == "GET" {
        return Ok(V::Array(rows(
            c,
            &format!("{PROJECT} WHERE (? OR archived=0) ORDER BY pinned DESC,updated_at DESC"),
            [i.flag("include_archived")?],
        )?));
    }
    let id = if request == "POST" {
        None
    } else {
        Some(i.id("project_id")?)
    };
    if request == "GET" {
        return project(c, id.unwrap());
    }
    let name = i.text("name")?;
    let icon = i.text("icon")?;
    let color = i.text("color")?;
    let rules = i.body.get("rules_docs").filter(|v| !v.is_null());
    let scan = i.boolean("auto_scan_rules")?;
    if icon.is_some_and(|s| s.chars().count() > 40)
        || color.is_some_and(|s| s.chars().count() > 20)
        || rules
            .is_some_and(|v| !v.is_array() || v.as_array().unwrap().iter().any(|v| !v.is_string()))
    {
        return Err(fail(422, "项目外观或规则格式不正确"));
    }
    if let Some(pid) = id {
        let has_icon = i.body.get("icon").is_some();
        let has_color = i.body.get("color").is_some();
        c.execute("UPDATE projects SET name=coalesce(?1,name),rules_docs=coalesce(?2,rules_docs),auto_scan_rules=coalesce(?3,auto_scan_rules),pinned=coalesce(?4,pinned),archived=coalesce(?5,archived),icon=CASE WHEN ?9 THEN ?6 ELSE icon END,color=CASE WHEN ?10 THEN ?7 ELSE color END,updated_at=CURRENT_TIMESTAMP WHERE id=?8",params![name,rules,scan,i.boolean("pinned")?,i.boolean("archived")?,icon,color,pid,has_icon,has_color])?;
        return project(c, pid);
    }
    let raw = i.required("path")?;
    let path = std::path::Path::new(raw);
    if !path.is_dir() {
        return Err(fail(400, format!("工作目录不存在: {raw}")));
    }
    let normalized = path
        .canonicalize()
        .map_err(|_| fail(400, "无法打开工作目录"))?;
    let absolute = normalized.to_string_lossy();
    let absolute = absolute.strip_prefix(r"\\?\").unwrap_or(&absolute);
    let existing = rows(c, &format!("{PROJECT} WHERE path=?"), [absolute])?.pop();
    if let Some(old) = existing {
        let pid = old["id"].as_i64().unwrap();
        if old["archived"] == true {
            let mut err = fail(409, "该项目已归档，是否恢复并打开？");
            err.1["detail"] = json!({"code":"project_archived","message":"该项目已归档，是否恢复并打开？","project_id":pid,"name":old["name"],"path":absolute});
            return Err(err);
        }
        if icon.is_none() && color.is_none() {
            return Ok(old);
        }
        c.execute("UPDATE projects SET icon=coalesce(?,icon),color=coalesce(?,color),updated_at=CURRENT_TIMESTAMP WHERE id=?",params![icon,color,pid])?;
        return project(c, pid);
    }
    let name = name
        .filter(|s| !s.is_empty())
        .or_else(|| path.file_name()?.to_str())
        .unwrap_or(absolute);
    c.execute("INSERT INTO projects(name,path,rules_docs,auto_scan_rules,pinned,archived,is_worktree,icon,color) VALUES(?,?,?,?,0,0,0,?,?)",params![name,absolute,rules,scan.unwrap_or(true),icon,color])?;
    project(c, c.last_insert_rowid())
}
fn side(c: &Connection, sid: i64, book: &SessionBook, delta: &mut SessionDelta) -> Result {
    let parent = single(
        rows(
            c,
            "SELECT project_id,side_parent_id,model_id,worktree_path,permission_mode,
        approval_mode,reasoning_effort FROM sessions WHERE id=?",
            [sid],
        )?,
        "会话不存在",
    )?;
    if !parent["side_parent_id"].is_null() {
        return Err(fail(
            400,
            "子会话不能再创建会话：需要更多执行力时，把需求写进汇报交给主代理",
        ));
    }
    let pid = parent["project_id"]
        .as_i64()
        .ok_or_else(|| fail(400, "该会话没有所属项目，无法开启侧边会话"))?;
    let id = book.insert_session(c,
        "project_id,title,title_source,status,pinned,permission_mode,approval_mode,
         reasoning_effort,model_id,worktree_path,side_parent_id,side_kind,last_prompt_tokens,goal_status,goal_turns_used",
        "?,'侧边会话','named','active',0,?,?,?,?,?,?,'side',0,'none',0",
        params![pid,execution(parent["permission_mode"].as_str().unwrap_or_default()),approval(parent["approval_mode"].as_str().unwrap_or_default()),
        effort(parent["reasoning_effort"].as_str()),parent["model_id"].as_i64(),parent["worktree_path"].as_str().filter(|v|!v.is_empty()),sid])?;
    delta.born(EntityKey::Session(id));
    session(c, id)
}
fn create(c: &Connection, i: &Input, book: &SessionBook, delta: &mut SessionDelta) -> Result {
    let pid = i
        .number("project_id")?
        .ok_or_else(|| invalid("body", "project_id", "missing", i.body.clone()))?;
    let goal = i
        .text("goal_text")?
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(2000).collect::<String>());
    let when = if goal.is_some() { Some(now(c)?) } else { None };
    let id = book.insert_session(c,
        "project_id,title,status,pinned,permission_mode,approval_mode,reasoning_effort,model_id,last_prompt_tokens,goal_text,goal_status,goal_turns_used,goal_created_at",
        "?,?,'active',0,?,?,?,?,0,?,?,0,?",
        params![pid,i.text("title")?,execution(i.text("permission_mode")?.unwrap_or_default()),approval(i.text("approval_mode")?.unwrap_or_default()),effort(i.text("reasoning_effort")?),i.number("model_id")?,goal,if goal.is_some(){"active"}else{"none"},when])?;
    delta.born(EntityKey::Session(id));
    session(c, id)
}
// This exception is only for the existing archive button's status-only PATCH.
// Match the real Rust/Python draft layout without relying on the draft label
// alone. The caller is already on the session writer; no runtime job is touched.
fn registered_project_path(path: &str) -> bool {
    use std::path::{Component, Path};
    let parsed = Path::new(path);
    if !parsed.is_absolute() || path.trim() != path || path.chars().any(char::is_control)
        || path.split(['/', '\\']).any(|part| part == "." || part == "..")
    {
        return false;
    }
    let mut parts = parsed.components();
    #[cfg(windows)]
    if !matches!(parts.next(), Some(Component::Prefix(prefix))
        if matches!(prefix.kind(), std::path::Prefix::Disk(_)))
    {
        return false;
    }
    matches!(parts.next(), Some(Component::RootDir))
        && parts.all(|part| matches!(part, Component::Normal(_)))
}

fn can_keep_drafts_on_archive(c: &Connection, i: &Input, sid: i64, book: &SessionBook) -> bool {
    if !i.body.as_object().is_some_and(|body| body.len() == 1)
        || i.body["status"] != "archived"
        || !book.get(EntityKey::Session(sid)).is_some_and(|life| life.phase() == Phase::Live)
    {
        return false;
    }
    c.query_row(
        r#"WITH roots AS (
             SELECT id FROM workflow_runs
             WHERE session_id=?1 AND parent_run_id IS NULL AND kind='program' AND status='draft'
           ), flows AS (
             SELECT f.id FROM workflow_runs f JOIN roots r ON r.id=f.parent_run_id
           ), draft AS (
             SELECT id FROM roots UNION ALL SELECT id FROM flows
           )
           SELECT p.path FROM sessions s JOIN projects p ON p.id=s.project_id
           WHERE s.id=?1 AND s.status='active' AND s.side_parent_id IS NULL AND s.side_kind IS NULL
             AND s.fork_parent_id IS NULL AND coalesce(s.worktree_path,'')=''
             AND p.id>0 AND p.archived IS 0 AND p.is_worktree IS 0 AND p.parent_project_id IS NULL
             AND typeof(p.path)='text'
           AND EXISTS(SELECT 1 FROM roots)
           AND NOT EXISTS(SELECT 1 FROM turns WHERE session_id=?1
             AND coalesce(status,'') NOT IN ('completed','failed','cancelled','rolled_back'))
           AND NOT EXISTS(SELECT 1 FROM tasks WHERE session_id=?1
             AND coalesce(status,'') NOT IN ('done','failed','cancelled'))
           AND NOT EXISTS(SELECT 1 FROM agents WHERE session_id=?1
             AND coalesce(status,'') NOT IN ('idle','done','failed','terminated','cancelled'))
           AND NOT EXISTS(SELECT 1 FROM tool_calls WHERE session_id=?1
             AND coalesce(status,'') NOT IN ('done','failed','cancelled','completed','success','error'))
           AND NOT EXISTS(SELECT 1 FROM workflow_runs r WHERE r.session_id=?1 AND
             (coalesce(r.status,'') NOT IN ('draft','done','succeeded','failed','cancelled')
               OR (r.status='draft' AND NOT EXISTS(SELECT 1 FROM draft d WHERE d.id=r.id))))
           AND NOT EXISTS(SELECT 1 FROM roots r WHERE NOT EXISTS(
             SELECT 1 FROM workflow_runs f WHERE f.parent_run_id=r.id))
           AND NOT EXISTS(SELECT 1 FROM flows f JOIN workflow_runs r ON r.id=f.id WHERE
             r.session_id IS NOT ?1 OR r.kind IS NOT 'flow'
             OR NOT EXISTS(SELECT 1 FROM workflow_nodes n WHERE n.run_id=r.id)
             OR EXISTS(SELECT 1 FROM workflow_runs child WHERE child.parent_run_id=r.id))
           AND NOT EXISTS(SELECT 1 FROM draft d JOIN workflow_runs r ON r.id=d.id WHERE
             r.status IS NOT 'draft' OR r.started_at IS NOT NULL OR r.finished_at IS NOT NULL
             OR r.pause_kind IS NOT NULL OR r.paused_at IS NOT NULL
             OR r.resume_count IS NOT 0 OR r.rework_total IS NOT 0 OR r.token_used IS NOT 0
             OR NOT ((r.origin_turn_id IS NULL AND r.last_turn_id IS NULL)
               OR EXISTS(SELECT 1 FROM turns t JOIN messages m ON m.id=t.user_message_id
                 WHERE r.origin_turn_id>0 AND r.last_turn_id=r.origin_turn_id AND t.id=r.origin_turn_id
                   AND t.session_id=?1 AND t.inherited IS 0
                   AND t.status IN ('completed','failed','cancelled')
                   AND m.session_id=?1 AND m.turn_id=t.id AND m.thread_id IS NULL AND m.deleted IS 0
                   AND m.sender_type='user'
                    -- Inspect only the primary-key user row, not unrelated
                    -- history; use the outline's automatic-header exclusions.
                    AND CASE WHEN typeof(m.content)='text' AND octet_length(m.content)<=1048576 THEN
                      CASE WHEN json_valid(m.content) THEN
                        CASE WHEN json_type(m.content)='object' THEN
                          json_type(m.content,'$.workflow_wakeup') IS NOT 'true'
                          AND json_type(m.content,'$.subagent_wakeup') IS NOT 'true'
                          AND json_type(m.content,'$.goal_continuation') IS NOT 'true'
                        ELSE 0 END
                      ELSE 0 END
                    ELSE 0 END)))
           AND NOT EXISTS(SELECT 1 FROM draft d JOIN workflow_nodes n ON n.run_id=d.id WHERE
             NOT EXISTS(SELECT 1 FROM flows f WHERE f.id=n.run_id)
             OR n.status IS NOT 'pending' OR n.agent_id IS NOT NULL OR n.attempt_no IS NOT 0
             OR n.rework_round IS NOT 0 OR n.updated_seq IS NOT 0 OR n.token_used IS NOT 0
             OR n.started_at IS NOT NULL OR n.finished_at IS NOT NULL
             OR n.next_retry_at IS NOT NULL OR n.last_heartbeat_at IS NOT NULL
             OR EXISTS(SELECT 1 FROM agents a WHERE a.workflow_node_id=n.id)
             OR EXISTS(SELECT 1 FROM workflow_attempts a WHERE a.node_id=n.id)
             OR EXISTS(SELECT 1 FROM workflow_tool_calls tc WHERE tc.node_id=n.id))
           AND NOT EXISTS(SELECT 1 FROM audit_logs a WHERE a.session_id=?1
             AND a.action='native.workflow.start' AND CASE WHEN json_valid(a.detail) THEN
               CASE WHEN json_type(a.detail,'$.run_id')='integer'
                 AND json_extract(a.detail,'$.run_id')>0 THEN
                   EXISTS(SELECT 1 FROM draft d WHERE d.id=json_extract(a.detail,'$.run_id'))
                 ELSE 1 END ELSE 1 END)
           AND NOT EXISTS(SELECT 1 FROM roots r WHERE NOT EXISTS(
             SELECT 1 FROM workflow_events e WHERE e.run_id=r.id AND e.seq=1
               AND e.type='workflow.log.appended' AND e.node_key IS NULL
               AND CASE WHEN json_valid(e.payload_json) THEN
                 instr(json_extract(e.payload_json,'$.text'),'已创建工作流计划：')=1
               ELSE 0 END))
           AND NOT EXISTS(SELECT 1 FROM draft d JOIN workflow_events e ON e.run_id=d.id
             WHERE CASE WHEN e.node_key IS NULL AND json_valid(e.payload_json) THEN
               CASE WHEN e.type='workflow.log.appended' THEN
                 CASE WHEN json_type(e.payload_json,'$.text')='text' THEN
                   NOT (instr(json_extract(e.payload_json,'$.text'),'已创建工作流计划：')=1
                     OR json_extract(e.payload_json,'$.text') LIKE '子工作流『%』改用模板『%』')
                 ELSE 1 END
               WHEN e.type='workflow.run.updated' THEN
                 json_extract(e.payload_json,'$.status') IS NOT 'draft'
                 OR json_extract(e.payload_json,'$.session_id') IS NOT ?1
               ELSE 1 END ELSE 1 END)"#,
        [sid],
        |row| row.get::<_, String>(0),
    )
    // Missing or inconsistent proof must keep the pre-existing 409.
    .optional()
    .ok()
    .flatten()
    .is_some_and(|path| registered_project_path(&path))
}

fn patch(c: &Connection, i: &Input, sid: i64, book: &SessionBook) -> Result {
    let mode = i
        .text("permission_mode")?
        .filter(|s| !s.is_empty())
        .map(execution);
    let policy = i
        .text("approval_mode")?
        .filter(|s| !s.is_empty())
        .map(approval);
    let pin = i.boolean("pinned")?;
    let status = i.text("status")?;
    if status == Some("archived")
        && c.query_row(
            "SELECT EXISTS(SELECT 1 FROM workflow_runs WHERE session_id=? AND status IN ('running','waiting_human','paused','draft'))",
            [sid], |r| r.get::<_, bool>(0),
        )?
        && !can_keep_drafts_on_archive(c, i, sid, book)
    {
        return Err(fail(409, "请先结束关联工作流，再归档会话"));
    }
    let has_model_id = i.body.get("model_id").is_some();
    let has_effort = i.body.get("reasoning_effort").is_some();
    c.execute("UPDATE sessions SET title=coalesce(?1,title),model_id=CASE WHEN ?10 THEN ?2 ELSE model_id END,pinned=coalesce(?3,pinned),pinned_at=CASE WHEN ?3=1 AND pinned=0 THEN ?4 WHEN ?3=0 AND pinned=1 THEN NULL ELSE pinned_at END,status=coalesce(?5,status),permission_mode=coalesce(?6,permission_mode),approval_mode=coalesce(?7,approval_mode),reasoning_effort=CASE WHEN ?11 THEN ?8 ELSE reasoning_effort END,updated_at=CURRENT_TIMESTAMP WHERE id=?9",params![i.text("title")?,i.number("model_id")?,pin,now(c)?,status,mode,policy,effort(i.text("reasoning_effort")?),sid,has_model_id,has_effort])?;
    session(c, sid)
}
pub fn handle(c: &Connection, i: &Input, book: &SessionBook, delta: &mut SessionDelta) -> Result {
    if i.route.starts_with("/api/projects") {
        return projects(c, i);
    }
    match i.route {
        "/api/sessions" if i.method == "POST" => create(c, i, book, delta),
        "/api/sessions" => {
            let project = i.int("project_id")?;
            let include = i.flag("include_archived")?;
            if i.flag("archived_only")? {
                return Ok(V::Array(match project {
                    Some(pid) => session_cards(c, ARCHIVED_PROJECT, [pid], true)?,
                    None => session_cards(c, ARCHIVED_ALL, [], true)?,
                }));
            }
            Ok(V::Array(session_cards(
                c,
                if project.is_some() {
                    MAIN_PROJECT
                } else {
                    MAIN_ALL
                },
                params![project, include],
                true,
            )?))
        }
        "/api/sessions/subsession-index" => Ok(V::Array(match i.int("project_id")? {
            Some(project) => session_cards(c, CHILD_PROJECT, [project], false)?,
            None => session_cards(c, CHILD_ALL, [], false)?,
        })),
        "/api/sessions/{session_id}/side-sessions" if i.method == "POST" => {
            side(c, i.id("session_id")?, book, delta)
        }
        "/api/sessions/{session_id}/side-sessions" => {
            let sid = i.id("session_id")?;
            session(c, sid)?;
            Ok(V::Array(session_cards(
                c,
                "WHERE s.side_parent_id=? AND (s.side_kind='side' OR s.side_kind IS NULL) ORDER BY s.id",
                [sid],
                false,
            )?))
        }
        "/api/sessions/{session_id}/fork" => crate::fork::fork(c, i, book, delta),
        "/api/sessions/{session_id}/fork-history" => {
            let mut row = single(
                rows(
                    c,
                    r#"SELECT fork_snapshot AS "history#json" FROM sessions WHERE id=?"#,
                    [i.id("session_id")?],
                )?,
                "会话不存在",
            )?;
            Ok(if row["history"].is_null() {
                json!({})
            } else {
                row["history"].take()
            })
        }
        "/api/sessions/{session_id}/rename" => {
            let sid = i.id("session_id")?;
            let name = i
                .query
                .get("title")
                .ok_or_else(|| invalid("query", "title", "missing", V::Null))?;
            c.execute("UPDATE sessions SET title=?,title_source='manual',updated_at=CURRENT_TIMESTAMP WHERE id=?",params![name,sid])?;
            session(c, sid)
        }
        "/api/sessions/{session_id}" if i.method == "PATCH" => patch(c, i, i.id("session_id")?, book),
        _ => session(c, i.id("session_id")?),
    }
}

#[cfg(test)]
#[path = "session_card_tests.rs"]
mod card_tests;

#[cfg(test)]
#[test]
fn batch_activity_replaces_only_a_literal_blank() {
    let created = json!("2026-12-01T00:00:00");
    for (latest, expected) in [
        (json!(""), created.clone()),
        (json!(" "), json!(" ")),
        (json!("2026-12-02T00:00:00"), json!("2026-12-02T00:00:00")),
        (V::Null, V::Null),
    ] {
        let mut row = json!({
            "id": 8, "created_at": created, "last_activity_at": latest,
            "status": "archived", "workflow_state": null
        });
        card_activity(&mut row);
        assert_eq!(row["last_activity_at"], expected);
        assert_eq!(row["created_at"], created);
        assert_eq!(row["id"], 8);
        assert_eq!(row["status"], "archived");
        assert!(row["workflow_state"].is_null());
    }
}


#[cfg(test)]
mod draft_archive_tests {
    use super::*;

    fn fixture() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            r#"CREATE TABLE projects(id INTEGER PRIMARY KEY,path TEXT,archived INTEGER,is_worktree INTEGER,parent_project_id INTEGER);
               CREATE TABLE sessions(id INTEGER PRIMARY KEY,project_id INTEGER,status TEXT,side_parent_id INTEGER,side_kind TEXT,fork_parent_id INTEGER,worktree_path TEXT);
               CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id INTEGER,status TEXT,inherited INTEGER DEFAULT 0,user_message_id INTEGER);
               CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id INTEGER,turn_id INTEGER,thread_id INTEGER,deleted INTEGER,sender_type TEXT,content TEXT);
               CREATE TABLE tool_calls(session_id INTEGER,status TEXT);
               CREATE TABLE workflow_tool_calls(node_id INTEGER);
               CREATE TABLE tasks(session_id INTEGER,status TEXT);
               CREATE TABLE agents(session_id INTEGER,status TEXT,workflow_node_id INTEGER);
               CREATE TABLE workflow_runs(id INTEGER PRIMARY KEY,session_id INTEGER,parent_run_id INTEGER,kind TEXT,status TEXT,
                 started_at TEXT,finished_at TEXT,pause_kind TEXT,paused_at TEXT,resume_count INTEGER DEFAULT 0,rework_total INTEGER DEFAULT 0,token_used INTEGER DEFAULT 0,
                 origin_turn_id INTEGER,last_turn_id INTEGER);
               CREATE TABLE workflow_nodes(id INTEGER PRIMARY KEY,run_id INTEGER,status TEXT,agent_id INTEGER,
                 attempt_no INTEGER DEFAULT 0,rework_round INTEGER DEFAULT 0,updated_seq INTEGER DEFAULT 0,token_used INTEGER DEFAULT 0,
                 started_at TEXT,finished_at TEXT,next_retry_at TEXT,last_heartbeat_at TEXT);
               CREATE TABLE workflow_attempts(node_id INTEGER);
               CREATE TABLE audit_logs(session_id INTEGER,action TEXT,detail TEXT);
               CREATE TABLE workflow_events(run_id INTEGER,seq INTEGER,type TEXT,node_key TEXT,payload_json TEXT);
               INSERT INTO projects VALUES(1,'',0,0,NULL);
               INSERT INTO sessions(id,project_id,status) VALUES(1,1,'active'),(2,1,'active');
               INSERT INTO turns(id,session_id,status,user_message_id) VALUES(3,1,'completed',4),(5,2,'running',NULL);
               INSERT INTO messages VALUES(4,1,3,NULL,0,'user','{"text":"旧主会话用户发言"}');
               INSERT INTO tool_calls VALUES(1,'done'),(2,'pending');
               INSERT INTO tasks VALUES(1,'done'),(2,'pending');
               INSERT INTO agents VALUES(1,'idle',NULL),(2,'running',NULL);
               INSERT INTO workflow_runs(id,session_id,parent_run_id,kind,status)
                 VALUES(11,1,NULL,'program','draft'),(12,1,11,'flow','draft'),
                       (21,2,NULL,'program','running');
               INSERT INTO workflow_nodes(id,run_id,status) VALUES(13,12,'pending');
               INSERT INTO workflow_events VALUES
                 (11,1,'workflow.log.appended',NULL,'{"text":"已创建工作流计划：测试"}'),
                 (11,2,'workflow.log.appended',NULL,'{"text":"子工作流『核查』改用模板『备选』"}'),
                 (11,3,'workflow.run.updated',NULL,'{"status":"draft","session_id":1}');"#,
        )
        .unwrap();
        let path = if cfg!(windows) { r"D:\registered-project" } else { "/registered-project" };
        c.execute("UPDATE projects SET path=? WHERE id=1", [path]).unwrap();
        c
    }

    fn request(body: V) -> Input {
        Input {
            route: "/api/sessions/{session_id}",
            method: "PATCH".to_owned(),
            ids: [("session_id".to_owned(), "1".to_owned())].into(),
            query: Default::default(),
            body,
        }
    }

    #[test]
    fn pristine_draft_is_preserved_without_giving_mixed_requests_an_exception() {
        let c = fixture();
        let status = request(json!({"status":"archived"}));
        let book = SessionBook::with_test_entities([EntityKey::Session(1), EntityKey::Session(2)]);
        assert!(can_keep_drafts_on_archive(&c, &status, 1, &book));
        assert!(!can_keep_drafts_on_archive(&c, &status, 2, &book));
        assert!(!can_keep_drafts_on_archive(&c, &status, 1, &SessionBook::default()));
        assert!(!can_keep_drafts_on_archive(&c,
            &request(json!({"status":"archived","title":"rename"})), 1, &book));
        c.execute("UPDATE workflow_runs SET origin_turn_id=3,last_turn_id=3 WHERE id=11", []).unwrap();
        let before = c.total_changes();
        assert!(can_keep_drafts_on_archive(&c, &status, 1, &book));
        assert_eq!(c.total_changes(), before);
    }

    #[test]
    fn activity_or_uncertain_draft_ownership_keeps_the_original_blocker() {
        let c = fixture();
        let status = request(json!({"status":"archived"}));
        let book = SessionBook::with_test_entities([EntityKey::Session(1)]);
        c.execute("UPDATE workflow_runs SET origin_turn_id=3,last_turn_id=3 WHERE id=11", []).unwrap();
        assert!(can_keep_drafts_on_archive(&c, &status, 1, &book));
        for sql in [
            "UPDATE sessions SET status='archived' WHERE id=1",
            "UPDATE sessions SET side_parent_id=2 WHERE id=1",
            "UPDATE sessions SET worktree_path='other' WHERE id=1",
            "UPDATE projects SET archived=1 WHERE id=1",
            "INSERT INTO turns(id,session_id,status) VALUES(9,1,'running')",
            "INSERT INTO tool_calls VALUES(1,'pending')",
            "UPDATE projects SET path='relative' WHERE id=1",
            "UPDATE workflow_runs SET origin_turn_id=3,last_turn_id=5 WHERE id=11",
            "UPDATE workflow_runs SET origin_turn_id=5,last_turn_id=5 WHERE id=11",
            "UPDATE workflow_runs SET origin_turn_id=99,last_turn_id=99 WHERE id=11",
            "UPDATE messages SET content=json_object('text','auto','workflow_wakeup',json('true')) WHERE id=4",
            "UPDATE messages SET content=json_object('text','auto','subagent_wakeup',json('true')) WHERE id=4",
            "UPDATE messages SET content=json_object('text','auto','goal_continuation',json('true')) WHERE id=4",
            "UPDATE messages SET content='{' WHERE id=4",
            "UPDATE messages SET content='[1]' WHERE id=4",
            "INSERT INTO tasks VALUES(1,'pending')",
            "INSERT INTO agents VALUES(1,'running',NULL)",
            "INSERT INTO agents VALUES(2,'done',13)",
            "UPDATE workflow_runs SET session_id=2 WHERE id=12",
            "UPDATE workflow_runs SET status='waiting_human' WHERE id=11",
            "UPDATE workflow_runs SET started_at='already-started' WHERE id=11",
            "UPDATE workflow_nodes SET status='queued' WHERE id=13",
            "INSERT INTO workflow_attempts VALUES(13)",
            "INSERT INTO workflow_tool_calls VALUES(13)",
            "DELETE FROM workflow_events WHERE run_id=11 AND seq=1",
            "INSERT INTO audit_logs VALUES(1,'native.workflow.start','{')",
            "INSERT INTO audit_logs VALUES(1,'native.workflow.start','{\"run_id\":11}')",
            "INSERT INTO workflow_events VALUES(11,4,'workflow.run.updated',NULL,'{')",
            "INSERT INTO workflow_events VALUES(11,4,'workflow.gate.opened','gate','{}')",
            "INSERT INTO workflow_events VALUES(11,4,'workflow.log.appended',NULL,'{\"text\":\"工作流开始执行\"}')",
        ] {
            c.execute_batch("SAVEPOINT sample").unwrap();
            c.execute_batch(sql).unwrap();
            assert!(!can_keep_drafts_on_archive(&c, &status, 1, &book), "{sql}");
            c.execute_batch("ROLLBACK TO sample; RELEASE sample").unwrap();
        }
        assert!(can_keep_drafts_on_archive(&c, &status, 1, &book));
    }
}
