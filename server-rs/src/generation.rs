//! 显式启用的本机文本推理。创建消息/轮次和终结状态各一次短事务；等待模型时不持有数据库连接。
#[path = "plan_turn.rs"]
mod plan;
#[path = "selected_refs.rs"]
pub(crate) mod refs;
#[path="turn_usage.rs"]
pub(crate) mod meter;
#[cfg(all(test,windows))]
#[path="provider_send_tests.rs"]
mod provider_send_tests;
use crate::{
    App,
    generation_lifecycle::{Completion, Runtime, StoreOutcome, Upstream},
    input::Input,
    protocol::Format,
    store::*,
    wire::{Feed, Reply, Transport},
};
pub use plan::recover;
use std::{sync::Arc, time::Instant};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
#[derive(Clone)]
pub struct Engine {
    pub(crate) wire: Transport,
    pub(crate) slots: Arc<Semaphore>,
    pub(crate) lifecycle: Runtime,
}
impl Engine {
    pub fn init() -> std::result::Result<Self, Box<dyn std::error::Error>> {
        Ok(Self {
            wire: Transport::init()?,
            // plan-ui02-1 网络流等待不占用计算线程，允许十几路独立会话并保留有界背压。
            slots: Arc::new(Semaphore::new(16)),
            lifecycle: Runtime::default(),
        })
    }
}
#[derive(Clone)]
struct Job {
    sid: i64,
    tid: i64,
    aid: i64,
    mid: i64,
    format: Format,
    binding: Option<crate::provider_transport::Binding>,
    ta3: Option<crate::ta3::SendBinding>,
    external: Option<crate::external_dispatch::ExternalBinding>,
    model: String,
    provider: String,
    scheduled: Option<(i64, String)>,
    purpose: plan::Purpose,
    plan_dir: Option<std::path::PathBuf>,
    agent_ctx: Option<crate::agent_tools::ToolContext>,
    capture_view_order: bool,
    history_rows: usize,
    history_ids: Vec<Vec<i64>>,
}
struct Start {
    job: Job,
    turn: V,
    created: V,
    request: V,
}
pub(crate) fn message(c: &Connection, id: i64) -> Result {
    single(
        rows(
            c,
            &format!(
                "SELECT {} FROM messages WHERE id=?",
                crate::messages::FIELDS
            ),
            [id],
        )?,
        "消息不存在",
    )
}
fn check_body(i: &Input, may_attach: bool) -> Result<i64> {
    crate::agent_context::check_body(i, may_attach)
}
pub(super) fn unconfirmed_intake() -> Fault {
    fail(409, "无法确认轮次记录已保存，未发送")
}
pub(super) fn intake_one(changed: usize) -> Result<()> {
    if changed != 1 {
        return Err(unconfirmed_intake());
    }
    Ok(())
}
pub(super) fn intake_user(c: &Connection, sid: i64, tid: i64, msg: i64, require_link: bool) -> Result {
    let mut matched = rows(c, &format!(
        "SELECT {} FROM messages WHERE id=?1 AND session_id=?2 AND sender_type='user'
         AND msg_type='text' AND deleted IS 0 AND (?4=0 OR (turn_id=?3 AND thread_id IS NULL))",
         crate::messages::FIELDS), params![msg,sid,tid,require_link])?;
    intake_one(matched.len())?;
    matched.pop().ok_or_else(unconfirmed_intake)
}
fn claim_user_turn(c: &Connection, sid: i64, content: &V) -> Result<(i64, i64)> {
    intake_one(c.execute("INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted) VALUES(?,'user','text',?,0,0)",
        params![sid,content])?)?;
    let user = c.last_insert_rowid();
    intake_one(c.execute("INSERT INTO turns(session_id,user_message_id,status,token_usage,started_at) VALUES(?,?,'running',0,?)",
        params![sid,user,now(c)?])?)?;
    let tid = c.last_insert_rowid();
    intake_one(c.execute("UPDATE messages SET turn_id=?1 WHERE id=?2 AND session_id=?3
        AND sender_type='user' AND msg_type='text' AND deleted IS 0 AND turn_id IS NULL AND thread_id IS NULL",
        params![tid,user,sid])?)?;
    Ok((tid, user))
}
fn claim_main(c: &Connection, sid: i64, tid: i64, mid: i64) -> Result<i64> {
    if let Some(id) = c.query_row(
        "SELECT id FROM agents WHERE kind='main' AND session_id=? ORDER BY id LIMIT 1",
        [sid], |r| r.get::<_, i64>(0),
    ).optional()? {
        intake_one(c.execute("UPDATE agents SET turn_id=?1,model_id=?2,status='running'
            WHERE id=?3 AND session_id=?4 AND kind='main'", params![tid,mid,id,sid])?)?;
        Ok(id)
    } else {
        intake_one(c.execute("INSERT INTO agents(kind,name,model_id,session_id,turn_id,status) VALUES('main','Main',?,?,?,'running')",
            params![mid,sid,tid])?)?;
        Ok(c.last_insert_rowid())
    }
}
fn create(
    c: &Connection,
    i: &mut Input,
    wire: &Transport,
    desktop: bool,
    offer: Option<crate::live_inputs::Suggestion>,
    documents: Option<&crate::model_uploads::Prepared>,
    selected_refs: Option<&refs::Selected>,
) -> Result<Start> {
    let target = if i.route.ends_with("/resume") {
        Some(crate::live_inputs::resume(c, i)?)
    } else {
        None
    };
    let sid = check_body(i, documents.is_some())?;
    if let Some(offer) = offer {
        if offer.sid != sid {
            return Err(fail(409, "建议所属会话错误"));
        }
        offer.accept(c)?;
    }
    let session = single(
        rows(
            c,
            "SELECT s.project_id,s.model_id,s.permission_mode,s.worktree_path,s.status,coalesce(p.path,'') AS project_path
             FROM sessions s LEFT JOIN projects p ON p.id=s.project_id WHERE s.id=?",
            [sid],
        )?,
        "会话不存在",
    )?;
    if !wire.active() && !desktop {
        return Err(fail(409, "未启用本机纯文本模型，未写入消息"));
    }
    if session["status"] == "archived" {
        return Err(fail(409, "请先恢复归档会话"));
    }
    let worktree = session["worktree_path"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if worktree.is_some() && !desktop {
        return Err(fail(409, "本机纯文本模式不支持工作树会话"));
    }
    let workspace_raw = worktree
        .or_else(|| session["project_path"].as_str().map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or("");
    let workspace_dir = (!workspace_raw.is_empty() && std::path::Path::new(workspace_raw).is_dir())
        .then(|| std::path::PathBuf::from(workspace_raw));
    if c.query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=? AND status='running')",
        [sid],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(fail(409, "会话中已有运行中的轮次"));
    }
    let mid = i
        .number("model_id")?
        .or_else(|| session["model_id"].as_i64())
        .ok_or_else(|| fail(400, "请先选择本机文本模型"))?;
    let selected=single(rows(c,"SELECT m.name,m.api_format,m.context_window,m.is_multimodal,coalesce(nullif(m.base_url,''),p.base_url,'') AS base,
     coalesce(p.name,m.provider,'') AS provider,coalesce(m.ta3_meta,'{}') AS ta3_meta FROM models m LEFT JOIN providers p ON p.id=m.provider_id
     WHERE m.id=? AND m.is_active AND (m.provider_id IS NULL OR p.is_active)",[mid])?,"未找到已启用的兼容模型")?;
    let is_ta3 = selected["api_format"] == "ta3";
    let is_external = matches!(selected["api_format"].as_str(), Some("workbuddy" | "antigravity" | "kiro" | "trae"));
    let external = if is_external {
        if !desktop {
            return Err(fail(409, "外部账号模型仅在桌面交互模式下支持派发"));
        }
        Some(crate::external_dispatch::select(c, mid)?.ok_or_else(||fail(409,"未找到可核对的外部模型账号"))?)
    } else {
        None
    };
    let ta3 = if is_ta3 {
        if !desktop || !cfg!(windows) || target.is_some() {
            return Err(fail(409, "Ta+3 暂不支持续跑旧轮次，请发起新对话"));
        }
        let target = crate::ta3::select_send(c, sid, mid, &i.body)?
            .ok_or_else(|| fail(409, "Ta+3 模型尚无可核对的发送授权，请重新同步目录"))?;
        if selected_refs.is_some() && !target.0.tools_allowed() {
            return Err(ta3_text_only());
        }
        Some(target)
    } else { None };
    let binding = if !is_ta3 && !is_external && desktop && (i.route=="/api/turns" || target.is_some()) {
        crate::provider_transport::select(c,mid)?.map(|b|b.attach(c,sid)).transpose()?
    } else { None };
    let external_request=if i.route=="/api/turns"{external.as_ref().map(|b|b.intent(c,sid,&session,&i.body)).transpose()?}else{None};
    let request_id=if let Some(b)=&binding{
        if let Some((tid,_))=target{
            crate::provider_transport::verify_resume(c, sid, tid, b)?;
            None
        }else{
            Some(crate::provider_transport::verify_intent(c,sid,b,&i.body)?)
        }
    }else{
        if external_request.is_none() && ta3.is_none() && i.body.get("provider_revision").is_some(){
            return Err(fail(409,"模型授权已变化，请刷新后重试"));
        }
        if let Some((tid,_))=target{
            crate::provider_transport::reject_retarget(c,sid,tid)?;
        }
        None
    };
    let format = external
        .as_ref()
        .map(crate::external_dispatch::ExternalBinding::format)
        .or_else(|| ta3.as_ref().map(|(b,_)|b.format))
        .or_else(|| binding.as_ref().map(|target|target.format))
        .or_else(|| wire.select(
            selected["api_format"].as_str().unwrap_or_default(),
            selected["base"].as_str().unwrap_or_default(),
        ))
        .ok_or_else(|| fail(409, "模型协议或地址与指定的本机接口不一致"))?;
    let model = selected["name"].as_str().unwrap_or_default().to_owned();
    let provider = selected["provider"].as_str().unwrap_or_default().to_owned();
    let text = i.required("content")?;
    let budget = crate::agent_compact::budget::window(selected["context_window"].as_i64());
    if let Some(bundle)=documents{
        if !bundle.images.is_empty() && selected["is_multimodal"]!=1 && selected["is_multimodal"]!=true{
            return Err(fail(409,"所选模型未启用图片功能，请切换到多模态模型"));
        }
        if bundle.model.is_some_and(|id|id!=mid||session["status"]!="active"){
            return Err(fail(409,"上传后会话或模型已变化，请重新选择附件"));
        }
    }
    let prompt = documents.map_or(text, |bundle| bundle.prompt.as_str());
    let mut verified_refs = selected_refs.cloned();
    if let Some(refs) = verified_refs.as_mut() { refs.verify(c,sid)?; }
    let selected_refs = verified_refs.as_ref();
    let required = crate::agent_compact::budget::text(prompt).saturating_add(selected_refs.map_or(0, |refs| {
        let msg=refs.for_model();
        crate::agent_compact::budget::text(msg["content"].as_str().unwrap_or_default())
    }));
    if required > budget {
        return Err(fail(413, "消息超过本机模型上下文预算"));
    }
    let requested_mode = i.text("mode")?.unwrap_or("");
    let saved_mode = session["permission_mode"].as_str().unwrap_or("");
    let builtin = |mode: &str| matches!(mode, "agent" | "chat" | "readonly" | "plan" | "workflow");
    // Unknown/custom permission profiles cannot be promoted to unrestricted
    // agent by omitting mode. Until the complete tool inheritance is wired,
    // preserve the configuration and explicitly decline this turn.
    if !builtin(saved_mode) || (!requested_mode.is_empty() && !builtin(requested_mode)) {
        return Err(fail(409, "当前自定义或旧版权限模式尚未完整适配，请明确选择受支持的权限模式后再发送"));
    }
    let effective_mode = if requested_mode.is_empty() { saved_mode } else { requested_mode };
    let draft = i.route == "/api/turns" && effective_mode == "plan";
    // plan-align23-2 只先组装不可移除的当轮资料。历史由 finalize 在提交前从同一快照读取一次。
    let mut messages = Vec::new();
    if let Some(refs) = selected_refs {
        messages.push(refs.for_model());
    }
    if let Some(bundle)=documents.filter(|b|!b.images.is_empty()){
        let mut parts=vec![json!({"type":"text","text":prompt})];
        parts.extend(bundle.images.iter().cloned());
        messages.push(json!({"role":"user","content":parts}));
    }else{
        messages.push(json!({"role":"user","content":prompt}));
    }
    let mut request = json!({"messages":messages,"model":model,"stream":true,"stream_options":{"include_usage":true}});
    let env_agent_opt = std::env::var("CHATCODER_AGENT_TOOLS").ok();
    // plan-ui02-1 旧端手动文本请求不能隐式升级为可访问项目的工具任务。
    let ta3_tools = ta3.as_ref().is_some_and(|(b, _)| b.tools_allowed());
    let agent_enabled = (ta3.is_none() || ta3_tools)
        && external.as_ref().is_none_or(crate::external_dispatch::ExternalBinding::supports_tools)
        && env_agent_opt.as_deref() == Some("1")
        && matches!(i.route, "/api/turns" | "/internal/schedule" | "/internal/goal")
        && matches!(effective_mode, "agent" | "readonly" | "plan" | "workflow")
        && workspace_dir.is_some();
    if effective_mode=="workflow" && !agent_enabled {
        return Err(fail(409,"当前模型未启用工作流规划工具，请检查项目目录及模型授权"));
    }
    if ta3_tools && !agent_enabled {
        return Err(fail(409, "无法启用项目工具，请确认项目目录可访问、桌面工具已启用，或切换为对话模式"));
    }
    if agent_enabled
        && let Some(ws_path) = &workspace_dir
        && let Some(sys_prompt) = crate::agent_context::assemble_system_prompt(
            c,
            sid,
            session["project_id"].as_i64().unwrap_or(0),
            ws_path,
            effective_mode,
        )
        && let Some(msgs) = request["messages"].as_array_mut()
    {
        let mut system = sys_prompt;
        if effective_mode=="workflow" {
            // plan-fix24-11：工作流模式与智能体具备相同执行权限，支持规划草稿、按用户指示启动与跟踪状态，而非只读规划。
            system.push_str("\n当前为工作流模式：复杂多阶段任务优先先探索后调用 plan_workflow 规划步骤（execute 节点必须声明 write_scope，explore/review 节点使用只读工具核实事实）。若草稿已存在且用户要求执行或设置无需确认，直接调用 start_workflow(run_id=...) 启动并用 workflow_status 跟踪进度。");
        }
        if crate::global::limits().memory_enabled && matches!(effective_mode, "agent" | "workflow") {
            system.push_str("\n\n用户已开启主动记忆。任务结束前判断是否有可跨任务复用的用户偏好、项目约定或决策原因，先检索去重，再用 memory_write 保存为候选（candidate=true）。不保存密钥、个人信息、临时进度、易查的代码事实和未经确认的推测。用户明确要求记住时可传 candidate=false 直接写入。");
        }
        if is_ta3 {
            if let Some(remote) = selected["ta3_meta"]["systemMessage"].as_str().filter(|v| !v.trim().is_empty()) {
                system.push_str("\n\n");
                system.push_str(remote);
            }
            system.push_str("\n\n");
            system.push_str(crate::ta3_compat::prompt_suffix());
        }
        msgs.insert(0, json!({"role": "system", "content": system}));
    }
    if agent_enabled {
        let has_git = crate::desktop_git::current().is_some_and(|r| r.is_ok());
        let allow_q = std::env::var("CHATCODER_LOCAL_QUESTIONS").as_deref() == Ok("1") || desktop;
        let mut schemas = crate::agent_tools::schemas_for_mode(effective_mode, has_git, allow_q);
        if desktop && matches!(effective_mode, "agent" | "workflow") && i.route=="/api/turns" {
            crate::desktop_info::offer(&mut schemas);
        }
        request["tools"] = V::Array(schemas);
    } else if ta3.is_none() && documents.is_none()
        && format == Format::Chat
        && i.route == "/api/turns"
        && requested_mode == "agent"
        && std::env::var("CHATCODER_LOCAL_QUESTIONS").as_deref() == Ok("1")
    {
        request["tools"] = json!([crate::questions::schema()]);
        request["parallel_tool_calls"] = json!(false);
    }
    let limits = crate::global::limits();
    if !crate::agent_context::is_reasoning_no_temp_model(&model) {
        request["temperature"] = json!(limits.temperature);
    }
    if limits.output > 0 {
        request["max_tokens"] = json!(limits.output)
    }
    if let Some(effort) = i.text("reasoning_effort")?.filter(|s| !s.is_empty()) {
        request["reasoning_effort"] = json!(effort)
    }
    let mut content = json!({"text":text,"model_id":mid});
    if let Some(refs) = selected_refs {
        content["refs"] = refs.content();
    }
    if let Some(bundle) = documents {
        content["attachments"] = bundle.metadata.clone();
    }
    let scheduled = if i.route == "/internal/schedule" {
        let id = i
            .number("scheduled_task_id")?
            .ok_or_else(|| fail(404, "定时任务不存在"))?;
        let stamp = now(c)?;
        if c.execute("UPDATE scheduled_tasks SET last_run_at=?,last_status='triggered',last_error=NULL WHERE id=? AND session_id=? AND name=? AND trim(prompt)=?",
        params![stamp,id,sid,i.text("scheduled_task_name")?,text])?==0{return Err(fail(409,"定时任务配置已变化，请刷新后再试"))}
        content["scheduled_task_id"] = json!(id);
        content["scheduled_task_name"] = i.body["scheduled_task_name"].clone();
        Some((id, stamp))
    } else {
        if i.route == "/internal/goal" {
            content["goal_continuation"] = json!(true);
        }
        None
    };
    let (tid, user) = if let Some((tid, user)) = target {
        if c.execute("UPDATE turns SET status='running',completed_at=NULL,summary=NULL
            WHERE id=?1 AND session_id=?2 AND user_message_id=?3 AND status='interrupted' AND NOT inherited",
            params![tid,sid,user])? != 1 { return Err(fail(409,"轮次状态已变化")); }
        (tid, user)
    } else {
        let (tid, user) = claim_user_turn(c, sid, &content)?;
        c.execute("UPDATE task_suggestions SET status='dismissed',decided_at=? WHERE session_id=? AND status='pending'",params![now(c)?,sid])?;
        (tid, user)
    };
    if let (Some(b),Some(request_id))=(&binding,request_id){
        crate::provider_transport::remember(c,sid,tid,b,&request_id)?;
    }
    if let (Some(b),Some(id))=(&external,external_request){
        crate::provider_transport::record_request(c,sid,tid,&b.stamp(),session["project_id"].as_i64(),&id)?;
    }
    if let Some((b,id))=&ta3 {
        b.remember(c,sid,tid,id)?;
    }
    let snapshot_written = c.execute("INSERT INTO turn_snapshots(session_id,turn_id,user_message_id,file_list,new_files,rolled_back)
        SELECT ?1,?2,?3,'[]','[]',0 WHERE NOT EXISTS(SELECT 1 FROM turn_snapshots WHERE turn_id=?2)",
        [sid,tid,user])?;
    if target.is_none() || snapshot_written != 0 {
        intake_one(snapshot_written)?;
        if !c.query_row("SELECT EXISTS(SELECT 1 FROM turn_snapshots
            WHERE turn_id=?1 AND session_id=?2 AND user_message_id=?3)",
            params![tid,sid,user], |r| r.get::<_,bool>(0))? {
            return Err(unconfirmed_intake());
        }
    } else if !c.query_row("SELECT EXISTS(SELECT 1 FROM turn_snapshots WHERE turn_id=?)",
        [tid], |r| r.get::<_,bool>(0))? {
        // Reuse the old snapshot key for a legacy resume, but an ignored
        // repair insert must not count as an existing snapshot.
        return Err(unconfirmed_intake());
    }
    intake_one(c.execute("UPDATE sessions SET message_revision=message_revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?",[sid])?)?;
    let aid = claim_main(c, sid, tid, mid)?;
    let turn = single(
        rows(
            c,
            r#"SELECT id,session_id,inherited AS "inherited#bool",user_message_id,status,summary,token_usage,started_at,completed_at,plan_doc_path,plan_status
            FROM turns WHERE id=?1 AND session_id=?2 AND user_message_id=?3 AND status='running' AND NOT inherited"#,
            [tid,sid,user],
        )?,
        "turn 不存在",
    )?;
    let created = intake_user(c, sid, tid, user, target.is_none())?;
    if !c.query_row("SELECT EXISTS(SELECT 1 FROM agents WHERE id=?1 AND session_id=?2
        AND turn_id=?3 AND model_id=?4 AND kind='main' AND status='running')",
        params![aid,sid,tid,mid], |r| r.get::<_,bool>(0))? {
        return Err(unconfirmed_intake());
    }
    let agent_ctx = if agent_enabled {
        workspace_dir.map(|workspace| crate::agent_tools::ToolContext {
            sid,
            tid,
            project_id: session["project_id"].as_i64().unwrap_or(0),
            workspace,
            mode: effective_mode.to_owned(),
        })
    } else {
        None
    };
    let capture_view_order = desktop && i.route == "/api/turns" && target.is_none()
        && effective_mode == "agent" && agent_ctx.is_some() && external.is_none() && ta3.is_none();
    let mut job = Job {
        sid,
        tid,
        aid,
        mid,
        format,
        binding,
        ta3:ta3.map(|(binding,_)|binding),
        external,
        model,
        provider,
        scheduled,
        purpose: plan::Purpose::Chat,
        plan_dir: None,
        agent_ctx,
        capture_view_order,
        history_rows:0,
        history_ids: Vec::new(),
    };
    if i.route == "/api/turns" {
        plan::supersede(c, sid)?;
    }
    if draft {
        let (purpose, dir) = plan::start(c, &job, text, &mut request, budget)?;
        job.purpose = purpose;
        job.plan_dir = Some(dir);
    }
    Ok(Start {
        job,
        turn,
        created,
        request,
    })
}

include!("generation_save.rs");

async fn run(
    app: App,
    job: Job,
    request: V,
    mut abort: tokio::sync::oneshot::Receiver<()>,
    permit: OwnedSemaphorePermit,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) -> Completion {
    let sid = job.sid;
    let tid = job.tid;
    // 运行中快照：切回会话/重连时补发实时正文、思考与工具事件。
    crate::turn_live::start(sid, tid, job.aid);
    app.hub.publish(sid, "turn.started", json!({"turn_id":tid}));
    let feed = Feed {
        room: None,
        hub: app.hub.clone(),
        session: sid,
        agent: job.aid,
        started: Instant::now(),
    };
    let mut reply = Reply::start(job.format);
    reply.meter=Some(meter::Meter::new(app.db.clone(),&job));
    reply.binding = job.binding.clone().map(|b| (b, app.db.clone(), tid));
    reply.ta3 = job.ta3.clone().map(|b| (b, app.db.clone(), tid));
    reply.external = job.external.clone();
    if job.capture_view_order {
        reply.enable_view_order();
    }
    use crate::questions::DriveEnd;
    let phase_seal = shutdown.clone();
    let mut provider_polled = false;
    let agent_ctx = job.agent_ctx.clone();
    let user_seed = request["messages"]
        .as_array()
        .and_then(|arr| arr.iter().rev().find(|m| m["role"] == "user"))
        .and_then(|m| m["content"].as_str())
        .unwrap_or("")
        .to_owned();
    let outcome = tokio::select! {
        biased;
        _ = &mut abort => None,
        _ = async {
            if shutdown.wait_for(|closed| *closed).await.is_err() {
                std::future::pending::<()>().await;
            }
        } => None,
        result = async {
            if let Some(ctx) = agent_ctx {
                crate::agent_loop::drive_agent(
                    &app, &app.engine.wire, &ctx, request, &mut reply, &feed, tid, permit,
                    &phase_seal, &mut provider_polled, job.history_rows, job.history_ids.clone(), job.mid,
                ).await
            } else {
                crate::questions::drive(
                    &app, &app.engine.wire, request, &mut reply, &feed, tid, permit,
                    &phase_seal, &mut provider_polled,
                ).await
            }
        } => Some(result),
    };
    // If abort/host close dropped an in-flight actor attempt, do not archive
    // its not-yet-accepted output as the planner's answer.
    reply.discard_deferred();
    let upstream = match &outcome {
        Some(Ok(DriveEnd::Complete)) => Upstream::CompletedLocally,
        _ if provider_polled => Upstream::DeliveryUnknown,
        _ => Upstream::NotPolled,
    };
    if let Some(meter)=&mut reply.meter {meter.finish(&mut reply.usage,reply.first);}
    // plan-align23-2 逐次收据已包含提问前的模型调用，只需关闭仍在等待的提问。
    reply.dialogue.finalize(&feed, tid, &mut V::Null);
    // plan-1223-parity-fixes-1：落库前封口并排空运行期暂存的子代理汇报，保持与工具调用一致的因果时序。
    reply.dialogue.notes.extend(crate::turn_live::seal_notes(sid, tid));
    let (mut status, mut error) = match outcome {
        None | Some(Ok(DriveEnd::HostClosing)) => ("cancelled", None),
        Some(Err(e)) => ("failed", e.1["message"].as_str().map(ToOwned::to_owned)),
        Some(Ok(DriveEnd::Complete)) => ("completed", None),
    };
    let purpose = job.purpose;
    let mut checksum = None;
    let mut intent_committed=false;
    if purpose.drafting() && status == "completed" {
        let plan_ws = job.plan_dir.clone();
        let written=match plan::final_markdown(&reply,job.agent_ctx.is_some()) {
            Ok(body)=>match plan::begin_write(&app,&job,body).await{
                Ok(())=>{
                    intent_committed=true;
                    match crate::plan_doc::write_in(plan_ws.clone(),sid,tid,body).await {
                        Ok(sha)=>crate::plan_doc::read_in(plan_ws,sid,tid,sha.clone()).await.map(|_|sha),
                        Err(e)=>Err(e),
                    }
                },
                Err(e)=>Err(e),
            },
            Err(e)=>Err(e),
        };
        match written {
            Ok(digest) => {
                checksum = Some(digest);
                status = "awaiting_confirmation";
            }
            Err(e) => {
                status = "failed";
                let detail=e.1["message"].as_str().unwrap_or("无法创建计划文档");
                error=Some(if intent_committed{format!("{} {detail}",plan::uncertain_note(sid,tid))}else{detail.to_owned()});
            }
        }
    }
    let summary = reply.text.chars().take(240).collect::<String>();
    let elapsed = feed.started.elapsed().as_millis() as i64;
    let why = error.clone();
    let owner = SaveOwner::from_job(&job);
    let saved = app
        .db
        .run(true, move |c| {
            if intent_committed && status=="awaiting_confirmation"{
                plan::verify_before_proposal(c,&job,checksum.as_deref().ok_or_else(crate::plan_doc::unavailable)?)?;
            }
            save(
                c,
                &job,
                &reply,
                status,
                why.as_deref(),
                elapsed,
                checksum.as_deref(),
            )
        })
        .await;
    let mut latest = V::Null;
    let store = match saved {
        Ok(items) => {
            for mut m in items {
                latest = m["created_at"].clone();
                let replaces_id = m.as_object_mut().and_then(|o| o.remove("_replaces_id"));
                let mut payload = json!({"msg": m});
                if let Some(old_id) = replaces_id {
                    payload["replaces_id"] = old_id;
                }
                app.hub.publish(sid, "message.created", payload);
                if m["msg_type"]=="summary" && m["content"]["checkpoint"]==true {
                    app.hub.publish(sid,"compact.completed",json!({"session_id":sid,"turn_id":tid,"summary_message_id":m["id"]}));
                }
            }
            if status == "awaiting_confirmation" {
                StoreOutcome::AwaitingConfirmationCommitted
            } else {
                StoreOutcome::TerminalCommitted
            }
        }
        Err(_) => {
            status = "failed";
            error = Some(if intent_committed{plan::uncertain_note(sid,tid)}else{"输出未能保存，请检查数据库状态".into()});
            let fallback = app.db.run(true, move |c|{
                owner.fallback(c)?;
                if intent_committed {plan::note_after_fallback(c,sid,tid)?;}
                Ok(())
            }).await;
            // Keep the legacy failure event regardless of fallback outcome.
            if fallback.is_ok() {
                StoreOutcome::FallbackCommitted
            } else {
                StoreOutcome::Unconfirmed
            }
        }
    };
    // plan-1223-parity-fixes-1：先提交数据库终态再关闭轮中通道与任务句柄（对齐老版 engine_turn），
    // 消除「输入接口返回 turn_not_running 而数据库仍为 running」引发的「任务状态正在同步」假死窗口。
    app.inputs.close(sid, tid).await;
    app.jobs.finish(sid, tid);
    let subagent_pending: Option<i64> = app
        .db
        .run(false, move |c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM agents WHERE session_id=?1 AND kind='sub' AND status='running'",
                [sid],
                |r| r.get(0),
            )?)
        })
        .await
        .ok();
    if status == "awaiting_confirmation" {
        plan::announce(&app, sid, tid, purpose);
        app.hub
            .publish(sid, "turn.updated", json!({"turn_id":tid,"status":status}));
        app.hub.publish(
            sid,
            "session.completed",
            json!({"turn_id":tid,"last_activity_at":latest,"subagent_pending":subagent_pending}),
        );
        crate::turn_live::clear(sid, Some(tid));
        return Completion { store, upstream };
    }
    let event = match status {
        "completed" => "turn.completed",
        "failed" => "turn.failed",
        _ => "turn.interrupted",
    };
    if status == "completed" && !user_seed.is_empty() {
        crate::agent_context::maybe_auto_title(&app, sid, &user_seed).await;
        crate::memory_extract::schedule(&app, sid, tid, user_seed);
    }
    app.hub
        .publish(sid, "turn.updated", json!({"turn_id":tid,"status":status}));
    app.hub.publish(
        sid,
        event,
        json!({"turn_id":tid,"status":status,"summary":summary,"error":error,"artifact_ids":[]}),
    );
    app.hub.publish(
        sid,
        "session.completed",
        json!({"turn_id":tid,"last_activity_at":latest,"subagent_pending":subagent_pending}),
    );
    crate::turn_live::clear(sid, Some(tid));
    if status == "completed" {
        crate::session_goal::maybe_continue(&app, sid, tid).await;
    }
    Completion { store, upstream }
}
pub(crate) fn spawn_goal(app: App, goal: crate::session_goal::Continuation) {
    tokio::spawn(async move {
        let input = Input {
            route: "/internal/goal",
            method: "POST".into(),
            ids: Default::default(),
            query: Default::default(),
            body: json!({"session_id": goal.sid, "content": goal.prompt()}),
        };
        let goal=Arc::new(goal);
        if launch_with_goal(&app,input,None,Some(goal.clone())).await.is_err() {
            goal.pause_if_unclaimed(&app).await;
        }
    });
}
pub async fn handle(app: &App, i: Input) -> Result {
    // HTTP 断开不能在事务提交后中止内存状态和 WS 交接。
    let app = app.clone();
    tokio::spawn(async move { dispatch(&app, i).await })
        .await
        .map_err(|_| fail(500, "轮次请求意外中断"))?
}
async fn dispatch(app: &App, i: Input) -> Result {
    launch(app, i, None).await
}
include!("generation_cancel.rs");
include!("generation_cancel_tests.rs");
include!("generation_launch.rs");
include!("generation_writer_tests.rs");
