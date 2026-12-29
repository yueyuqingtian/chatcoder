//! plan-20261219-full-parity：子代理并发运行时（spawn_subagent / collect_results / subagent_inspect /
//! cancel_subagent / send_to_subagent / report_to_leader）。
//! 使用主库 agents 表（kind='sub'）留痕，后台复用本机模型或已授权绑定执行独立推理任务，通过 hub 推送 wakeup 事件。
use crate::{
    App,
    agent_tools_fs::{ToolOutcome, pick_str},
    store::*,
    wire::{Feed, Reply},
};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, LazyLock, Mutex},
    time::Instant,
};
use tokio::sync::watch;

#[cfg(feature="concentrated-session-stop-preview")]
#[path="subagent_runtime_native.rs"]
pub(crate) mod native;

#[path="subagent_tool_loop.rs"]
mod tool_loop;

#[path="subagent_thread.rs"]
mod thread_log;

struct SubHandle {
    session_id: i64,
    name: String,
    role: String,
    status: String,
    result: String,
    error: Option<String>,
    inbox: Vec<String>,
    cancel: watch::Sender<bool>,
    #[cfg(feature="concentrated-session-stop-preview")]
    native: Option<native::Proof>,
}

type Registry=Mutex<HashMap<i64, Arc<Mutex<SubHandle>>>>;
static SUBS: LazyLock<Registry> = LazyLock::new(Default::default);
fn registry(_app:&App)->&Registry{
    #[cfg(feature="concentrated-session-stop-preview")]
    if crate::schedule::native_stop::enabled(_app){return &_app.native_subagent_runs.entries;}
    &SUBS
}
#[cfg(all(test,feature="concentrated-session-stop-preview"))]
pub(crate) fn qa_legacy_registry(app:&App)->bool{
    std::ptr::eq(registry(app),&*SUBS)
}
struct Prepared{
    aid:i64,mid:Option<i64>,handle:Arc<Mutex<SubHandle>>,rx:watch::Receiver<bool>,
}
impl Prepared{
    fn new(sid:i64,aid:i64,mid:Option<i64>,name:String,role:String)->Self{
        let (cancel,rx)=watch::channel(false);
        Self{aid,mid,rx,handle:Arc::new(Mutex::new(SubHandle{
            session_id:sid,name,role,status:"running".into(),result:String::new(),
            error:None,inbox:Vec::new(),cancel,
            #[cfg(feature="concentrated-session-stop-preview")]
            native:None,
        }))}
    }
}

fn parse_notice_text(raw: &str) -> (String, String, String) {
    let trimmed = raw.trim();
    let Some(rest) = trimmed.strip_prefix("【子代理") else {
        return (String::new(), String::new(), trimmed.to_owned());
    };
    let Some((head, body)) = rest.split_once('】') else {
        return (String::new(), String::new(), trimmed.to_owned());
    };
    let status = if head.starts_with("已完成") {
        "已完成"
    } else if head.starts_with("失败") {
        "失败"
    } else if head.starts_with("已取消") {
        "已取消"
    } else {
        ""
    };
    let title = head
        .split_once('「')
        .and_then(|(_, tail)| tail.rsplit_once('」').map(|(t, _)| t.trim().to_owned()))
        .unwrap_or_default();
    (title, status.to_owned(), body.trim().to_owned())
}

/// plan-20261223-subagent-notice：把「子代理进度上报 / 完成通知」落成主会话里的一行系统消息，
/// 对齐老版 mailbox.publish（sender_type=system、msg_type=text、content.mailbox.kind）。
/// plan-1223-parity-fixes-1：若主轮次仍在运行（turn_live 未封口），先按实时水位入队并广播伪工具事件，
/// 由主循环/终态落库按真实因果顺序写入 SQLite，避免汇报提前落库拿到小 ID 跑到轮次最上方。
pub(crate) async fn notice(app:&App,sid:i64,tid:i64,agent_id:i64,kind:&'static str,text:String){
    let content=json!({"text":text,"mailbox":{"kind":kind,"source_session_id":sid,"agent_id":agent_id}});
    if matches!(kind,"subagent_report"|"subagent_completion") {
        let (title,status,body)=parse_notice_text(&text);
        if let Some(live)=crate::turn_live::push_notice(sid,tid,kind,agent_id,&title,&status,&body,content.clone()){
            let args=json!({"agent_id":(agent_id>0).then_some(agent_id),"title":title,"status":status});
            app.hub.publish(sid,"tool.call",json!({
                "turn_id":tid,"call_key":live.call_key,"tool":kind,"args":args,
                "args_preview":args.to_string(),"text_end":live.text_end,
                "thinking_end":live.thinking_end,"live_rev":live.rev,
            }));
            app.hub.publish(sid,"tool.result",json!({
                "turn_id":tid,"call_key":live.call_key,"tool":kind,"ok":status!="失败",
                "output_preview":body,"live_rev":live.rev,
            }));
            return;
        }
    }
    let saved=app.db.run(true,move|c|{
        // 会话已归档或该轮已撤回：不再往旧消息流里补行。
        let live:bool=c.query_row(
            "SELECT EXISTS(SELECT 1 FROM turns t JOIN sessions s ON s.id=t.session_id
               WHERE t.id=?1 AND s.id=?2 AND s.status='active' AND t.status<>'rolled_back')",
            params![tid,sid],|r|r.get(0))?;
        if !live{return Ok(None);}
        let added=c.execute("INSERT INTO messages(session_id,turn_id,thread_id,sender_type,msg_type,content,token_usage,deleted)
            VALUES(?1,?2,NULL,'system','text',?3,0,0)",params![sid,tid,content])?;
        if added!=1{return Ok(None);}
        Ok(Some(crate::generation::message(c,c.last_insert_rowid())?))
    }).await;
    if let Ok(Some(msg))=saved{
        app.hub.publish(sid,"message.created",json!({"msg":msg}));
    }
}
/// plan-1223-subagent-resume-parity：对齐老版 manager.pending_count —— 本会话仍在运行的子代理数。
/// 子代理每次进入终态都要广播一次 `subagent.pending`：>0 前端保持运行标记，=0 才允许摘除。
pub(crate) async fn announce_pending(app:&App,sid:i64){
    let n:Option<i64>=app.db.run(false,move|c|Ok(c.query_row(
        "SELECT COUNT(*) FROM agents WHERE session_id=?1 AND kind='sub' AND status='running'",
        [sid],|r|r.get(0))?)).await.ok();
    app.hub.publish(sid,"subagent.pending",json!({"session_id":sid,"pending":n}));
}
/// 老版 subagent_inbox.format_completion_row 的同口径文案：前端伪工具行靠头部锚点解析来源与状态。
fn completion_row(aid:i64,title:&str,status:&str,text:&str,error:Option<&str>)->String{
    let title=if title.trim().is_empty(){"(未命名子任务)"}else{title};
    if status=="cancelled"{
        return format!("【子代理已取消 subagent#{aid}「{title}」】");
    }
    if status=="completed"{
        let body: String=text.split("\n\n").map(str::trim).find(|s|!s.is_empty()).unwrap_or("").chars().take(400).collect();
        let head=format!("【子代理已完成 subagent#{aid}「{title}」】");
        return if body.is_empty(){head}else{format!("{head}{body}")};
    }
    let reason: String=error.unwrap_or("未知原因").chars().take(200).collect();
    format!("【子代理失败 subagent#{aid}「{title}」】{reason}")
}

pub(crate) fn is_subagent_tool(name: &str) -> bool {
    matches!(
        name,
        "spawn_subagent"
            | "resume_subagent"
            | "collect_results"
            | "subagent_inspect"
            | "cancel_subagent"
            | "send_to_subagent"
            | "report_to_leader"
    )
}

pub(crate) fn subagent_schemas() -> Vec<V> {
    let cap = crate::global::limits().cap;
    let spawn_desc = format!(
        "创建并后台启动子代理独立完成子任务。当前单会话同时运行子代理上限为 {cap} 个，请勿单批或累计同时在跑超过 {cap} 个；额度已满时请先调用 collect_results 等待现有子代理完成。"
    );
    vec![
        json!({"type":"function","function":{
            "name":"spawn_subagent","description":spawn_desc,
            "parameters":{"type":"object","required":["prompt"],"properties":{
                "name":{"type":"string"},
                "role":{"type":"string"},
                "mode":{"type":"string","enum":["readonly","agent"]},
                "prompt":{"type":"string"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"resume_subagent","description":"从检查点续跑已暂停或失败的子代理，已完成步骤不重做；带 note 时在同一子代理上下文里追加一段说明续做（返工/补充要求）。",
            "parameters":{"type":"object","required":["agent_id"],"properties":{
                "agent_id":{"type":"integer"},
                "note":{"type":"string","description":"追加给该子代理的补充说明，可省略"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"collect_results","description":"等待并汇总本会话已派发子代理的执行结果。",
            "parameters":{"type":"object","properties":{"agent_ids":{"type":"array","items":{"type":"integer"}},"timeout_secs":{"type":"integer"}}}
        }}),
        json!({"type":"function","function":{
            "name":"subagent_inspect","description":"查看某个子代理的当前状态与输出摘要。",
            "parameters":{"type":"object","required":["agent_id"],"properties":{"agent_id":{"type":"integer"}}}
        }}),
        json!({"type":"function","function":{
            "name":"cancel_subagent","description":"取消仍在运行的子代理。",
            "parameters":{"type":"object","required":["agent_id"],"properties":{"agent_id":{"type":"integer"}}}
        }}),
        json!({"type":"function","function":{
            "name":"send_to_subagent","description":"向子代理投递补充说明或跟进消息。",
            "parameters":{"type":"object","required":["agent_id","message"],"properties":{"agent_id":{"type":"integer"},"message":{"type":"string"}}}
        }}),
        json!({"type":"function","function":{
            "name":"report_to_leader","description":"向主代理汇报阶段性发现或结论。",
            "parameters":{"type":"object","required":["summary"],"properties":{"summary":{"type":"string"}}}
        }}),
    ]
}

/// plan-20261223-subagent：子代理可继承的项目只读工具清单（与 Ta+3 子代理白名单同源）。
pub(crate) fn child_tools() -> &'static [&'static str] {
    tool_loop::CHILD_TOOLS
}
/// plan-fix24-11：执行型子代理可继承的完整项目工具清单（含读写与终端，与 Ta+3 执行子代理白名单同源）。
pub(crate) fn child_exec_tools() -> &'static [&'static str] {
    tool_loop::CHILD_EXEC_TOOLS
}
pub(crate) async fn execute(
    app: &App,
    sid: i64,
    tid: i64,
    workspace: &Path,
    name: &str,
    args: &V,
) -> ToolOutcome {
    execute_inner(app,sid,tid,workspace,name,args,None,"").await
}
/// Called only inside the active parent's offered-and-approved spawn execution branch.
pub(crate) async fn execute_from_parent(app:&App,ctx:&crate::agent_tools::ToolContext,name:&str,args:&V,
    request:&V,reply:&Reply)->ToolOutcome {
    if !matches!(name,"spawn_subagent"|"resume_subagent"){return ToolOutcome::err("不是子代理创建请求");}
    let limits = crate::global::limits();
    if !limits.subagents {
        return ToolOutcome::err("子代理功能已在设置中关闭");
    }
    let req_mode = args["mode"].as_str().unwrap_or("").trim().to_ascii_lowercase();
    let req_role = args["role"]
        .as_str()
        .or_else(|| args["agent_type"].as_str())
        .or_else(|| args["subagent_type"].as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let explicit_exec = req_mode == "agent";
    let readonly_role = matches!(req_role.as_str(), "explore" | "explorer" | "plan" | "reviewer" | "review" | "verifier");
    let wants_exec = !matches!(ctx.mode.as_str(), "readonly" | "plan")
        && !matches!(req_mode.as_str(), "readonly" | "read-only" | "read_only" | "explore")
        && (explicit_exec || !readonly_role)
        && args["readonly"].as_bool() != Some(true)
        && args["explore"].as_bool() != Some(true);
    let allow_exec = wants_exec && limits.execute;
    if !wants_exec && !limits.explore {
        return ToolOutcome::err("探索型子代理已在设置中关闭");
    }
    let grant=match tool_loop::Grant::capture(ctx,request,reply,allow_exec){Ok(g)=>g,Err(e)=>return ToolOutcome::err(e)};
    execute_inner(app,ctx.sid,ctx.tid,&ctx.workspace,name,args,Some(grant),ctx.mode.as_str()).await
}
async fn execute_inner(app:&App,sid:i64,tid:i64,workspace:&Path,name:&str,args:&V,grant:Option<tool_loop::Grant>,parent_mode:&str)->ToolOutcome {
    match name {
        "spawn_subagent" => {
            let Some(prompt) = pick_str(args, &["prompt", "task", "task_description"]) else {
                return ToolOutcome::err("缺少 prompt 参数");
            };
            let agent_name = args["name"].as_str().unwrap_or("SubAgent").to_owned();
            let raw_mode = args["mode"].as_str().unwrap_or("").trim().to_ascii_lowercase();
            let raw_role = args["role"]
                .as_str()
                .or_else(|| args["agent_type"].as_str())
                .or_else(|| args["subagent_type"].as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            // plan-20261223-subagent：只读/计划会话只能派发只读子代理（与老版运行时护栏同口径）。
            let parent_readonly = matches!(parent_mode, "readonly" | "plan");
            let explicit_exec = raw_mode == "agent";
            let is_readonly = parent_readonly
                || matches!(raw_mode.as_str(), "readonly" | "read-only" | "read_only" | "explore")
                || (!explicit_exec && matches!(raw_role.as_str(), "explore" | "explorer" | "plan" | "reviewer" | "review" | "verifier"))
                || args["readonly"].as_bool() == Some(true)
                || args["explore"].as_bool() == Some(true);
            let mode = if is_readonly { "readonly" } else { "agent" }.to_owned();
            let role = match raw_role.as_str() {
                "explore" | "explorer" | "plan" => "explore",
                "verifier" | "verification" | "reviewer" | "review" | "check" => "verifier",
                "operator" => "operator",
                "coder" | "implementer" | "default" | "agent" => "coder",
                _ if is_readonly => "explore",
                _ => "coder",
            }
            .to_owned();
            let prompt_owned = prompt.to_owned();
            let ws_buf = workspace.to_path_buf();
            let ready:Result<Prepared>=async {
                #[cfg(feature="concentrated-session-stop-preview")]
                if crate::schedule::native_stop::enabled(app){
                    return native::start(app,sid,tid,agent_name.clone(),role.clone(),mode.clone()).await;
                }
                let n_db = agent_name.clone();
                let r_db = role.clone();
                let m_db = mode.clone();
                let cap = crate::global::limits().cap;
                let (aid,mid) = app
                    .db
                    .run(true, move |c| {
                        let active_subs: i64 = c.query_row(
                            "SELECT COUNT(*) FROM agents WHERE session_id=?1 AND kind='sub' AND status='running'",
                            [sid],
                            |r| r.get(0),
                        )?;
                        if active_subs >= cap {
                            return Err(fail(429, &format!("已达到并行子代理上限（最多 {cap} 个运行中），请等待现有子代理完成后再派发")));
                        }
                        let mid: Option<i64> = c
                            .query_row("SELECT model_id FROM agents WHERE session_id=?1 AND turn_id=?2 AND kind='main' AND status='running'", [sid,tid], |r| r.get(0))
                            .optional()?
                            .flatten();
                        c.execute(
                            "INSERT INTO agents(kind,name,model_id,session_id,turn_id,status,subagent_mode,subagent_role)
                             VALUES('sub',?1,?2,?3,?4,'running',?5,?6)",
                            params![n_db, mid, sid, tid, m_db, r_db],
                        )?;
                        Ok((c.last_insert_rowid(), mid))
                    })
                    .await?;
                let ready=Prepared::new(sid,aid,mid,agent_name.clone(),role.clone());
                registry(app).lock().unwrap().insert(aid,ready.handle.clone());
                Ok(ready)
            }.await;
            let Prepared{aid,mid,handle,rx:mut cancel_rx}=match ready{
                Ok(v)=>v,
                Err(e)=>return ToolOutcome::err(e.1["message"].as_str().unwrap_or("创建子代理失败")),
            };
            let inherited=grant.as_ref().map(tool_loop::Grant::names).unwrap_or_default();
            let effective_exec=grant.as_ref().is_some_and(tool_loop::Grant::can_write);
            let effective_mode=if effective_exec{"agent"}else{"readonly"};
            let writer_life=app.db.session_book().get(crate::session_life::EntityKey::Session(sid));
            // plan-subagent-flow-1：派发即把初始任务提示落库到子代理线程，右侧面板首条即任务来源（对齐老版 loop_dispatch）。
            let _=thread_log::append_user(app,sid,tid,aid,&prompt_owned,writer_life.clone(),None).await;
            // plan-1223-subagent-resume-parity：派发即同步运行计数（老版 loop_dispatch v43 同口径），
            // 前端在子代理运行期间保持会话「运行中」标记。
            let running_now:Option<i64>=app.db.run(false,move|c|Ok(c.query_row(
                "SELECT COUNT(*) FROM agents WHERE session_id=?1 AND kind='sub' AND status='running'",
                [sid],|r|r.get(0))?)).await.ok();
            let pending=json!({"session_id":sid,"turn_id":tid,"agent_id":aid,"name":agent_name,"role":role,"mode":mode,"subagent_mode":mode,"subagent_role":role,"status":"running","offered_tools":inherited,"pending":running_now});
            #[cfg(feature="concentrated-session-stop-preview")]
            if crate::schedule::native_stop::enabled(app){
                let _=native::pending(app,&handle,pending).await;
            }else{
                app.hub.publish(sid,"subagent.pending",pending);
            }
            #[cfg(not(feature="concentrated-session-stop-preview"))]
            app.hub.publish(sid,"subagent.pending",pending);
            let bg_app = app.clone();
            let delegated=grant.is_some();
            tokio::spawn(async move {
                let (status,out_text,err_opt)=if let Some(grant)=grant{
                    grant.drive(&bg_app,aid,mid,&agent_name,&role,&prompt_owned,&handle,&mut cancel_rx,None,None).await
                }else{
                let model_info = bg_app
                    .db
                    .run(false, move |c| {
                        let Some(mid) = mid else {
                            return Ok(None);
                        };
                        let row = c
                            .query_row(
                                "SELECT m.name,m.api_format,coalesce(nullif(m.base_url,''),p.base_url,'')
                                 FROM models m LEFT JOIN providers p ON p.id=m.provider_id WHERE m.id=?1",
                                [mid],
                                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
                            )
                            .optional()?;
                        let binding = crate::provider_transport::select(c, mid)
                            .ok()
                            .flatten()
                            .and_then(|b| b.attach(c, sid).ok());
                        let ta3 = if row.as_ref().is_some_and(|r|r.1=="ta3") {
                            crate::ta3::select_send(c,sid,mid,&json!({"model_id":mid,"ta3_send_intent":"manual_text_v1"}))?.map(|(b,_)|b)
                        } else { None };
                        Ok(row.map(|(m, f, b)| (m, f, b, binding, ta3)))
                    })
                    .await
                    .ok()
                    .flatten();
                match model_info {
                    Some((model_name, fmt, base, binding, ta3)) => {
                        let resolved_fmt = binding
                            .as_ref()
                            .map(|b| b.format)
                            .or_else(||ta3.as_ref().map(|b|b.format))
                            .or_else(|| bg_app.engine.wire.select(&fmt, &base));
                        if let Some(format) = resolved_fmt {
                            let req = json!({
                                "model": model_name,
                                "stream": true,
                                "messages": [
                                    {"role": "system", "content": format!("你是子代理 {agent_name}（角色：{role}）。工作区：{}。请高效完成任务并给出结构化结论。", ws_buf.display())},
                                    {"role": "user", "content": prompt_owned},
                                ]
                            });
                            let feed = Feed {
                                room: None,
                                // plan-subagent-flow-1：使用线程绑定 Hub 推送实时增量给右侧子代理面板，不串入主会话。
                                hub: bg_app.hub.for_thread(aid, Some(tid)),
                                session: sid,
                                agent: aid,
                                started: Instant::now(),
                            };
                            let mut reply = Reply::start(format);
                            reply.ta3 = ta3.map(|b| (b, bg_app.db.clone(), tid));
                            reply.binding = binding.map(|b| (b, bg_app.db.clone(), tid));
                            #[cfg(feature="concentrated-session-stop-preview")]
                            let precise=handle.lock().ok().and_then(|h|h.native.clone());
                            #[cfg(feature="concentrated-session-stop-preview")]
                            let signal_probe=cancel_rx.clone();
                            let send={
                                let transport=bg_app.engine.wire.send_with_admission(&req,&mut reply,&feed,||{
                                    #[cfg(feature="concentrated-session-stop-preview")]
                                    if precise.as_ref().is_some_and(|p|!p.live()||*signal_probe.borrow()){
                                        return true;
                                    }
                                    bg_app.supervisor.is_closing()
                                });
                                tokio::pin!(transport);
                                #[cfg(feature="concentrated-session-stop-preview")]
                                let strict=precise.is_some();
                                #[cfg(not(feature="concentrated-session-stop-preview"))]
                                let strict=false;
                                if strict {
                                    tokio::select! {
                                        biased;
                                        _=cancel_rx.changed()=>None,
                                        r=&mut transport=>Some(r),
                                    }
                                }else{
                                    tokio::select! {
                                        _=cancel_rx.changed()=>None,
                                        r=&mut transport=>Some(r),
                                    }
                                }
                            };
                            match send {
                                None => ("cancelled", reply.text, None),
                                Some(Ok(crate::wire::SendEnd::Complete)) => {
                                    let tokens = reply.usage["completion_tokens"].as_i64().unwrap_or(0).clamp(0, i32::MAX as i64);
                                    if !reply.thinking.is_empty() { feed.emit("thinking.done", json!({"agent_id": aid, "full_text": reply.thinking})); }
                                    if !reply.text.is_empty() { feed.emit("token.done", json!({"agent_id": aid, "full_text": reply.text})); }
                                    let _ = thread_log::append_step_outputs(&bg_app, sid, tid, aid, &agent_name, &reply.thinking, &reply.text, tokens, writer_life.clone(), Some(&cancel_rx)).await;
                                    ("completed", reply.text, None)
                                }
                                Some(Ok(crate::wire::SendEnd::HostClosing)) => ("cancelled", reply.text, None),
                                Some(Err(e)) => {
                                    let err = e.1["message"].as_str().unwrap_or("子代理调用失败").to_owned();
                                    let _ = thread_log::append_error(&bg_app, sid, tid, aid, &agent_name, &err, writer_life.clone()).await;
                                    ("failed", reply.text, Some(err))
                                }
                            }
                        } else {
                            let err = format!("子代理无法使用 {model_name}（{fmt}），请检查模型授权或本地服务配置");
                            let _ = thread_log::append_error(&bg_app, sid, tid, aid, &agent_name, &err, writer_life.clone()).await;
                            ("failed", String::new(), Some(err))
                        }
                    }
                    None => {
                        let err = "会话未绑定可用模型".to_owned();
                        let _ = thread_log::append_error(&bg_app, sid, tid, aid, &agent_name, &err, writer_life.clone()).await;
                        ("failed", String::new(), Some(err))
                    }
                }
                };
                #[cfg(feature="concentrated-session-stop-preview")]
                {
                    let precise=handle.lock().ok().and_then(|h|h.native.clone());
                    if let Some(proof)=precise{
                        let _=native::finish(&bg_app,handle,proof,status,out_text,err_opt).await;
                        // 真实接收器留到收尾之后；写状态不宣布 OS/transport 退出。
                        drop(cancel_rx);
                        return;
                    }
                }
                if delegated{
                    let Some(life)=writer_life else{return;};
                    let current=life.clone();
                    let exact=registry(&bg_app).lock().ok().and_then(|r|r.get(&aid).cloned()).is_some_and(|h|Arc::ptr_eq(&h,&handle));
                    if !exact{return;}
                    let signal=cancel_rx.clone();let hub=bg_app.hub.clone();
                    // 完成通知文本要在正文被移进写事务之前算好：头部锚点供前端伪工具行解析。
                    let notice_status=if *cancel_rx.borrow()||status=="cancelled"{"cancelled"}else{status};
                    let notice_text=completion_row(aid,&agent_name,notice_status,&out_text,err_opt.as_deref());
                    // Unlike the compatibility fallback, a delegated run never finishes by updating a bare numeric ID.
                    let _=bg_app.db.run_owned_write_then(move|c,book,_|{
                        if current.phase()!=crate::session_life::Phase::Live||
                            !book.get(crate::session_life::EntityKey::Session(sid)).is_some_and(|v|Arc::ptr_eq(&v,&current)){
                            return Err(fail(409,"子代理会话代次已变化"));
                        }
                        let stop=*signal.borrow()||status=="cancelled";let terminal=if stop{"cancelled"}else{status};
                        if c.execute("UPDATE agents SET status=?1 WHERE id=?2 AND turn_id=?3 AND session_id=?4 AND kind='sub'
                            AND status='running' AND model_id IS ?5 AND EXISTS(SELECT 1 FROM turns WHERE id=?3 AND session_id=?4 AND NOT inherited)",
                            params![terminal,aid,tid,sid,mid])?!=1{return Err(fail(409,"子代理执行实例已变化"));}
                        Ok((terminal,stop,if stop{String::new()}else{out_text},if stop{None}else{err_opt}))
                    },move|v|{
                        if life.phase()!=crate::session_life::Phase::Live{return;}
                        if let Ok(mut h)=handle.lock(){h.status=v.0.to_owned();h.result=v.2.clone();h.error=v.3.clone();}
                        if v.1{return;}
                        let payload=json!({"session_id":sid,"turn_id":tid,"agent_id":aid,"status":v.0,
                            "summary":v.2.chars().take(240).collect::<String>(),"error":v.3});
                        #[cfg(feature="concentrated-session-stop-preview")]
                        hub.publish_bound(sid,&life,"subagent.wakeup",payload);
                        #[cfg(not(feature="concentrated-session-stop-preview"))]
                        hub.publish(sid,"subagent.wakeup",payload);
                    },|_|()).await;
                    // plan-20261223-subagent-notice：完成通知落成主会话可见行（对齐老版 mailbox 落库）。
                    notice(&bg_app,sid,tid,aid,"subagent_completion",notice_text).await;
                    // plan-1223-subagent-resume-parity：终态同步运行计数，否则侧栏会一直停在「运行中」。
                    announce_pending(&bg_app,sid).await;
                    return;
                }
                {
                    let mut h = handle.lock().unwrap();
                    h.status = status.into();
                    h.result = out_text.clone();
                    h.error = err_opt.clone();
                }
                let st_db = status.to_owned();
                let _ = bg_app
                    .db
                    .run(true, move |c| {
                        c.execute("UPDATE agents SET status=?1 WHERE id=?2", params![st_db, aid])?;
                        Ok(())
                    })
                    .await;
                // plan-20261223-subagent-notice：完成通知落成主会话可见行（对齐老版 mailbox 落库）。
                notice(&bg_app,sid,tid,aid,"subagent_completion",
                    completion_row(aid,&agent_name,status,&out_text,err_opt.as_deref())).await;
                // plan-1223-subagent-resume-parity：终态同步运行计数。
                announce_pending(&bg_app,sid).await;
                bg_app.hub.publish(
                    sid,
                    "subagent.wakeup",
                    json!({
                        "session_id": sid, "turn_id": tid, "agent_id": aid,
                        "status": status, "summary": out_text.chars().take(240).collect::<String>(),
                        "error": err_opt,
                    }),
                );
            });
            // 汇报出口不算项目读取能力，说明里只列真正会读项目的工具。
            let readable:Vec<&str>=inherited.iter().map(String::as_str).filter(|n|*n!="report_to_leader").collect();
            let note=if readable.is_empty(){"本次为纯文本子代理".to_owned()}else if effective_exec{format!("本次可请求的项目工具：{}；逐次核对授权，文件修改归属当前主轮次并支持回滚",readable.join("、"))}else{format!("本次可请求的项目只读工具：{}；逐次核对授权，不包括 Shell 或写入",readable.join("、"))};
            // plan-align23-2：E07 非 Ta+3 且开启执行型子代理开关时按有效授权开放写入工具，否则如实降级提示。
            let cap_note=if mode=="agent" && !effective_exec{"（当前授权或供应商仅接通项目只读工具，本次按只读执行）"}else{""};
            let guard=if parent_readonly{"（当前会话为只读/计划模式，子代理强制只读）"}else{""};
            let limit=crate::global::limits().cap;
            let quota=running_now.map(|n|format!("[并发额度] 上限 {limit}｜当前在跑 {n}｜剩余 {}",(limit-n).max(0))).unwrap_or_else(||"[并发额度] 当前在跑数量待核对".into());
            ToolOutcome::ok(format!("已派发子代理 #{aid}。{note}{guard}{cap_note} {quota}"),
                json!({"agent_id": aid, "status":"running","offered_tools":inherited,
                    "requested_mode":mode,"effective_mode":effective_mode,"cap":limit,"running":running_now}))
        }
        "resume_subagent" => {
            // plan-20261223-subagent-resume：从检查点续跑（对齐老版 subagent_resume.resume_subagent）。
            // 只保留已完成的消息历史，不重做已完成的步骤；父会话只读授权不变。
            let aid = args["agent_id"].as_i64().unwrap_or(0);
            let Some(grant) = grant else {
                return ToolOutcome::err("续跑需要父会话继承的项目只读授权，只能在主会话内调用");
            };
            if aid <= 0 {
                return ToolOutcome::err("缺少 agent_id 参数");
            }
            if let Some(h) = registry(app).lock().unwrap().get(&aid).cloned() {
                let d = h.lock().unwrap();
                if d.session_id != sid {
                    return ToolOutcome::err("无权续跑其他会话的子代理");
                }
                if d.status == "running" {
                    return ToolOutcome::ok(format!("子代理 #{aid} 正在运行，无需续跑"), json!({"agent_id":aid,"state":"already_running"}));
                }
            }
            type ResumeRow = (String, String, String, Option<i64>, String, String);
            let loaded: Result<Option<ResumeRow>> = app.db.run(false, move |c| {
                Ok(c.query_row(
                    "SELECT name,coalesce(subagent_role,''),coalesce(subagent_mode,'readonly'),model_id,coalesce(checkpoint_json,'{}'),status
                     FROM agents WHERE id=?1 AND session_id=?2 AND kind='sub'",
                    params![aid, sid],
                    |r| Ok((r.get::<_,String>(0)?, r.get::<_,String>(1)?, r.get::<_,String>(2)?,
                        r.get::<_,Option<i64>>(3)?, r.get::<_,String>(4)?, r.get::<_,String>(5)?)),
                ).optional()?)
            }).await;
            let (name, role, mode, mid, checkpoint, status) = match loaded {
                Ok(Some(v)) => v,
                Ok(None) => return ToolOutcome::err("未找到该子代理"),
                Err(e) => return ToolOutcome::err(e.1["message"].as_str().unwrap_or("读取子代理断点失败")),
            };
            let has_note = args["note"].as_str().is_some_and(|s| !s.trim().is_empty());
            if status == "completed" && !has_note {
                return ToolOutcome::err("该子代理已完成，无需续跑（如需在同一上下文追加要求，请传入 note 参数）");
            }
            let ck: V = serde_json::from_str(&checkpoint).unwrap_or(json!({}));
            let Some(messages) = ck["messages"].as_array().filter(|l| l.len() >= 2).cloned() else {
                return ToolOutcome::err("没有可用的检查点（该子代理尚未完成任何步骤）");
            };
            let steps = messages.iter().filter(|m| m.get("tool_calls").is_some()).count();
            let prepared = Prepared::new(sid, aid, mid, name.clone(), role.clone());
            let handle = prepared.handle;
            let mut cancel_rx = prepared.rx;
            registry(app).lock().unwrap().insert(aid, handle.clone());
            let cap = crate::global::limits().cap;
            let resumed: Result<i64> = app.db.run(true, move |c| {
                let active_subs: i64 = c.query_row(
                    "SELECT COUNT(*) FROM agents WHERE session_id=?1 AND kind='sub' AND status='running'",
                    [sid],
                    |r| r.get(0),
                )?;
                if active_subs >= cap {
                    return Err(fail(429, &format!("已达到并行子代理上限（最多 {cap} 个运行中），请等待现有子代理完成后再续跑")));
                }
                if c.execute(
                    "UPDATE agents SET status='running',turn_id=?1 WHERE id=?2 AND session_id=?3 AND kind='sub' AND status<>'running'",
                    params![tid, aid, sid],
                )? != 1 {
                    return Err(fail(409, "子代理状态已变化，未继续续跑"));
                }
                Ok(active_subs + 1)
            }).await;
            let running_now = match resumed {
                Ok(n) => n,
                Err(e) => {
                    registry(app).lock().unwrap().remove(&aid);
                    return ToolOutcome::err(e.1["message"].as_str().unwrap_or("续跑状态写入失败"));
                }
            };
            let pending = json!({"session_id":sid,"turn_id":tid,"agent_id":aid,"name":name,"role":role,"mode":mode,"subagent_mode":mode,"subagent_role":role,"status":"running","resumed":true,"pending":running_now});
            app.hub.publish(sid, "subagent.pending", pending);
            let bg_app = app.clone();
            let bg_name = name.clone();
            let bg_role = role.clone();
            // plan-1223-subagent-resume-parity：对齐老版 continue_subagent —— 可带一段补充说明在同一上下文续做。
            let note = args["note"].as_str().map(str::trim).filter(|s|!s.is_empty()).map(|s|s.chars().take(4000).collect::<String>());
            tokio::spawn(async move {
                let (status, out_text, err_opt) = grant
                    .drive(&bg_app, aid, mid, &bg_name, &bg_role, "", &handle, &mut cancel_rx, Some(messages), note)
                    .await;
                if let Ok(mut h) = handle.lock() {
                    h.status = status.into();
                    h.result = out_text.clone();
                    h.error = err_opt.clone();
                }
                let st_db = status.to_owned();
                let _ = bg_app.db.run(true, move |c| {
                    c.execute("UPDATE agents SET status=?1 WHERE id=?2", params![st_db, aid])?;
                    Ok(())
                }).await;
                // plan-20261223-subagent-notice：续跑结束同样落一行完成通知。
                notice(&bg_app,sid,tid,aid,"subagent_completion",
                    completion_row(aid,&bg_name,status,&out_text,err_opt.as_deref())).await;
                // plan-1223-subagent-resume-parity：续跑结束同样同步运行计数。
                announce_pending(&bg_app,sid).await;
                bg_app.hub.publish(sid, "subagent.wakeup", json!({
                    "session_id": sid, "turn_id": tid, "agent_id": aid, "status": status,
                    "summary": out_text.chars().take(240).collect::<String>(), "error": err_opt,
                }));
            });
            let quota = format!("[并发额度] 上限 {cap}｜当前在跑 {running_now}｜剩余 {}", (cap - running_now).max(0));
            ToolOutcome::ok(format!("已从断点续跑子代理 #{aid}，保留 {steps} 步已完成进度。{quota}"),
                json!({"agent_id": aid, "status": "running", "resumed": true, "steps": steps, "cap": cap, "running": running_now}))
        }
        "subagent_inspect" => {
            let aid = args["agent_id"].as_i64().unwrap_or(0);
            let h = registry(app).lock().unwrap().get(&aid).cloned();
            if let Some(h) = h {
                let d = h.lock().unwrap();
                if d.session_id != sid {
                    return ToolOutcome::err("无权查看其他会话的子代理");
                }
                ToolOutcome::ok(
                    format!("[{}] {} — {}", d.status, d.name, d.result.chars().take(1200).collect::<String>()),
                    json!({"agent_id": aid, "name": d.name, "role": d.role, "status": d.status, "result": d.result, "error": d.error}),
                )
            } else {
                ToolOutcome::err("未找到运行记录")
            }
        }
        "cancel_subagent" => {
            #[cfg(feature="concentrated-session-stop-preview")]
            let _gate=if crate::schedule::native_stop::enabled(app){
                match app.native_subagent_runs.hold().await{
                    Ok(v)=>Some(v),Err(_)=>return ToolOutcome::err("无法核实当前子代理"),
                }
            }else{None};
            let aid = args["agent_id"].as_i64().unwrap_or(0);
            let h = registry(app).lock().unwrap().get(&aid).cloned();
            if let Some(h) = h {
                let d = h.lock().unwrap();
                if d.session_id != sid {
                    return ToolOutcome::err("无权取消其他会话的子代理");
                }
                let _ = d.cancel.send(true);
                ToolOutcome::ok(format!("已发送取消信号给子代理 #{aid}"), json!({"agent_id": aid, "cancelled": true}))
            } else {
                ToolOutcome::err("未找到该子代理")
            }
        }
        "send_to_subagent" => {
            let aid = args["agent_id"].as_i64().unwrap_or(0);
            let msg = args["message"].as_str().unwrap_or("").to_owned();
            let h = registry(app).lock().unwrap().get(&aid).cloned();
            if let Some(h) = h {
                let mut d = h.lock().unwrap();
                if d.session_id != sid {
                    return ToolOutcome::err("无权向其他会话的子代理发消息");
                }
                if d.status!="running"||msg.trim().is_empty()||msg.len()>8192||d.inbox.len()>=16{
                    return ToolOutcome::err("子代理未运行、消息为空或已达队列上限");
                }
                d.inbox.push(msg);
                ToolOutcome::ok(format!("已投递消息给子代理 #{aid}"), json!({"agent_id": aid, "queued": d.inbox.len()}))
            } else {
                ToolOutcome::err("未找到该子代理")
            }
        }
        "collect_results" => {
            let filter: Option<Vec<i64>> = args["agent_ids"]
                .as_array()
                .map(|a| a.iter().filter_map(V::as_i64).collect());
            let timeout_secs = args["timeout_secs"].as_u64().unwrap_or(20).clamp(1, 120);
            let deadline = Instant::now() + std::time::Duration::from_secs(timeout_secs);
            loop {
                let snapshot: Vec<(i64, String, String, String, Option<String>)> = {
                    let map = registry(app).lock().unwrap();
                    map.iter()
                        .filter_map(|(id, h)| {
                            let d = h.lock().unwrap();
                            if d.session_id != sid {
                                return None;
                            }
                            if let Some(f) = &filter
                                && !f.contains(id)
                            {
                                return None;
                            }
                            Some((*id, d.name.clone(), d.status.clone(), d.result.clone(), d.error.clone()))
                        })
                        .collect()
                };
                if snapshot.is_empty()
                    || snapshot.iter().all(|(_, _, st, _, _)| st != "running")
                    || Instant::now() >= deadline
                {
                    let items: Vec<V> = snapshot
                        .into_iter()
                        .map(|(id, name, status, result, error)| {
                            json!({"agent_id": id, "name": name, "status": status, "result": result, "error": error})
                        })
                        .collect();
                    return ToolOutcome::ok(
                        serde_json::to_string_pretty(&items).unwrap_or_default(),
                        json!({"results": items}),
                    );
                }
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
        }
        "report_to_leader" => {
            let summary = args["summary"].as_str().unwrap_or("").to_owned();
            // plan-20261223-subagent-notice：进度上报同样落一行主会话通知（对齐老版 _on_agent_report）。
            let aid = args["agent_id"].as_i64().unwrap_or(0);
            let text = if aid > 0 {
                format!("【子代理进度上报 subagent#{aid}】{summary}")
            } else {
                format!("【子代理进度上报】{summary}")
            };
            notice(app, sid, tid, aid, "subagent_report", text).await;
            app.hub.publish(
                sid,
                "subagent.wakeup",
                json!({"session_id": sid, "turn_id": tid, "summary": summary}),
            );
            ToolOutcome::ok("已向主代理汇报", json!({"reported": true}))
        }
        _ => ToolOutcome::err(format!("未知子代理工具: {name}")),
    }
}
