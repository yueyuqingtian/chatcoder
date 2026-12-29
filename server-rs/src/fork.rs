//! 创建不可执行的分支历史，按事务写入；仅转换协议明确声明的 ID 字段，数组保序。
use crate::{
    input::{Input, validation},
    prefix::*,
    sessions::session,
    store::*,
};
use std::collections::{BTreeSet, HashMap, HashSet};
#[derive(Default)]
struct Maps {
    sessions: IdMap,
    turns: IdMap,
    messages: IdMap,
    agents: IdMap,
    tasks: IdMap,
    runs: IdMap,
    nodes: IdMap,
}
impl Maps {
    fn remap(&self, v: &mut V) {
        if let Some(values) = v.as_array_mut() {
            for item in values {
                self.remap(item)
            }
            return;
        }
        let Some(row) = v.as_object_mut() else { return };
        for (name, item) in row {
            let map = match name.as_str() {
                "session_id" => &self.sessions,
                "turn_id" | "origin_turn_id" | "last_turn_id" => &self.turns,
                "message_id" | "user_message_id" | "summary_message_id" | "spawn_message_id" => {
                    &self.messages
                }
                "agent_id" | "thread_id" | "sender_id" | "parent_agent_id" => &self.agents,
                "task_id" | "parent_task_id" => &self.tasks,
                "program_id" | "run_id" | "parent_run_id" => &self.runs,
                "workflow_node_id" | "node_id" => &self.nodes,
                "subsession" | "subsession_id" | "sub_session_id" => {
                    if !item.is_object() && !item.is_array() {
                        *item = V::Null
                    }
                    continue;
                }
                "shadowed_ids" | "compacted_ids" | "compacted_exceptions" | "summarized_ids" => {
                    *item = json!(
                        list(item)
                            .iter()
                            .filter_map(|n| self.messages.get(&id(n)))
                            .collect::<Vec<_>>()
                    );
                    continue;
                }
                _ => {
                    self.remap(item);
                    continue;
                }
            };
            if !item.is_array() && !item.is_object() {
                *item = json!(map.get(&id(item)))
            }
        }
    }
}
fn call_key() -> Result<String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| fail(500, "生成分支标识失败"))?;
    bytes[6] = bytes[6] & 15 | 64;
    bytes[8] = bytes[8] & 63 | 128;
    Ok(format!("fork_{:032x}", u128::from_be_bytes(bytes)))
}
fn index(records: &mut [V]) -> IdMap {
    let mut ids = HashMap::new();
    for (n, v) in records.iter_mut().enumerate() {
        let new = -(n as i64 + 1);
        ids.insert(id(&v["id"]), new);
        v["id"] = json!(new);
    }
    ids
}
fn decoded(mut data: Vec<V>) -> Result<Vec<V>> {
    for v in &mut data {
        for (k, item) in v.as_object_mut().unwrap() {
            if k.ends_with("_json") || matches!(k.as_str(), "depends_on" | "artifact_ids") {
                if let Some(s) = item.as_str() {
                    *item = serde_json::from_str(s).map_err(|_| fail(500, "无法读取历史快照"))?
                }
            } else if matches!(k.as_str(), "is_hidden" | "needs_review" | "binary")
                && item.is_number()
            {
                *item = V::Bool(id(item) != 0)
            }
        }
    }
    Ok(data)
}
type CallMap = HashMap<(Id, Option<String>), Option<String>>;
fn snapshot(
    c: &Connection,
    sid: Id,
    old: &V,
    m: &mut Maps,
    counts: &HashMap<Id, usize>,
    keys: &CallMap,
) -> Result {
    let mut tasks = decoded(rows(
        c,
        "SELECT id,session_id,turn_id,parent_task_id,kind,depends_on,estimate,is_hidden,title,description,acceptance_criteria,agent_id,subsession_id,status,priority,artifact_ids,token_usage,note,created_at,updated_at FROM tasks WHERE session_id=? ORDER BY id",
        [sid],
    )?)?;
    tasks.extend(list(&old["tasks"]).iter().cloned());
    tasks.retain(|v| m.turns.contains_key(&id(&v["turn_id"])));
    m.tasks = index(&mut tasks);
    let mut runs = decoded(rows(
        c,
        "SELECT id,session_id,parent_run_id,kind,package_key,title,goal,rationale,based_on,status,pause_kind,pause_reason,closed_reason,paused_at,resume_count,rework_total,token_used,token_budget,workspace,isolation,depends_on_json,graph_json,plan_rev,fingerprint_json,origin_turn_id,last_turn_id,last_seq,created_at,started_at,updated_at,finished_at,error_json FROM workflow_runs WHERE session_id=? ORDER BY id",
        [sid],
    )?)?;
    runs.retain(|v| v["last_turn_id"].is_null() || m.turns.contains_key(&id(&v["last_turn_id"])));
    runs.extend(list(&old["workflows"]).iter().cloned());
    runs.retain(|v| m.turns.contains_key(&id(&v["origin_turn_id"])));
    m.runs = index(&mut runs);
    let mut nodes = decoded(rows(
        c,
        "SELECT n.id,n.run_id,n.node_key,n.title,n.kind,n.role,n.task,n.inputs_json,n.acceptance_json,n.write_scope_json,n.commands_json,n.rework_to,n.max_rework,n.question,n.status,n.reason,n.attempt_no,n.rework_round,n.output_json,n.verdict_json,n.checks_json,n.agent_id,n.next_retry_at,n.last_heartbeat_at,n.started_at,n.finished_at,n.error_json,n.token_used,n.updated_seq,n.pending_json,n.conflict_json FROM workflow_nodes n JOIN workflow_runs w ON w.id=n.run_id WHERE w.session_id=? ORDER BY n.id",
        [sid],
    )?)?;
    nodes.extend(list(&old["nodes"]).iter().cloned());
    nodes.retain(|v| m.runs.contains_key(&id(&v["run_id"])));
    m.nodes = index(&mut nodes);
    let mut writes = decoded(rows(
        c,
        "SELECT id,session_id,turn_id,tool,path,old_content,new_content,CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN NULL ELSE diff_before END AS diff_before,CASE WHEN diff_after='chatcoder:raw-preimage:v1' AND substr(diff_before,1,26)='chatcoder:raw-preimage:v1:' THEN NULL ELSE diff_after END AS diff_after,binary,call_key,op,before_hash,after_hash,workflow_run_id,attempt_id,created_at FROM rollback_writes WHERE session_id=? ORDER BY id",
        [sid],
    )?)?;
    writes.extend(list(&old["writes"]).iter().cloned());
    writes.retain(|v| m.turns.contains_key(&id(&v["turn_id"])));
    for v in &mut writes {
        v["call_key"] = json!(keys.get(&(
            id(&v["turn_id"]),
            v["call_key"].as_str().map(str::to_string)
        )));
    }
    let mut agents = vec![];
    let mut original = HashMap::new();
    for a in list(&old["agents"]) {
        original.insert(id(&a["agent_id"]), a.clone());
    }
    for a in rows(
        c,
        "SELECT id,name,turn_id,status,subagent_mode,subagent_role,created_at FROM agents WHERE session_id=?",
        [sid],
    )? {
        original.insert(id(&a["id"]), a);
    }
    for &aid in m.agents.keys().collect::<BTreeSet<_>>() {
        let src = original.get(&aid).unwrap_or(&V::Null);
        let status = src["status"].as_str().unwrap_or("done");
        let status = if matches!(status, "done" | "failed" | "terminated") {
            status
        } else {
            "terminated"
        };
        agents.push(json!({"agent_id":m.agents[&aid],"name":src["name"].as_str().unwrap_or("历史子代理"),"turn_id":m.turns.get(&id(&src["turn_id"])),
            "turn_status":"completed","status":status,"task_id":null,"task_title":null,"workflow":null,"token_usage":0,
            "subagent_mode":src["subagent_mode"],"subagent_role":src["subagent_role"],"message_count":counts[&aid],"files_count":0,
            "created_at":src["created_at"],"updated_at":null,"inherited":true}));
    }
    let mut snapshot = json!({"tasks":tasks,"nodes":nodes,"workflows":runs,"writes":writes});
    m.remap(&mut snapshot);
    snapshot["agents"] = V::Array(agents);
    Ok(snapshot)
}

fn copy_turns(
    c: &Connection,
    child: Id,
    prefix: &Prefix,
    items: &[V],
    m: &mut Maps,
) -> Result<HashMap<usize, Id>> {
    let mut inherited = HashMap::new();
    let mut insert=c.prepare_cached("INSERT INTO turns(session_id,inherited,status,summary,token_usage,started_at,completed_at) VALUES(?,1,'completed',?,?,?,?)")?;
    for group in &prefix.groups {
        let t = group.turn.as_ref().unwrap_or(&V::Null);
        let first = &items[group.members[0]];
        let last = &items[*group.members.last().unwrap()];
        let (start, end) = if group.turn.is_some() {
            (&t["started_at"], &t["completed_at"])
        } else {
            (&first["created_at"], &last["created_at"])
        };
        insert.execute(params![
            child,
            t["summary"].as_str(),
            id(&t["token_usage"]),
            start.as_str(),
            end.as_str()
        ])?;
        let new = c.last_insert_rowid();
        if let Some(tid) = t["id"].as_i64() {
            m.turns.insert(tid, new);
        }
        for &index in &group.members {
            inherited.insert(index, new);
        }
    }
    Ok(inherited)
}
fn remap_users(
    c: &Connection,
    prefix: &Prefix,
    items: &[V],
    m: &Maps,
    owners: &HashMap<usize, Id>,
) -> Result<()> {
    let mut update = c.prepare_cached("UPDATE turns SET user_message_id=? WHERE id=?")?;
    for group in &prefix.groups {
        let who = if let Some(t) = &group.turn {
            t["user_message_id"].as_i64()
        } else {
            group
                .members
                .iter()
                .map(|&pos| &items[pos])
                .find(|v| v["sender_type"] == "user")
                .map(|v| id(&v["id"]))
        };
        if let Some(mid) = who.and_then(|source| m.messages.get(&source)) {
            update.execute(params![mid, owners[&group.members[0]]])?;
        }
    }
    Ok(())
}
pub fn fork(c: &Connection, i: &Input, book: &crate::session_life::SessionBook, delta: &mut crate::session_life::SessionDelta) -> Result {
    let sid = i.id("session_id")?;
    let request = i.text("request_id")?;
    if let Some(s) = request.filter(|s| s.chars().count() > 80) {
        return Err(validation(
            "body",
            "request_id",
            json!(s),
            "string_too_long",
            "String should have at most 80 characters".into(),
            Some(json!({"max_length":80})),
        ));
    }
    let mut src = session(c, sid).map_err(|e| {
        if e.0 == 404 {
            fail(404, "来源会话不存在")
        } else {
            e
        }
    })?;
    if let Some(request) = request.filter(|s| !s.is_empty())
        && let Some(exists) = c
            .query_row(
                "SELECT id FROM sessions WHERE fork_parent_id=? AND fork_request_id=?",
                params![sid, request],
                |r| r.get::<_, Id>(0),
            )
            .optional()?
    {
        return session(c, exists);
    }
    let mut extra = single(
        rows(
            c,
            r#"SELECT shared_context AS "ctx#json",fork_snapshot AS "snap#json" FROM sessions WHERE id=?"#,
            [sid],
        )?,
        "来源会话不存在",
    )?;
    let mut items = rows(
        c,
        r#"SELECT id,turn_id,thread_id,sender_type,sender_id,msg_type,content AS "content#json",token_usage,created_at FROM messages WHERE session_id=? AND NOT deleted ORDER BY id"#,
        [sid],
    )?;
    let turns = rows(
        c,
        "SELECT id,user_message_id,status,summary,token_usage,started_at,completed_at FROM turns WHERE session_id=?",
        [sid],
    )?;
    let mut prefix = select(&items, turns);
    let included = prefix
        .selected
        .iter()
        .map(|&pos| id(&items[pos]["id"]))
        .collect::<HashSet<_>>();
    let mut compactions = extra["ctx"]["compactions"].take();
    if !compactions.is_array() {
        compactions = json!([])
    }
    compactions.as_array_mut().unwrap().retain(|v| {
        included.contains(&id(&v["summary_message_id"]))
            && list(&v["shadowed_ids"])
                .iter()
                .all(|n| included.contains(&id(n)))
    });
    let valid = list(&compactions)
        .iter()
        .map(|v| id(&v["summary_message_id"]))
        .collect::<HashSet<_>>();
    prefix.selected.retain(|&j| {
        let cp = &items[j]["content"]["checkpoint"];
        cp.is_null() || cp == false || valid.contains(&id(&items[j]["id"]))
    });
    let title = src["title"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("会话")
        .chars()
        .take(160)
        .collect::<String>();
    let child = book.insert_session(c,
        "project_id,model_id,title,title_source,fork_parent_id,fork_request_id,status,pinned,worktree_path,permission_mode,approval_mode,reasoning_effort,last_prompt_tokens,goal_status,goal_turns_used",
        "?,?,?,'named',?,?,'active',0,?,?,?,?,0,'none',0",
        params![src["project_id"].as_i64(),src["model_id"].as_i64(),title,sid,request,src["worktree_path"].as_str(),src["permission_mode"].as_str(),src["approval_mode"].as_str(),src["reasoning_effort"].as_str()])?;
    delta.born(crate::session_life::EntityKey::Session(child));
    let mut m = Maps::default();
    m.sessions.insert(sid, child);
    let owners = copy_turns(c, child, &prefix, &items, &mut m)?;
    let mut counts = HashMap::new();
    for &pos in &prefix.selected {
        if let Some(aid) = items[pos]["thread_id"].as_i64() {
            *counts.entry(aid).or_insert(0usize) += 1;
        }
    }
    for (n, &aid) in counts
        .keys()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .enumerate()
    {
        m.agents.insert(aid, -(n as Id + 1));
    }
    let mut insert=c.prepare_cached("INSERT INTO messages(session_id,turn_id,thread_id,sender_type,sender_id,msg_type,content,token_usage,deleted,created_at) VALUES(?,?,?,?,?,?,'{}',?,0,?)")?;
    let mut generated = HashMap::<Id, String>::new();
    for (j, v) in items.iter().enumerate() {
        if !prefix.selected.contains(&j) {
            continue;
        }
        insert.execute(params![
            child,
            owners.get(&j),
            m.agents.get(&id(&v["thread_id"])),
            v["sender_type"].as_str(),
            m.agents.get(&id(&v["sender_id"])),
            v["msg_type"].as_str(),
            id(&v["token_usage"]),
            v["created_at"].as_str()
        ])?;
        m.messages.insert(id(&v["id"]), c.last_insert_rowid());
        if v["msg_type"] == "tool_call" {
            generated.insert(id(&v["id"]), call_key()?);
        }
    }
    remap_users(c, &prefix, &items, &m, &owners)?;
    let mut update = c.prepare_cached("UPDATE messages SET content=? WHERE id=?")?;
    let mut aliases = CallMap::new();
    for (j, v) in items.iter_mut().enumerate() {
        if !prefix.selected.contains(&j) {
            continue;
        }
        let mid = id(&v["id"]);
        let mut content = v["content"].take();
        if !content.is_object() {
            content = json!({})
        }
        m.remap(&mut content);
        content["fork_history"] = V::Bool(true);
        if v["msg_type"] == "tool_call" || v["msg_type"] == "tool_result" {
            let key = generated
                .get(prefix.pairs.get(&mid).unwrap_or(&mid))
                .ok_or_else(|| fail(409, "工具配对缺失"))?;
            if v["msg_type"] == "tool_call" {
                let original = (
                    id(&v["turn_id"]),
                    content["call_key"].as_str().map(str::to_string),
                );
                aliases
                    .entry(original)
                    .and_modify(|v| *v = None)
                    .or_insert_with(|| Some(key.clone()));
            }
            content["call_key"] = json!(key);
        }
        update.execute(params![content.to_string(), m.messages[&mid]])?;
    }
    let data = snapshot(c, sid, &extra["snap"], &mut m, &counts, &aliases)?;
    m.remap(&mut compactions);
    let shadowed = list(&compactions)
        .iter()
        .filter(|v| v["restored"] != true)
        .flat_map(|v| list(&v["shadowed_ids"]).iter().map(id))
        .collect::<BTreeSet<_>>();
    let context = json!({"compactions":compactions,"compacted_ids":shadowed,"compacted_floor":0,"compacted_exceptions":[]});
    let mut warnings = prefix.reason.into_iter().collect::<Vec<_>>();
    if prefix.groups.is_empty() {
        warnings.push("暂无完整轮次，已创建空白分支")
    }
    let mut sources = list(&src["fork_info"]["output_sources"])
        .iter()
        .map(id)
        .collect::<BTreeSet<_>>();
    sources.insert(sid);
    let info = json!({"version":1,"source_session_id":sid,"source_created_at":src["created_at"].take(),
        "source_turn_id":prefix.groups.last().and_then(|g|g.turn.as_ref()).map(|t|id(&t["id"])),
        "copied_turns":prefix.groups.len(),"created_at":now(c)?,"excluded_incomplete":prefix.reason.is_some(),
        "warnings":warnings,"output_sources":sources,"last_message_id":m.messages.values().max().copied().unwrap_or(0),
        "message_watermark":m.messages.keys().max().copied().unwrap_or(0)});
    c.execute(
        "UPDATE sessions SET fork_snapshot=?,fork_info=?,shared_context=? WHERE id=?",
        params![
            data.to_string(),
            info.to_string(),
            context.to_string(),
            child
        ],
    )?;
    session(c, child)
}
