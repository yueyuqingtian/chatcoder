//! 短事务读取写盘链和影响面，交还连接后检查项目内文件。文件与会话回退共享提交回执。
use crate::{
    App, comparison, files,
    input::Input,
    prefix::{id, list},
    reviews,
    store::*,
};
use ring::digest::{SHA1_FOR_LEGACY_USE_ONLY, digest};
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::Path,
    time::Duration,
};
const MAX_BYTES: u64 = 32 * 1024 * 1024;
const MAX_FILE: u64 = 8 * 1024 * 1024;
const MODIFIED: &str = "文件在本轮结束后被修改过，撤销会覆盖后续改动";
const DELETED: &str = "文件在本轮之后已被删除，无法恢复到本轮之前的状态";
const RECREATED: &str = "本轮删除了该文件，之后它又被重新创建（或恢复）了，撤销会覆盖现有文件";
const CHAIN: &str = "文件在相邻两轮或同轮修改之间发生变化，无法安全撤销";
const BACKUP: &str = "缺少写盘前备份，无法恢复该文件";
const RAW_BACKUP: &str = "旧版或超限记录缺少可校验原始字节，无法自动撤销，请手动核对";
const UNVERIFIED: &str = "变更记录不完整，无法校验文件状态";
const UNSAFE: &str = "路径不在当前工作区内，无法撤销";
const RO: &str = "继承的历史记录仅供查看，请发送新消息继续";
fn large() -> Fault {
    fail(413, "回滚范围过大，请缩小范围后重试")
}
#[derive(PartialEq, Clone)]
pub(crate) struct Base {
    pub sid: i64,
    pub tid: i64,
    pub workspace: String,
    user: Option<i64>,
}
impl Base {
    fn get(c: &Connection, tid: i64, write: bool) -> Result<Base> {
        let inherited = c
            .query_row("SELECT inherited FROM turns WHERE id=?", [tid], |r| {
                r.get::<_, bool>(0)
            })
            .optional()?;
        if inherited == Some(true) {
            return Err(fail(409, RO));
        }
        let (sid,workspace,user,rolled)=c.query_row("SELECT x.session_id,coalesce(nullif(s.worktree_path,''),p.path,''),x.user_message_id,x.rolled_back
   FROM turn_snapshots x JOIN turns t ON t.id=x.turn_id AND t.session_id=x.session_id JOIN sessions s ON s.id=x.session_id
   LEFT JOIN projects p ON p.id=s.project_id WHERE x.turn_id=?",[tid],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get::<_,bool>(3)?)))
   .optional()?.ok_or_else(||if write{fail(400,"无可回滚的快照")}else{fail(404,"该 turn 无快照")})?;
        if rolled {
            return Err(fail(400, "该 turn 已回滚，不可重复操作"));
        }
        Ok(Base {
            sid,
            tid,
            workspace,
            user,
        })
    }
}
#[derive(PartialEq, Clone)]
pub(crate) struct Plan {
    pub base: Base,
    affected: V,
    pub writes: Vec<V>,
    pub snapshots: Vec<V>,
}
pub(crate) fn read(c: &Connection, tid: i64) -> Result<Plan> {
    let base = Base::get(c, tid, false)?;
    let sid = base.sid;
    let no_earlier_turns: bool = c.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND id<?2 AND status!='rolled_back')",
        [sid, tid],
        |r| r.get(0),
    )?;
    let affected = c.query_row(
        "SELECT
          (SELECT count(*) FROM tasks WHERE session_id=?1 AND turn_id>=?2 AND status IN ('proposed','pending','running')),
          (SELECT count(*) FROM messages WHERE session_id=?1 AND turn_id>=?2 AND NOT deleted),
          (SELECT count(*) FROM workflow_runs WHERE session_id=?1 AND parent_run_id IS NULL
            AND status IN ('draft','waiting_human','paused')
            AND (origin_turn_id>=?2 OR last_turn_id>=?2 OR (?3 AND origin_turn_id IS NULL AND last_turn_id IS NULL))),
          (SELECT count(*) FROM agents WHERE kind='sub' AND session_id=?1 AND turn_id>=?2)",
        params![sid, tid, no_earlier_turns],
        |r| {
            Ok(json!({
                "tasks": r.get::<_, i64>(0)?,
                "messages": r.get::<_, i64>(1)?,
                "workflows": r.get::<_, i64>(2)?,
                "subagents": r.get::<_, i64>(3)?,
            }))
        },
    )?;
    // Native exact-byte snapshots use a dual reserved marker in the existing
    // nullable diff-window fields; old windows remain display-only.
    let raw_column = "CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN substr(diff_before,27) END";
    let size_sql = format!("SELECT count(*), coalesce(sum(length(cast(coalesce(old_content,'') as blob))+length(cast(coalesce(new_content,'') as blob))+length(cast(coalesce({raw_column},'') as blob))),0)
    FROM rollback_writes WHERE session_id=? AND turn_id>=?");
    let (n,size)=c.query_row(&size_sql,[sid,tid],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?)))?;
    if n > 2048 || size > MAX_BYTES as i64 {
        return Err(large());
    }
    let (sn,ss)=c.query_row("SELECT count(*), coalesce(sum(length(cast(coalesce(file_list,'') as blob))+length(cast(coalesce(new_files,'') as blob))),0)
    FROM turn_snapshots WHERE session_id=? AND turn_id>=?",[sid,tid],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?)))?;
    if sn > 4096 || ss > MAX_BYTES as i64 {
        return Err(large());
    }
    let writes = rows(
        c,
        &format!(r#"SELECT turn_id,path,op,old_content,new_content,before_hash,after_hash,{raw_column} AS before_bytes,binary AS "binary#bool" FROM rollback_writes
   WHERE session_id=? AND turn_id>=? AND NOT EXISTS(SELECT 1 FROM turn_snapshots x
   WHERE x.session_id=rollback_writes.session_id AND x.turn_id=rollback_writes.turn_id AND x.rolled_back) ORDER BY id"#),
        [sid, tid],
    )?;
    let snapshots = rows(
        c,
        r#"SELECT turn_id,file_list AS "files#json",new_files AS "new#json" FROM turn_snapshots
   WHERE session_id=? AND turn_id>=? AND NOT rolled_back ORDER BY id"#,
        [sid, tid],
    )?;
    Ok(Plan {
        base,
        affected,
        writes,
        snapshots,
    })
}
#[derive(Default)]
struct File {
    exists: bool,
    text: Option<String>,
    sha: String,
}
fn disk(root: &Path, name: &str, binary: bool, budget: &mut u64) -> Result<File> {
    let path = comparison::named(root, name)?;
    let file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(File::default()),
        Err(_) => return Err(fail(409, UNVERIFIED)),
    };
    let info = file.metadata().map_err(|_| fail(409, UNVERIFIED))?;
    if !info.is_file() {
        return Err(fail(409, UNVERIFIED));
    }
    let cap = MAX_FILE.min(*budget);
    if info.len() > cap {
        return Err(large());
    }
    let mut bytes = Vec::with_capacity(info.len() as usize);
    file.take(cap + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| fail(409, UNVERIFIED))?;
    if bytes.len() as u64 > cap {
        return Err(large());
    }
    *budget -= bytes.len() as u64;
    let sha = digest(&SHA1_FOR_LEGACY_USE_ONLY, &bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let text = if binary {
        None
    } else {
        let n = bytes.len() as u64;
        files::decode(bytes, n, cap).ok().map(|p| p.0)
    };
    Ok(File {
        exists: true,
        text,
        sha,
    })
}
fn op(rec: &V) -> &str {
    rec["op"].as_str().unwrap_or_else(|| {
        if rec["binary"] == true {
            "modify"
        } else if rec["new_content"].is_null() && rec["old_content"].is_string() {
            "delete"
        } else if rec["old_content"].is_null() && rec["new_content"].is_string() {
            "create"
        } else {
            "modify"
        }
    })
}
fn conflict(source: &File, history: &[&V]) -> Option<&'static str> {
    let last = history.last()?;
    if op(last) == "delete" {
        if source.exists {
            return Some(RECREATED);
        }
    } else if !source.exists {
        return Some(DELETED);
    } else if let Some(hash) = last["after_hash"].as_str().filter(|s| !s.is_empty()) {
        if hash != source.sha {
            return Some(MODIFIED);
        }
    } else if last["binary"] == true {
        return Some(UNVERIFIED);
    } else if let Some(text) = last["new_content"].as_str() {
        match source.text.as_deref() {
            None => return Some(UNVERIFIED),
            Some(v) if v != text => return Some(MODIFIED),
            _ => {}
        }
    }
    for pair in history.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        if (op(a) == "delete") != (op(b) == "create") {
            return Some(CHAIN);
        }
        if op(a) == "delete" {
            continue;
        }
        if a["after_hash"].is_string() && b["before_hash"].is_string() {
            if a["after_hash"] != b["before_hash"] {
                return Some(CHAIN);
            }
        } else if a["new_content"].is_string() && b["old_content"].is_string() {
            if a["new_content"] != b["old_content"] {
                return Some(CHAIN);
            }
        } else {
            return Some(UNVERIFIED);
        }
    }
    None
}
pub(crate) fn preview(plan: Plan) -> Result {
    let mut files = vec![];
    let mut conflicts = vec![];
    let tid = plan.base.tid;
    if !plan.base.workspace.is_empty() {
        let root = Path::new(&plan.base.workspace)
            .canonicalize()
            .map_err(|_| fail(409, "工作区不可用"))?;
        let mut order = vec![];
        let mut history = HashMap::<String, Vec<&V>>::new();
        let mut recorded = HashSet::new();
        let mut incomplete = HashSet::new();
        let mut backups = HashMap::new();
        for rec in plan.writes.iter().rev() {
            let name = reviews::project_key(
                &plan.base.workspace,
                rec["path"].as_str().unwrap_or_default(),
            );
            recorded.insert((id(&rec["turn_id"]), name.clone()));
            let group = history.entry(name.clone()).or_default();
            if group.is_empty() {
                order.push(name)
            }
            group.push(rec);
        }
        for snap in &plan.snapshots {
            for item in list(&snap["files"]).iter().chain(list(&snap["new"])) {
                let Some(raw) = item["path"].as_str().or_else(|| item.as_str()) else {
                    continue;
                };
                let name = reviews::project_key(&plan.base.workspace, raw);
                let key = (id(&snap["turn_id"]), name.clone());
                if !recorded.contains(&key) {
                    if !history.contains_key(&name) {
                        order.push(name.clone());
                        history.insert(name.clone(), vec![]);
                    }
                    incomplete.insert(name);
                } else if let Some(path) = item["ckpt"].as_str() {
                    backups.insert(key, path);
                }
            }
        }
        if order.len() > 512 {
            return Err(large());
        }
        let mut budget = MAX_BYTES;
        for name in order {
            let mut group = history.remove(&name).unwrap_or_default();
            group.reverse();
            let binary = group.iter().any(|w| w["binary"] == true);
            let (source, mut reason) = match disk(&root, &name, binary, &mut budget) {
                Ok(file) => (file, None),
                Err(err) if err.0.as_u16() == 413 => return Err(err),
                Err(err) => (
                    File::default(),
                    Some(if err.0.as_u16() == 403 {
                        UNSAFE
                    } else {
                        UNVERIFIED
                    }),
                ),
            };
            let mut after = None;
            let mut action = "restore";
            let mut note = None;
            if incomplete.contains(&name) {
                reason = reason.or(Some(UNVERIFIED))
            }
            if reason.is_none()
                && let Some(first) = group.first()
            {
                reason = conflict(&source, &group);
                if reason.is_none() {
                    if op(first) == "create" {
                        if !source.exists {
                            continue;
                        }
                        action = "delete";
                    } else if let Some(initial) = first["old_content"].as_str().filter(|_| !binary)
                    {
                        if crate::agent_tools_fs::exact_preimage(first).is_none() {
                            reason = Some(RAW_BACKUP);
                        } else if source.exists && first["before_hash"].as_str() == Some(source.sha.as_str()) {
                            continue;
                        } else {
                            after = Some(initial);
                        }
                    } else if let Some(backup) = backups.get(&(id(&first["turn_id"]), name.clone()))
                        && reviews::key(backup).starts_with(".chatcoder/checkpoints/")
                        && let Ok(old) = disk(&root, backup, true, &mut budget)
                        && old.exists
                    {
                        if old.sha == source.sha {
                            continue;
                        }
                        note = Some("二进制文件，回滚按写盘前备份恢复")
                    } else {
                        reason = Some(BACKUP)
                    }
                }
            }
            let before = source.text.as_deref().unwrap_or_default();
            if let Some(note) = reason {
                conflicts.push(json!({"path":name,"reason":note}));
                after = Some(before)
            }
            files.push(json!({"path":name,"action":action,"conflict":reason.is_some(),"reason":reason.or(note),
          "before":before,"after":after.unwrap_or("")}));
        }
    }
    Ok(
        json!({"ok":true,"turn_id":tid,"files":files,"conflicts":conflicts,"affected":plan.affected}),
    )
}

fn rollback(
    c: &Connection,
    tid: i64,
    restore: bool,
    supervisor: &crate::supervisor::Supervisor,
    rollback_files: bool,
) -> Result<(i64, V)> {
    commit_history(c, tid, restore, supervisor, None, rollback_files)
}

pub(crate) fn ready(c:&Connection,sid:i64,tid:i64)->Result<()>{
    let blocked=c.query_row("SELECT EXISTS(SELECT 1 FROM turns t WHERE t.session_id=?1 AND
 (t.status='running' OR (t.id>=?2 AND (t.inherited OR NOT EXISTS (SELECT 1 FROM turn_snapshots x WHERE x.session_id=t.session_id AND x.turn_id=t.id)))))
 OR EXISTS(SELECT 1 FROM agents WHERE session_id=?1 AND status='running')
 OR EXISTS(SELECT 1 FROM tasks WHERE session_id=?1 AND turn_id>=?2 AND status IN ('proposed','pending','running')
 AND kind NOT IN ('group','step'))
 OR EXISTS(SELECT 1 FROM workflow_runs WHERE session_id=?1 AND (origin_turn_id>=?2 OR last_turn_id>=?2) AND status='running')",
 [sid,tid],|r|r.get::<_,bool>(0))?;
    if blocked{return Err(fail(409,"仍有活动任务或快照不完整，本次未修改任何内容"));}
    Ok(())
}

pub(crate) fn commit_history(
    c:&Connection,tid:i64,restore:bool,supervisor:&crate::supervisor::Supervisor,receipt:Option<V>,rollback_files:bool,
)->Result<(i64,V)>{
    let base = Base::get(c, tid, true)?;
    let sid = base.sid;
    let range = [sid, tid];
    // 仅在要求回滚文件时校验文件回滚计划；「仅撤回消息」显式保留磁盘文件改动。
    let files=c.query_row("SELECT EXISTS(SELECT 1 FROM rollback_writes w WHERE session_id=?1 AND turn_id>=?2
 AND NOT EXISTS(SELECT 1 FROM turn_snapshots x WHERE x.session_id=w.session_id AND x.turn_id=w.turn_id AND x.rolled_back))
 OR EXISTS(SELECT 1 FROM turn_snapshots WHERE session_id=?1 AND turn_id>=?2 AND NOT rolled_back
 AND (coalesce(file_list,'null') NOT IN ('[]','null') OR coalesce(new_files,'null') NOT IN ('[]','null')))",range,|r|r.get::<_,bool>(0))?;
    if rollback_files && files != receipt.is_some() {
        return Err(fail(
            409,
            "文件变更与回滚计划不一致，请刷新预览后再试",
        ));
    }
    ready(c,sid,tid)?;
    let original = if restore {
        rows(
            c,
            r#"SELECT content AS "content#json" FROM messages
 WHERE session_id=? AND turn_id=? AND id=? AND sender_type='user' AND NOT deleted"#,
            params![sid, tid, base.user],
        )?
        .pop()
    } else {
        None
    };
    let text = original
        .as_ref()
        .map(|r| r["content"]["text"].as_str().unwrap_or_default());
    let attachments = original.as_ref().map(|r| &r["content"]["attachments"]);
    let refs = original.as_ref().map(|r| &r["content"]["refs"]);
    // The detached task does not inherit the HTTP request context. Use the
    // sticky host state at the writer, after validation and before the first
    // mutation. Once admitted, let the original transaction finish.
    if supervisor.is_closing() {
        return Err(fail(503, "服务正在关闭"));
    }
    let affected = c.execute(
        "UPDATE messages SET deleted=1 WHERE session_id=? AND turn_id>=? AND NOT deleted",
        range,
    )?;
    c.execute(
        "UPDATE messages SET deleted=1 WHERE session_id=? AND msg_type='summary' AND NOT deleted",
        [sid],
    )?;
    c.execute("UPDATE sessions SET shared_context=json_remove(CASE WHEN json_type(shared_context)='object' THEN shared_context ELSE '{}' END,
   '$.summary','$.summaries','$.summarized_ids','$.compactions','$.compacted_ids','$.compacted_floor','$.compacted_exceptions','$.injected_compactions'),
   last_prompt_tokens=0,message_revision=message_revision+1 WHERE id=?",[sid])?;
    c.execute("UPDATE artifacts SET task_id=NULL WHERE task_id IN (SELECT id FROM tasks WHERE session_id=? AND turn_id>=? AND json_array_length(artifact_ids)>0)",range)?;
    c.execute("UPDATE tasks SET artifact_ids='[]' WHERE session_id=? AND turn_id>=? AND json_array_length(artifact_ids)>0",range)?;
    c.execute("UPDATE tasks SET is_hidden=1,status=CASE WHEN status IN ('pending','running','proposed') THEN 'cancelled' ELSE status END
         WHERE session_id=? AND turn_id>=?",range)?;
    c.execute("UPDATE task_suggestions SET status='dismissed',decided_at=CURRENT_TIMESTAMP
        WHERE session_id=? AND status='pending'",[sid])?;
    c.execute("DELETE FROM file_reviews WHERE turn_id IN (SELECT id FROM turns WHERE session_id=? AND id>=?)",range)?;
    c.execute(
        "DELETE FROM memory_entries WHERE session_id=? AND turn_id>=?",
        range,
    )?;
    // plan-fix24-10：同步撤回本轮及后续轮次创建的非运行态工作流（draft/waiting_human/paused）与子代理消息；
    // 若本轮之后会话内已无更早有效轮次，一并清理历史遗留的无 origin_turn_id 草稿，消除侧栏残留徽标。
    let no_earlier_turns: bool = c.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND id<?2 AND status!='rolled_back')",
        range,
        |r| r.get(0),
    )?;
    let wf_ids: Vec<i64> = {
        let mut stmt = c.prepare(
            "SELECT id FROM workflow_runs WHERE session_id=?1 AND parent_run_id IS NULL
             AND status IN ('draft','waiting_human','paused')
             AND (origin_turn_id>=?2 OR last_turn_id>=?2 OR (?3 AND origin_turn_id IS NULL AND last_turn_id IS NULL))",
        )?;
        let rows = stmt.query_map(params![sid, tid, no_earlier_turns], |r| r.get::<_, i64>(0))?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
    };
    for wf_id in &wf_ids {
        c.execute(
            "UPDATE workflow_nodes SET status='cancelled',finished_at=CURRENT_TIMESTAMP
             WHERE run_id IN (SELECT id FROM workflow_runs WHERE parent_run_id=?1)
             AND status IN ('pending','waiting_human','paused')",
            [wf_id],
        )?;
        c.execute(
            "UPDATE workflow_runs SET status='cancelled',closed_reason='rolled_back',finished_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
             WHERE (id=?1 OR parent_run_id=?1) AND status IN ('draft','waiting_human','paused')",
            [wf_id],
        )?;
    }
    c.execute(
        "UPDATE messages SET deleted=1 WHERE session_id=?1 AND NOT deleted
         AND thread_id IN (SELECT id FROM agents WHERE kind='sub' AND session_id=?1 AND turn_id>=?2)",
        range,
    )?;
    c.execute(
        "UPDATE agents SET status='terminated',checkpoint_json=NULL WHERE kind='sub' AND session_id=? AND turn_id>=?",
        range,
    )?;
    c.execute(
        "UPDATE turn_snapshots SET rolled_back=1 WHERE session_id=? AND turn_id>=?",
        range,
    )?;
    c.execute(
        "UPDATE turns SET status='rolled_back' WHERE session_id=? AND id>=?",
        range,
    )?;
    let info = if let Some(actual) = receipt {
        actual
    } else if !rollback_files {
        json!({"ok":true,"skipped":true,"restored":0,"deleted":0,"failed":0,"conflicts":[],"conflict_details":[],"reason":"用户选择仅撤回消息，已保留文件改动","detail":"已保留文件改动"})
    } else if base.workspace.is_empty() {
        json!({"ok":true,"skipped":true,"restored":0,"deleted":0,"failed":0,"reason":"未找到工作区，已跳过文件操作"})
    } else {
        json!({"ok":true,"skipped":true,"restored":0,"deleted":0,"failed":0,"conflicts":[],"conflict_details":[],"detail":"恢复 0 个，删除 0 个，冲突跳过 0 个"})
    };
    c.execute(
        "INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'rollback',?)",
        params![sid, tid, json!({"msgs":affected,"file":info,"workflows":wf_ids})],
    )?;
    Ok((
        sid,
        json!({"ok":true,"turn_id":tid,"rolled_back_msgs":affected,"rolled_back_workflows":wf_ids,"file_recovery":info,
    "user_message":text,"user_attachments":attachments,"user_refs":refs}),
    ))
}
pub async fn handle(app: &App, i: Input) -> Result {
    let tid = i.id("turn_id")?;
    if i.method == "GET" {
        static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
        let slot = tokio::time::timeout(Duration::from_millis(900), SLOTS.acquire())
            .await
            .map_err(|_| fail(429, "回滚预览排队超时"))?
            .map_err(|_| fail(503, "服务正在关闭"))?;
        let plan = app.db.run(false, move |c| read(c, tid)).await?;
        return tokio::task::spawn_blocking(move || {
            let _slot = slot;
            preview(plan)
        })
        .await
        .map_err(|_| fail(500, "回滚预览意外中断"))?;
    }
    let restore = !i.query.contains_key("restore_to_composer") || i.flag("restore_to_composer")?;
    let allow = i.flag("allow_partial")?;
    let rollback_files = !i.query.contains_key("rollback_files") || i.flag("rollback_files")?;
    if !app.db.writable(){return Err(fail(403,"当前数据库为只读"));}
    let state = app.clone();
    tokio::spawn(async move {
        let supervisor = state.supervisor.clone();
        let plan=state.db.run(false,move|c|read(c,tid)).await?;
        let files=!plan.writes.is_empty() || plan.snapshots.iter().any(|x|
            ["files","new"].iter().any(|k|!x[*k].is_null() && !x[*k].as_array().is_some_and(Vec::is_empty)));
        let (sid,result)=if files && rollback_files{
            crate::file_revert::rollback_files::run(&state,plan,restore,allow).await?
        }else{
            state.db.run(true,move|c|rollback(c,tid,restore,&supervisor,rollback_files)).await?
        };
        if let Some(wfs) = result["rolled_back_workflows"].as_array() {
            for wf in wfs {
                if let Some(wf_id) = wf.as_i64() {
                    state.hub.publish(sid, "workflow.run.updated", json!({"session_id":sid,"run_id":wf_id,"run_seq":0,"node_key":V::Null,"status":"cancelled"}));
                }
            }
        }
        state
            .hub
            .publish(sid, "turn.rolled_back", json!({"session_id":sid,"turn_id":tid,"file_recovery":result["file_recovery"]}));
        Ok(result)
    })
    .await
    .map_err(|_| fail(500, "回滚意外中断"))?
}

#[cfg(test)]
mod close_tests {
    use super::*;
    use crate::supervisor::Supervisor;

    fn synthetic() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(r#"
          CREATE TABLE turns(id INTEGER PRIMARY KEY, session_id INTEGER, inherited INTEGER, status TEXT);
          CREATE TABLE turn_snapshots(session_id INTEGER, turn_id INTEGER, user_message_id INTEGER,
              rolled_back INTEGER, file_list TEXT, new_files TEXT);
          CREATE TABLE sessions(id INTEGER PRIMARY KEY, worktree_path TEXT, project_id INTEGER);
          CREATE TABLE projects(id INTEGER PRIMARY KEY, path TEXT);
          CREATE TABLE rollback_writes(session_id INTEGER, turn_id INTEGER);
          CREATE TABLE agents(id INTEGER PRIMARY KEY, session_id INTEGER, turn_id INTEGER, kind TEXT, status TEXT, checkpoint_json TEXT);
          CREATE TABLE tasks(session_id INTEGER, turn_id INTEGER, status TEXT, kind TEXT);
          CREATE TABLE workflow_runs(id INTEGER PRIMARY KEY, session_id INTEGER, parent_run_id INTEGER, origin_turn_id INTEGER, last_turn_id INTEGER, status TEXT, closed_reason TEXT, finished_at TEXT, updated_at TEXT);
          CREATE TABLE workflow_nodes(run_id INTEGER, status TEXT, finished_at TEXT);
          CREATE TABLE messages(session_id INTEGER, turn_id INTEGER, id INTEGER, thread_id INTEGER, sender_type TEXT,
              deleted INTEGER, content TEXT);
          INSERT INTO turns VALUES(7,10,0,'completed');
          INSERT INTO turn_snapshots VALUES(10,7,21,0,'[]','[]');
          INSERT INTO sessions VALUES(10,'',NULL),(11,'',NULL);
          INSERT INTO messages VALUES(10,7,21,NULL,'user',0,'{"text":"synthetic history"}'),
              (11,8,22,NULL,'user',0,'{"text":"synthetic neighbor"}');
        "#).unwrap();
        db
    }

    #[test]
    fn closed_writer_does_not_hide_history() {
        let mut db = synthetic();
        let supervisor = Supervisor::default();
        supervisor.close();
        let tx = db.transaction().unwrap();
        let error = rollback(&tx, 7, true, &supervisor, true).unwrap_err();
        assert_eq!(error.0.as_u16(), 503);
        let deleted: i64 = tx.query_row("SELECT count(*) FROM messages WHERE deleted", [], |r| r.get(0)).unwrap();
        assert_eq!(deleted, 0);
        tx.rollback().unwrap();
    }

    #[test]
    fn closed_writer_preserves_existing_refusal_precedence() {
        let mut db = synthetic();
        let supervisor = Supervisor::default();
        supervisor.close();
        let tx = db.transaction().unwrap();
        tx.execute_batch("UPDATE turns SET inherited=1,status='running' WHERE id=7;
            INSERT INTO rollback_writes VALUES(10,7);").unwrap();
        assert_eq!(rollback(&tx, 7, true, &supervisor, true).unwrap_err().1["message"], RO);
        tx.execute("UPDATE turns SET inherited=0 WHERE id=7", []).unwrap();
        let file = rollback(&tx, 7, true, &supervisor, true).unwrap_err();
        assert_eq!(file.0.as_u16(), 409);
        assert_eq!(file.1["message"], "文件变更与回滚计划不一致，请刷新预览后再试");
        tx.execute("DELETE FROM rollback_writes", []).unwrap();
        let active = rollback(&tx, 7, true, &supervisor, true).unwrap_err();
        assert_eq!(active.0.as_u16(), 409);
        assert_eq!(active.1["message"], "仍有活动任务或快照不完整，本次未修改任何内容");
        tx.rollback().unwrap();
    }

    #[test]
    fn rollback_cancels_draft_workflows_and_keeps_files_when_messages_only() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(BASE).unwrap();
        db.execute_batch(
            "INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'p','',0,0,0,0);
             INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used) VALUES(10,1,'s','active',0,'agent',0,'none',0);
             INSERT INTO messages(id,session_id,turn_id,sender_type,msg_type,content,token_usage,deleted) VALUES(21,10,7,'user','text','{\"text\":\"hi\"}',0,0);
             INSERT INTO turns(id,session_id,user_message_id,status,token_usage) VALUES(7,10,21,'completed',0);
             INSERT INTO turn_snapshots(session_id,turn_id,user_message_id,file_list,new_files,rolled_back) VALUES(10,7,21,'[\"a.txt\"]','[]',0);
             INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content) VALUES(10,7,'fs_write','a.txt','modify',0,'v1','v2');
             INSERT INTO workflow_runs(id,session_id,kind,title,goal,rationale,status,origin_turn_id,last_turn_id,resume_count,rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq) VALUES(31,10,'program','wf','g','','draft',7,7,0,0,0,0,'','shared',1,1);
             INSERT INTO workflow_runs(id,session_id,parent_run_id,kind,package_key,title,goal,rationale,status,origin_turn_id,last_turn_id,resume_count,rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq) VALUES(32,10,31,'flow','main','wf','','','draft',7,7,0,0,0,0,'','shared',1,0);
             INSERT INTO workflow_runs(id,session_id,kind,title,goal,rationale,status,resume_count,rework_total,token_used,token_budget,workspace,isolation,plan_rev,last_seq) VALUES(33,10,'program','legacy','g','','draft',0,0,0,0,'','shared',1,1);
             INSERT INTO workflow_nodes(run_id,node_key,title,kind,task,status,attempt_no,rework_round,token_used,updated_seq) VALUES(32,'step1','s1','execute','t1','pending',0,0,0,0);
             INSERT INTO agents(id,session_id,turn_id,kind,name,status,checkpoint_json) VALUES(41,10,7,'sub','child','completed','{}');
             INSERT INTO messages(id,session_id,turn_id,thread_id,sender_type,msg_type,content,token_usage,deleted) VALUES(99,10,7,41,'agent','text','{\"text\":\"child\"}',0,0);",
        )
        .unwrap();
        let mut db = db;
        let supervisor = Supervisor::default();
        let tx = db.transaction().unwrap();
        let (sid, res) = rollback(&tx, 7, true, &supervisor, false).unwrap();
        assert_eq!(sid, 10);
        assert_eq!(res["file_recovery"]["skipped"], true);
        let cancelled: i64 = tx.query_row("SELECT count(*) FROM workflow_runs WHERE session_id=10 AND status='cancelled'", [], |r| r.get(0)).unwrap();
        assert_eq!(cancelled, 3);
        let node_status: String = tx.query_row("SELECT status FROM workflow_nodes WHERE run_id=32", [], |r| r.get(0)).unwrap();
        assert_eq!(node_status, "cancelled");
        let agent_status: String = tx.query_row("SELECT status FROM agents WHERE id=41", [], |r| r.get(0)).unwrap();
        assert_eq!(agent_status, "terminated");
        tx.rollback().unwrap();
    }
}
