//! 审批只改变本机纯文本轮次，不提升会话权限、不开放工具。
//! 仅 native.plan.proposed 摘要匹配、所属项目/模型未变的计划可经用户显式确认启动。
use super::{App, Job, SaveOwner, Start, Transport, run, saved_owned_message};
use crate::{plan_doc as doc, store::*, workflow_model};
#[derive(Clone, Copy)]
pub(super) enum Purpose {
    Chat,
    Draft(i64),
    Execute(i64),
}
impl Purpose {
    pub fn drafting(self) -> bool {
        matches!(self, Self::Draft(_))
    }
    pub(super) fn task(self) -> Option<i64> {
        match self {
            Self::Chat => None,
            Self::Draft(k) | Self::Execute(k) => Some(k),
        }
    }
}
fn conflict() -> Fault {
    fail(409, "该方案已处理或不在待确认状态")
}

pub(super) fn supersede(c: &Connection, sid: i64) -> Result<()> {
    if !c.query_row("SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=? AND status='awaiting_confirmation' AND NOT inherited AND plan_status='proposed')",[sid],|r|r.get::<_,bool>(0))?{return Ok(())}
    c.execute("UPDATE tasks SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE session_id=?1 AND kind='request' AND status='awaiting_confirmation'
       AND turn_id IN (SELECT id FROM turns t WHERE session_id=?1 AND NOT inherited AND status='awaiting_confirmation' AND plan_status='proposed'
         AND EXISTS (SELECT 1 FROM audit_logs l WHERE l.turn_id=t.id AND l.session_id=?1 AND l.action='native.plan.proposed'))",[sid])?;
    c.execute("UPDATE turns AS t SET status='cancelled',plan_status='superseded',summary='已被后续消息取代'
       WHERE session_id=?1 AND NOT inherited AND status='awaiting_confirmation' AND plan_status='proposed'
         AND EXISTS (SELECT 1 FROM audit_logs l WHERE l.turn_id=t.id AND l.session_id=?1 AND l.action='native.plan.proposed')",[sid])?;
    Ok(())
}
/// drive_agent accumulates prose across steps. Only the final unconsumed Markdown is a proposal.
pub(super) fn final_markdown(reply:&crate::wire::Reply,agent:bool)->Result<&str>{
    let mut body=reply.text.as_str();
    if agent {
        for note in &reply.dialogue.notes {
            if note.kind=="text" {
                let prefix=note.body.get("text").and_then(V::as_str).ok_or_else(doc::unavailable)?;
                body=body.strip_prefix(prefix).ok_or_else(||fail(409,"无法核对计划的最终正文，没有创建文档"))?;
            }
        }
    }
    if body.trim().is_empty(){return Err(fail(409,"本轮没有返回最终计划正文，没有创建文档"));}
    Ok(body)
}

pub(super) fn start(
    c: &Connection,
    job: &Job,
    prompt: &str,
    request: &mut V,
    budget: usize,
) -> Result<(Purpose, std::path::PathBuf)> {
    let (pid,path)=c.query_row("SELECT p.id,coalesce(nullif(s.worktree_path,''),p.path) FROM sessions s JOIN projects p ON p.id=s.project_id
       WHERE s.id=?1 AND s.model_id=?2 AND NOT p.archived AND s.status='active'
       AND s.permission_mode IN ('agent','plan') AND s.side_parent_id IS NULL",
         [job.sid,job.mid],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).optional()?.ok_or_else(doc::unavailable)?;
    let dir = doc::registered(&path)?;
    if job.agent_ctx.is_none() {
        let rows=request["messages"].as_array_mut().ok_or_else(doc::unavailable)?;
        rows.insert(0,json!({"role":"system","content":"请只提供供用户审阅的 Markdown 计划正文，含目标、步骤、验收方法和风险，不要夹杂对话。你不能直接读写项目；返回后服务会将正文保存为本轮专属计划文件并等待人工确认，不要声称已经写盘或执行计划。"}));
    } else if let Some(msgs) = request["messages"].as_array_mut() {
        msgs.insert(
            0,
            json!({"role":"system","content":"当前是规划阶段。可只读探索；不要修改业务文件、运行变更命令或执行方案。将完整 Markdown 方案（目标、步骤、验收和风险）作为最终输出，无须调用普通写文件工具或请求写权限。服务负责在项目 ai/ 新建本轮专属计划文件，成功后才显示人工确认卡。不要在回执前声称已写入。"}),
        );
    }
    if budget==0 { return Err(doc::unavailable()); }
    crate::agent_compact::budget::check_outbound(request,budget)?;
    let title = prompt.chars().take(160).collect::<String>();
    c.execute("INSERT INTO tasks(session_id,turn_id,agent_id,kind,title,status,is_hidden,priority,token_usage) VALUES(?,?,?,'request',?,'running',0,0,0)",
       params![job.sid,job.tid,job.aid,title])?;
    let task = c.last_insert_rowid();
    let user:String=c.query_row("SELECT m.content FROM turns t JOIN messages m ON m.id=t.user_message_id
        WHERE t.session_id=? AND t.id=? AND m.session_id=t.session_id AND m.turn_id=t.id AND m.sender_type='user' AND NOT m.deleted",
        [job.sid,job.tid],|row|row.get(0))?;
    c.execute("INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'native.plan.start',?)",params![job.sid,job.tid,json!({"task":task,"model":job.mid,"agent":job.aid,"project":pid,"root_hash":doc::hash(path.as_bytes()),"write_version":1,"prompt_hash":doc::hash(prompt.as_bytes()),"material_hash":doc::hash(user.as_bytes()),"name":job.model,"provider":job.provider})])?;
    Ok((Purpose::Draft(task), dir))
}
const UNKNOWN_WRITE:&str="计划文件落盘或登记结果待核对。未确认执行，不会自动补写、覆盖或删除原文件。";
pub(super) fn uncertain_note(sid:i64,tid:i64)->String{format!("{UNKNOWN_WRITE} 路径：{}",doc::name(sid,tid))}
fn receipt(c:&Connection,sid:i64,tid:i64,action:&str)->Result<Option<V>>{
    let mut q=c.prepare("SELECT detail FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action=?3 ORDER BY id LIMIT 2")?;
    let mut rows=q.query(params![sid,tid,action])?;
    let Some(row)=rows.next()? else{return Ok(None)};
    let item=row.get::<_,V>(0)?;
    if !item.is_object()||rows.next()?.is_some(){return Err(doc::unavailable());}
    Ok(Some(item))
}
fn matches_intent(c:&Connection,sid:i64,tid:i64,task:i64,aid:i64,mid:i64,pid:i64,path:&str,sha:&str)->Result<bool>{
    let info=receipt(c,sid,tid,"native.plan.write-intent")?.ok_or_else(doc::unavailable)?;
    Ok(info["v"]==1&&info["task"]==task&&info["agent"]==aid&&info["model"]==mid&&info["project"]==pid&&
       info["path"]==doc::name(sid,tid)&&info["root_hash"]==doc::hash(path.as_bytes())&&info["sha256"]==sha)
}
fn running_binding(c:&Connection,owner:SaveOwner,mid:i64,root:&std::path::Path)->Result<(i64,String)>{
    let Purpose::Draft(task)=owner.purpose else{return Err(doc::unavailable())};
    let (sid,tid,aid)=(owner.sid,owner.tid,owner.aid);
        owner.require_running(c)?;
        let (pid,path,original)=c.query_row("SELECT p.id,coalesce(nullif(s.worktree_path,''),p.path),json_extract(m.content,'$.text')
             FROM sessions s JOIN projects p ON p.id=s.project_id JOIN turns t ON t.id=?2 AND t.session_id=s.id
             JOIN messages m ON m.id=t.user_message_id AND m.turn_id=t.id AND m.session_id=s.id
             WHERE s.id=?1 AND s.status='active' AND s.permission_mode IN ('agent','plan')
             AND s.side_parent_id IS NULL AND NOT p.archived AND s.model_id=?3
             AND NOT m.deleted AND m.sender_type='user' AND m.msg_type='text' AND m.thread_id IS NULL
             AND json_valid(m.content) AND json_extract(m.content,'$.model_id')=?3",
             [sid,tid,mid],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))).optional()?.ok_or_else(doc::unavailable)?;
        let start=receipt(c,sid,tid,"native.plan.start")?.ok_or_else(doc::unavailable)?;
        let root_hash=doc::hash(path.as_bytes());
        if std::path::Path::new(&path)!=root||start["write_version"]!=1||start["project"]!=pid||start["root_hash"]!=root_hash||
           start["task"]!=task||start["agent"]!=aid||start["model"]!=mid||start["prompt_hash"]!=doc::hash(original.as_bytes())||receipt(c,sid,tid,"native.plan.proposed")?.is_some(){
            return Err(doc::unavailable());
        }
    Ok((pid,path))
}
pub(super) fn verify_before_proposal(c:&Connection,j:&Job,sha:&str)->Result<()>{
    let Purpose::Draft(task)=j.purpose else{return Err(doc::unavailable())};
    let root=j.plan_dir.as_deref().ok_or_else(doc::unavailable)?;
    let (pid,path)=running_binding(c,SaveOwner::from_job(j),j.mid,root)?;
    if !matches_intent(c,j.sid,j.tid,task,j.aid,j.mid,pid,&path,sha)?{return Err(doc::unavailable());}
    Ok(())
}
/// A committed, unique write intent is a prerequisite for create_new, not evidence that the file exists.
pub(super) async fn begin_write(app:&App,j:&Job,body:&str)->Result<()>{
    let Purpose::Draft(task)=j.purpose else{return Err(doc::unavailable())};
    if body.trim().is_empty()||body.chars().count()>16000||body.contains('\0'){return Err(fail(413,"计划为空或超过 16000 字符，未创建文档"));}
    let root=j.plan_dir.clone().ok_or_else(doc::unavailable)?;
    let (sid,tid,aid,mid)=(j.sid,j.tid,j.aid,j.mid);
    let owner=SaveOwner::from_job(j);
    let sha=doc::hash(body.as_bytes());
    app.db.run(true,move|c|{
        let (pid,path)=running_binding(c,owner,mid,&root)?;
        if receipt(c,sid,tid,"native.plan.write-intent")?.is_some(){return Err(doc::unavailable());}
        let root_hash=doc::hash(path.as_bytes());
        let detail=json!({"v":1,"project":pid,"root_hash":root_hash,"task":task,"agent":aid,"model":mid,
            "path":doc::name(sid,tid),"sha256":sha});
        SaveOwner::one(c.execute("INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?1,?2,'native.plan.write-intent',?3)",params![sid,tid,detail])?)?;
        if !matches_intent(c,sid,tid,task,aid,mid,pid,&path,&sha)?{return Err(doc::unavailable());}
        SaveOwner::one(c.execute("UPDATE turns SET summary=?1 WHERE id=?2 AND session_id=?3 AND status='running' AND plan_status IS NULL AND NOT inherited",
            params![uncertain_note(sid,tid),tid,sid])?)?;
        Ok(())
    }).await
}
pub(super) fn note_after_fallback(c:&Connection,sid:i64,tid:i64)->Result<()>{
    let note=uncertain_note(sid,tid);
    SaveOwner::one(c.execute("UPDATE turns SET summary=?1 WHERE id=?2 AND session_id=?3 AND status='failed' AND NOT inherited",params![note,tid,sid])?)?;
    let body=json!({"text":note,"plan_write_status":"unconfirmed"});
    SaveOwner::one(c.execute("INSERT INTO messages(session_id,turn_id,sender_type,msg_type,content,token_usage,deleted) VALUES(?1,?2,'system','text',?3,0,0)",
        params![sid,tid,body])?)?;
    SaveOwner::one(c.execute("UPDATE sessions SET message_revision=message_revision+1 WHERE id=?1",[sid])?)?;
    Ok(())
}
fn card(c: &Connection, sid: i64, tid: i64, path: &str, phase: &str, digest: Option<&str>) -> Result {
    let text = match phase {
        "proposed" => "方案已生成，请确认后执行",
        "confirmed" => "方案已确认，开始执行",
        _ => "方案已取消，任务停止",
    };
    let mut content = json!({"plan_doc_path":path,"plan_status":phase,"text":text});
    if phase == "proposed" {
        content["agent_name"] = json!("Main");
        if let Some(digest)=digest {
            let pid:Option<i64>=c.query_row("SELECT project_id FROM sessions WHERE id=?1",[sid],|r|r.get(0))?;
            if let Some(pid)=pid{
                content["plan_sha256"]=json!(digest);content["plan_project_id"]=json!(pid);
            }
        }
    }
    // The propose, confirm and decline callers all publish a newly saved card,
    // not an unrelated earlier message left in the connection's rowid slot.
    let added = c.execute("INSERT INTO messages(session_id,turn_id,sender_type,msg_type,content,token_usage,deleted) VALUES(?,?,'system','plan',?,0,0)",params![sid,tid,content])?;
    saved_owned_message(c, added, sid, tid)
}
pub(super) fn settled(
    c: &Connection,
    j: &Job,
    status: &str,
    checksum: Option<&str>,
    saved: &mut Vec<V>,
) -> Result<()> {
    let Some(task) = j.purpose.task() else {
        return Ok(());
    };
    let task_status = if status == "completed" {
        "done"
    } else {
        status
    };
    SaveOwner::from_job(j).settle_request(c, task_status)?;
    if status == "awaiting_confirmation" {
        let path = doc::name(j.sid, j.tid);
        let digest = checksum.ok_or_else(doc::unavailable)?;
        let start=receipt(c,j.sid,j.tid,"native.plan.start")?;
        let mut info = json!({"task":task,"model":j.mid,"sha256":digest,"agent":j.aid});
        if start.as_ref().is_some_and(|r|r["write_version"]==1){
            let (pid,path)=c.query_row("SELECT p.id,coalesce(nullif(s.worktree_path,''),p.path) FROM projects p JOIN sessions s ON s.project_id=p.id
                WHERE s.id=?1 AND s.model_id=?2 AND NOT p.archived AND s.status='active' AND s.permission_mode IN ('agent','plan')
                AND s.side_parent_id IS NULL",[j.sid,j.mid],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?)))?;
            if !matches_intent(c,j.sid,j.tid,task,j.aid,j.mid,pid,&path,digest)?{return Err(doc::unavailable());}
            info["write_version"]=json!(1);
        }
        SaveOwner::one(c.execute(
            "INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'native.plan.proposed',?)",
            params![j.sid, j.tid, info],
        )?)?;
        SaveOwner::one(c.execute(
            "UPDATE turns SET plan_doc_path=?1,plan_status='proposed',summary='方案文档已生成，等待用户确认'
             WHERE id=?2 AND session_id=?3 AND status='awaiting_confirmation' AND NOT inherited",
            params![path, j.tid, j.sid],
        )?)?;
        saved.push(card(c, j.sid, j.tid, &path, "proposed", Some(digest))?);
    } else if matches!(j.purpose, Purpose::Execute(_)) && status == "completed" {
        SaveOwner::one(c.execute(
            "UPDATE turns SET plan_status='done'
             WHERE id=?1 AND session_id=?2 AND status='completed' AND NOT inherited",
            [j.tid, j.sid],
        )?)?;
    }
    Ok(())
}
pub(super) fn announce(app: &App, sid: i64, tid: i64, purpose: Purpose) {
    let Purpose::Draft(task) = purpose else {
        return;
    };
    app.hub.publish(sid,"task.proposed",json!({"turn_id":tid,"session_id":sid,"request_task_id":task,"group_task_id":0,"reasons":[],"plan_doc_path":doc::name(sid,tid),"steps":[]}));
}
fn pending(c: &Connection, tid: i64) -> Result {
    let row = single(
        rows(
            c,
            "SELECT session_id AS sid,inherited,status,plan_status,plan_doc_path FROM turns WHERE id=?",
            [tid],
        )?,
        "turn 不存在",
    )?;
    if row["inherited"] == 1 {
        return Err(fail(409, "继承的历史记录仅供查看，请发送新消息继续"));
    }
    if row["status"] != "awaiting_confirmation" {
        return Err(conflict());
    }
    Ok(row)
}
fn id(row: &V, key: &str) -> Result<i64> {
    row[key].as_i64().ok_or_else(doc::unavailable)
}
fn reject(c: &Connection, tid: i64) -> Result<(i64, V)> {
    let row = pending(c, tid)?;
    let sid = id(&row, "sid")?;
    if c.query_row(
        "SELECT EXISTS(SELECT 1 FROM agents WHERE session_id=? AND turn_id=? AND status='running')",
        [sid, tid],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(conflict());
    }
    if c.execute("UPDATE turns SET status='cancelled',plan_status='cancelled',summary='方案已取消，任务停止',completed_at=? WHERE id=? AND status='awaiting_confirmation' AND NOT inherited",params![now(c)?,tid])?!=1{return Err(conflict())}
    c.execute("UPDATE tasks SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE session_id=? AND turn_id=? AND status IN ('proposed','pending','running','in_progress','awaiting_confirmation')",[sid,tid])?;
    c.execute("UPDATE sessions SET message_revision=message_revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?",[sid])?;
    let m = card(
        c,
        sid,
        tid,
        row["plan_doc_path"].as_str().unwrap_or_default(),
        "cancelled", None,
    )?;
    Ok((sid, m))
}

fn snapshot(c: &Connection, tid: i64) -> Result {
    let row = pending(c, tid)?;
    let sid = id(&row, "sid")?;
    if row["plan_status"] != "proposed" || row["plan_doc_path"] != doc::name(sid, tid) {
        return Err(doc::unavailable());
    }
    let cur = rows(
            c,
            r#"SELECT s.id AS sid,p.id AS project,coalesce(nullif(s.worktree_path,''),p.path) AS path,json_extract(h.detail,'$.write_version') AS start_version,json_extract(l.detail,'$.write_version') AS write_version, m.id AS user_id, json_extract(m.content,'$.text') AS original,
         k.id AS task, a.id AS aid,s.model_id AS mid,m.content AS raw_user,
         json_extract(h.detail,'$.material_hash') AS material_hash,
         (SELECT is_multimodal FROM models WHERE id=s.model_id) AS multimodal,
         json_extract(l.detail,'$.sha256') AS checksum,
         json_extract(h.detail,'$.prompt_hash') AS expected,
         json_extract(h.detail,'$.name') AS name,json_extract(h.detail,'$.provider') AS provider
       FROM sessions s JOIN projects p ON p.id=s.project_id
       JOIN turns t ON t.session_id=s.id AND t.id=?2
       JOIN messages m ON m.id=t.user_message_id AND m.session_id=s.id AND m.turn_id=t.id
       JOIN tasks k ON k.turn_id=t.id AND k.session_id=s.id AND k.kind='request' AND k.status='awaiting_confirmation'
       JOIN agents a ON a.id=k.agent_id AND a.session_id=s.id AND a.turn_id=t.id AND a.kind='main' AND a.status='idle'
       JOIN audit_logs l ON l.turn_id=t.id AND l.session_id=s.id AND l.action='native.plan.proposed'
       JOIN audit_logs h ON h.turn_id=t.id AND h.session_id=s.id AND h.action='native.plan.start'
       WHERE s.id=?1 AND s.status='active' AND NOT p.archived AND s.permission_mode IN ('agent','plan')
         AND s.side_parent_id IS NULL
         AND NOT m.deleted AND m.sender_type='user' AND m.msg_type='text'
         AND json_extract(l.detail,'$.model')=s.model_id AND json_extract(l.detail,'$.agent')=a.id
         AND json_extract(l.detail,'$.task')=k.id AND json_extract(h.detail,'$.task')=k.id
         AND NOT EXISTS(SELECT 1 FROM turns x WHERE x.session_id=s.id AND (x.id>t.id OR x.status='running'))
       LIMIT 1"#,
            [sid, tid],
        )?.pop().ok_or_else(doc::unavailable)?;
    let path=cur["path"].as_str().ok_or_else(doc::unavailable)?;
    doc::registered(path)?;
    if !cur["start_version"].is_null()||!cur["write_version"].is_null()||receipt(c,sid,tid,"native.plan.write-intent")?.is_some(){
        if cur["start_version"]!=1||cur["write_version"]!=1||
            !matches_intent(c,sid,tid,id(&cur,"task")?,id(&cur,"aid")?,id(&cur,"mid")?,id(&cur,"project")?,path,
                cur["checksum"].as_str().ok_or_else(doc::unavailable)?)?{return Err(doc::unavailable());}
    }
    let prompt = cur["original"].as_str().ok_or_else(doc::unavailable)?;
    if cur["expected"] != doc::hash(prompt.as_bytes()) {
        return Err(doc::unavailable());
    }
    let raw=cur["raw_user"].as_str().ok_or_else(conflict)?;
    let material:V=serde_json::from_str(raw).map_err(|_|conflict())?;
    if (!cur["material_hash"].is_null() || ["attachments","refs"].iter().any(|k|material[*k].as_array().is_some_and(|v|!v.is_empty())))
        && cur["material_hash"]!=doc::hash(raw.as_bytes()){
        return Err(fail(409,"计划原始资料已变化，请重新核对后生成计划"));
    }
    Ok(cur)
}

/// plan-r0108-13：确认方案进入实施时，若会话处于 plan 模式，原子切回 agent 模式并递增 message_revision。
fn confirm_session_mode(c: &Connection, sid: i64) -> Result<Option<String>> {
    let prev_mode: String = c
        .query_row("SELECT permission_mode FROM sessions WHERE id=?1", [sid], |r| r.get(0))
        .optional()?
        .unwrap_or_default();
    c.execute(
        "UPDATE sessions SET permission_mode = CASE WHEN permission_mode = 'plan' THEN 'agent' ELSE permission_mode END, message_revision = message_revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?1",
        [sid],
    )?;
    let next_mode: String = c
        .query_row("SELECT permission_mode FROM sessions WHERE id=?1", [sid], |r| r.get(0))
        .optional()?
        .unwrap_or_default();
    if prev_mode == "plan" && next_mode == "agent" {
        Ok(Some("agent".to_owned()))
    } else {
        Ok(None)
    }
}

fn claim(c: &Connection, tid: i64, before: &V, body: String, wire: &Transport, desktop:bool,
    selected:Option<&super::refs::Selected>, mut materials:Vec<V>) -> Result<(Start, Option<String>)> {
    let current = snapshot(c, tid)?;
    if current != *before {
        return Err(conflict());
    }
    let sid = id(&current, "sid")?;
    let task = id(&current, "task")?;
    let aid = id(&current, "aid")?;
    let binding=if desktop{
        crate::provider_transport::select(c,id(&current,"mid")?)?.map(|b|b.attach(c,sid)).transpose()?
    }else{None};
    let mid=id(&current,"mid")?;
    let ta3_revision=if desktop {crate::ta3::send_revision(c,mid)} else {None};
    if let Some(revision)=&ta3_revision {
        if !c.query_row("SELECT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2
            AND action='native.provider.send' AND json_valid(detail) AND json_extract(detail,'$.revision')=?3)",
            params![sid,tid,revision],|r|r.get::<_,bool>(0))? {return Err(conflict());}
    }else if let Some(b)=&binding{
        crate::provider_transport::verify_turn(c,sid,tid,b)?;
    }else{
        crate::provider_transport::reject_retarget(c,sid,tid)?;
    }
    let model = workflow_model::resolve(c, sid, wire,binding.as_ref())?;
    if current["name"] != model.name || current["provider"] != model.provider {
        return Err(doc::unavailable());
    }
    let workspace_info = c
        .query_row(
            "SELECT s.project_id, coalesce(nullif(s.worktree_path,''), p.path, '')
             FROM sessions s LEFT JOIN projects p ON p.id=s.project_id WHERE s.id=?1",
            [sid],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    let env_agent_opt = std::env::var("CHATCODER_AGENT_TOOLS").ok();
    let ws_dir = workspace_info
        .as_ref()
        .map(|(_, p)| p.trim())
        .filter(|p| !p.is_empty() && std::path::Path::new(p).is_dir())
        .map(std::path::PathBuf::from);
    let enable_tools = env_agent_opt.as_deref() == Some("1") && ws_dir.is_some();
    let ta3=if let Some(revision)=ta3_revision {
        let pid=workspace_info.as_ref().ok_or_else(conflict)?.0;
        let (b,_)=crate::ta3::select_send(c,sid,mid,&json!({
            "model_id":mid,"project_id":pid,"provider_revision":revision,
            "client_request_id":format!("confirmed-plan-{}",crate::room_live::key()?),
            "ta3_send_intent":if enable_tools {"manual_tools_v1"}else{"manual_text_v1"}
        }))?.ok_or_else(conflict)?;
        Some(b)
    }else{None};
    let limits = crate::global::limits();
    let sys_content = if enable_tools {
        let base = ws_dir
            .as_deref()
            .zip(workspace_info.as_ref())
            .and_then(|(ws, (pid, _))| {
                crate::agent_context::assemble_system_prompt(c, sid, *pid, ws, "agent")
            })
            .unwrap_or_default();
        format!(
            "该计划已由用户确认，请严格按计划逐步使用工具完成实施并核查验证结果。\n\n{base}"
        )
    } else {
        "该计划已由用户确认。当前环境未开启本机工具能力，请直接给出可执行的文本成果，不要声称已修改文件或执行命令。".into()
    };
    let mut request = json!({"model":model.name,"stream":true,"stream_options":{"include_usage":true},
    "max_tokens":if limits.output>0{limits.output}else{8192},
    "messages":[
     {"role":"system","content":sys_content},
     {"role":"user","content":format!("原始任务：\n{}\n\n已确认的计划：\n{}",current["original"].as_str().unwrap_or_default(),body)}
    ]});
    // plan-align23-2 执行前重新核对所有引用归属和附件指纹。只保留当前确认计划与最初用户意图。
    if !materials.is_empty(){
        let original=request["messages"][1]["content"].take();
        materials.insert(0,json!({"type":"text","text":original}));
        request["messages"][1]["content"]=V::Array(materials);
    }
    if let Some(mut refs)=selected.cloned(){
        refs.verify_scope(c,sid,true)?;
        request["messages"].as_array_mut().ok_or_else(conflict)?.insert(1,refs.for_model());
    }
    if !crate::agent_context::is_reasoning_no_temp_model(&model.name) {
        request["temperature"] = json!(limits.temperature);
    }
    let agent_ctx = if enable_tools {
        let ws = ws_dir.unwrap();
        let has_git = crate::desktop_git::current().is_some_and(|r| r.is_ok());
        let allow_q = std::env::var("CHATCODER_LOCAL_QUESTIONS").as_deref() == Ok("1") || desktop;
        let mut schemas = crate::agent_tools::schemas_for_mode("agent", has_git, allow_q);
        if desktop { crate::desktop_info::offer(&mut schemas); }
        request["tools"] = V::Array(schemas);
        Some(crate::agent_tools::ToolContext {
            sid,
            tid,
            project_id: workspace_info.map(|(pid, _)| pid).unwrap_or(0),
            workspace: ws,
            mode: "agent".into(),
        })
    } else {
        None
    };
    if model.limit==0 { return Err(doc::unavailable()); }
    crate::agent_compact::budget::check_outbound(&request,model.limit)?;
    if c.execute("UPDATE turns SET status='running',plan_status='confirmed',completed_at=NULL WHERE id=? AND status='awaiting_confirmation' AND plan_status='proposed' AND NOT inherited",[tid])?!=1{return Err(conflict());}
    if c.execute("UPDATE tasks SET status='running',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='awaiting_confirmation'",[task])?!=1{return Err(conflict());}
    if c.execute(
        "UPDATE agents SET status='running' WHERE id=? AND turn_id=? AND status='idle'",
        [aid, tid],
    )? != 1
    {
        return Err(conflict());
    }
    let switched_mode = confirm_session_mode(c, sid)?;
    let created = card(c, sid, tid, &doc::name(sid, tid), "confirmed", None)?;
    let job = Job {
        sid,
        tid,
        aid,
        mid: model.id,
        format: model.format,
        binding,
        ta3,
        external: None,
        model: model.name,
        provider: model.provider,
        scheduled: None,
        purpose: Purpose::Execute(task),
        capture_view_order: false,
        history_rows:0,
        history_ids: Vec::new(),
        plan_dir: None,
        agent_ctx,
    };
    let mut start=Start {
        job,
        turn: V::Null,
        created:super::intake_user(c,sid,tid,id(&current,"user_id")?,true)?,
        request,
    };
    super::turn_configuration::finalize(c,&mut start,selected.is_some())?;
    start.created=created;
    Ok((start, switched_mode))
}
pub(super) async fn decline_pending(app: &App, tid: i64) -> Result<()> {
    let (sid, m) = app.db.run(true, move |c| reject(c, tid)).await?;
    app.hub.publish(sid, "message.created", json!({"msg":m}));
    app.hub.publish(
        sid,
        "turn.updated",
        json!({"turn_id":tid,"status":"cancelled"}),
    );
    Ok(())
}

pub(super) async fn approve_pending(app: &App, tid: i64) -> Result<Option<String>> {
    let admission = app.engine.lifecycle.reserve()?;
    let before = app.db.run(false, move |c| snapshot(c, tid)).await?;
    let sid = id(&before, "sid")?;
    let input:V=serde_json::from_str(before["raw_user"].as_str().ok_or_else(conflict)?).map_err(|_|conflict())?;
    let selected=super::refs::prepare_saved(&input["refs"],&app.db,sid).await?;
    let materials=crate::model_uploads::reader::restore(&input["attachments"],before["multimodal"]==1).await?;
    let permit = app
        .engine
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| fail(429, "本机推理队列已满"))?;
    let body = doc::read_in(
        before["path"].as_str().map(std::path::PathBuf::from),
        sid,
        tid,
        before["checksum"]
            .as_str()
            .ok_or_else(doc::unavailable)?
            .to_string(),
    )
    .await?;
    let desktop=app.isolated;
    let wire = app.engine.wire.clone();
    let (start, perm_mode, admission) = app
        .db
        .run_then(true, move |c| {
            admission.writing();
            let (start, perm_mode) = claim(c, tid, &before, body, &wire, desktop, selected.as_ref(), materials)?;
            Ok((start, perm_mode, admission))
        }, |(start, perm_mode, admission)| (start, perm_mode, admission.committed()))
        .await?;
    app.inputs.open(sid, tid, start.job.ta3.as_ref().is_none_or(|b|b.tools_allowed()));
    let abort = app.jobs.begin(sid, tid);
    if let Some(ref mode) = perm_mode {
        // plan-r0108-13：广播会话权限模式切换，确保右侧面板与多窗格同步刷新。
        app.hub.publish(
            sid,
            "session.updated",
            json!({"session_id": sid, "permission_mode": mode}),
        );
    }
    app.hub
        .publish(sid, "message.created", json!({"msg":start.created}));
    app.hub.publish(
        sid,
        "turn.updated",
        json!({"turn_id":tid,"status":"running"}),
    );
    let shutdown = admission.shutdown_signal();
    admission.spawn(run(app.clone(), start.job, start.request, abort, permit, shutdown));
    Ok(perm_mode)
}

#[path = "desktop_recovery.rs"]
mod stranded;

/// Startup-only: do not open files, retry providers, recreate documents, approve, or adopt old output.
fn recover_write_intents(c:&Connection)->Result<()>{
    if c.is_autocommit(){return Err(doc::unavailable());}
    let pending=rows(c,"SELECT s.id AS sid,t.id AS tid,k.id AS task,a.id AS aid,s.model_id AS mid,p.id AS pid,coalesce(nullif(s.worktree_path,''),p.path) AS path,
        json_extract(m.content,'$.text') AS prompt
        FROM turns t JOIN sessions s ON s.id=t.session_id JOIN projects p ON p.id=s.project_id
        JOIN tasks k ON k.session_id=s.id AND k.turn_id=t.id AND k.kind='request' AND k.status='running'
        JOIN agents a ON a.id=k.agent_id AND a.session_id=s.id AND a.turn_id=t.id AND a.kind='main' AND a.status='running'
        JOIN messages m ON m.id=t.user_message_id AND m.turn_id=t.id AND m.session_id=s.id AND m.thread_id IS NULL
        WHERE t.status='running' AND NOT t.inherited AND t.plan_status IS NULL AND t.plan_doc_path IS NULL
        AND s.status='active' AND s.permission_mode IN ('agent','plan') AND s.side_parent_id IS NULL
        AND NOT p.archived AND NOT m.deleted AND m.sender_type='user' AND m.msg_type='text'
        AND CASE WHEN json_valid(m.content) THEN json_extract(m.content,'$.model_id')=s.model_id ELSE 0 END
        AND EXISTS(SELECT 1 FROM audit_logs l WHERE l.session_id=s.id AND l.turn_id=t.id AND l.action='native.plan.write-intent')
        AND NOT EXISTS(SELECT 1 FROM audit_logs l WHERE l.session_id=s.id AND l.turn_id=t.id AND l.action='native.plan.proposed')
        AND NOT EXISTS(SELECT 1 FROM turns x WHERE x.session_id=s.id AND x.id>t.id)",[])?;
    for r in pending {
        let (sid,tid,task,aid,mid,pid)=(id(&r,"sid")?,id(&r,"tid")?,id(&r,"task")?,id(&r,"aid")?,id(&r,"mid")?,id(&r,"pid")?);
        let (Some(path),Some(prompt))=(r["path"].as_str(),r["prompt"].as_str())else{continue};
        let (Ok(Some(start)),Ok(Some(intent)))=(receipt(c,sid,tid,"native.plan.start"),receipt(c,sid,tid,"native.plan.write-intent"))else{continue};
        let Some(sha)=intent["sha256"].as_str().filter(|s|s.len()==64&&s.bytes().all(|b|b.is_ascii_hexdigit()))else{continue};
        if start["write_version"]!=1||start["project"]!=pid||start["agent"]!=aid||start["task"]!=task||start["model"]!=mid||
            start["root_hash"]!=doc::hash(path.as_bytes())||start["prompt_hash"]!=doc::hash(prompt.as_bytes())||
            !matches!(matches_intent(c,sid,tid,task,aid,mid,pid,path,sha),Ok(true)){continue;}
        let owner=SaveOwner{sid,tid,aid,purpose:Purpose::Draft(task)};
        owner.fallback(c)?;
        note_after_fallback(c,sid,tid)?;
    }
    Ok(())
}
pub async fn recover(app: &App) -> Result<()> {
    // The desktop owns the profile lock at this point. CLI databases can have a
    // different live owner, so never apply this restart policy to them.
    if app.isolated && app.db.writable() {
        app.db.run(true, stranded::settle).await?;
        if app.db.session_book().tracked(){app.db.run(true,recover_write_intents).await?;}
    }
    if !app.db.writable() || doc::root().is_err() {
        return Ok(());
    }
    app.db.run(true,move|c|{
      let records=rows(c,"SELECT s.id AS sid,t.id AS tid,k.id AS task,k.agent_id AS aid,coalesce(nullif(s.worktree_path,''),p.path) AS path FROM turns t
        JOIN sessions s ON t.session_id=s.id JOIN projects p ON p.id=s.project_id
        JOIN tasks k ON k.turn_id=t.id AND k.session_id=s.id AND k.kind='request' AND k.status='running'
        JOIN audit_logs l ON l.session_id=s.id AND l.turn_id=t.id AND l.action='native.plan.start'
        WHERE t.status='running' AND NOT t.inherited
          AND CASE WHEN json_valid(l.detail) THEN json_extract(l.detail,'$.task')=k.id ELSE 0 END
          AND NOT EXISTS(SELECT 1 FROM audit_logs w WHERE w.session_id=s.id AND w.turn_id=t.id AND w.action='native.plan.write-intent')",[])?;
      for r in records{
        if doc::registered(r["path"].as_str().unwrap_or_default()).is_err(){continue}
        let tid=id(&r,"tid")?;
        let sid=id(&r,"sid")?;
        let task=id(&r,"task")?;
        let aid=id(&r,"aid")?;
        c.execute("UPDATE turns SET status='failed',summary='计划处理因服务中断停止，请手动重新发起',completed_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'",[tid])?;
        c.execute("UPDATE tasks SET status='failed',updated_at=CURRENT_TIMESTAMP WHERE id=? AND turn_id=? AND status='running'",[task,tid])?;
        c.execute("UPDATE agents SET status='idle' WHERE id=? AND session_id=? AND turn_id=? AND status='running'",[aid,sid,tid])?;
      }
      Ok(())
    }).await
}

#[cfg(test)]
mod plan_mode_switch_tests {
    use super::*;

    fn setup_plan_db(perm_mode: &str) -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(BASE).unwrap();
        c.execute_batch(&format!(
            r#"
            INSERT INTO sessions(id,title,status,pinned,permission_mode,message_revision,last_prompt_tokens,goal_status,goal_turns_used)
            VALUES(1,'计划测试','active',0,'{perm_mode}',3,0,'none',0);
            INSERT INTO turns(id,session_id,status,plan_status,plan_doc_path,token_usage)
            VALUES(10,1,'awaiting_confirmation','proposed','ai/chatcoder-plan-1-10.md',0);
            INSERT INTO agents(id,session_id,turn_id,kind,name,status)
            VALUES(20,1,10,'main','Main','idle');
            INSERT INTO tasks(id,session_id,turn_id,agent_id,kind,title,status,is_hidden,priority,token_usage)
            VALUES(30,1,10,20,'request','测试方案','awaiting_confirmation',0,0,0);
            "#
        ))
        .unwrap();
        c
    }

    #[test]
    fn confirm_session_mode_switches_plan_to_agent_only() {
        let c = setup_plan_db("plan");
        let switched = confirm_session_mode(&c, 1).unwrap();
        assert_eq!(switched.as_deref(), Some("agent"));
        let (mode, rev): (String, i64) = c
            .query_row("SELECT permission_mode, message_revision FROM sessions WHERE id=1", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(mode, "agent");
        assert_eq!(rev, 4);

        // 已处于 agent 模式时再次确认不再重复上报模式切换
        let again = confirm_session_mode(&c, 1).unwrap();
        assert_eq!(again, None);
        let mode2: String = c
            .query_row("SELECT permission_mode FROM sessions WHERE id=1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode2, "agent");
    }

    #[test]
    fn reject_pending_plan_leaves_plan_mode_untouched() {
        let c = setup_plan_db("plan");
        let (sid, msg) = reject(&c, 10).unwrap();
        assert_eq!(sid, 1);
        assert_eq!(msg["msg_type"], "plan");
        let (mode, status, plan_status): (String, String, String) = c
            .query_row(
                "SELECT s.permission_mode, t.status, t.plan_status FROM sessions s JOIN turns t ON t.session_id=s.id WHERE t.id=10",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(mode, "plan");
        assert_eq!(status, "cancelled");
        assert_eq!(plan_status, "cancelled");
    }
}
