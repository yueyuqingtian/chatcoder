#[path="agent_history.rs"]
pub(crate) mod agent_history;
#[path="turn_configuration.rs"]
mod turn_configuration;

fn ta3_text_only() -> Fault {
    fail(409, "Ta+3 仅在已授权的工具模式下支持 @ 引用，请切换模式后再发送")
}

async fn launch(app: &App, i: Input, offer: Option<crate::live_inputs::Suggestion>) -> Result {
    launch_with_goal(app,i,offer,None).await
}

async fn launch_with_goal(app: &App, mut i: Input, offer: Option<crate::live_inputs::Suggestion>,
    goal: Option<Arc<crate::session_goal::Continuation>>) -> Result {
    if (i.route=="/internal/goal")!=goal.is_some() {
        return Err(fail(409,"持续目标续跑缺少有效的前序轮次"));
    }
    let resumed = i.route.ends_with("/resume");
    let sid = if resumed {
        None
    } else {
        Some(check_body(&i, true)?)
    };
    // Before the generation slot and any upload reservation or other preflight side effect.
    let admission = app.engine.lifecycle.reserve()?;
    let permit = app
        .engine
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| fail(429, "本机推理队列已满"))?;
    if i.route == "/api/turns"
        && i.text("mode")? == Some("plan")
        && (std::env::var_os("CHATCODER_LOCAL_PLAN_ROOT").is_some()
            || std::env::var_os("CHATCODER_DESKTOP_INTERACTIVE").as_deref()
                != Some(std::ffi::OsStr::new("1")))
    {
        crate::plan_doc::check().await?;
    }
    let planned=(i.route=="/internal/schedule").then(||json!({"task_id":i.body["scheduled_task_id"],"name":i.body["scheduled_task_name"],"next_run_at":i.body["next_run_at"]}));
    #[cfg(feature="concentrated-session-stop-preview")]
    let due_witness=if i.route=="/internal/schedule"&&crate::schedule::native_stop::enabled(app){
        if let Some(v)=i.body.get("_native_stop_due_witness") {
            let mark=if v.is_null(){None}else{
                Some(v.as_str().filter(|s|s.len()==64&&s.bytes().all(|c|matches!(c,b'0'..=b'9'|b'a'..=b'f')))
                    .ok_or_else(||fail(409,"计划启动范围未确认"))?.to_owned())
            };
            let task=i.number("scheduled_task_id")?.ok_or_else(||fail(409,"计划启动范围未确认"))?;
            let sid=sid.ok_or_else(||fail(409,"计划启动范围未确认"))?;
            let next=match i.body.get("next_run_at") {
                Some(V::String(s))=>Some(s.clone()),
                Some(V::Null)=>None,
                _=>return Err(fail(409,"计划启动范围未确认")),
            };
            Some((task,sid,next,mark))
        }else{None} // Manual schedule click is a fresh express user action.
    }else{None};
    let wire=app.engine.wire.clone();
    let desktop=app.isolated;
    // 文件校验和读取放在写事务之外，启动许可也限制并发读取。客户端无权指定内部提示。
    let docs = if let Some(session) = sid {
        crate::model_uploads::prepare(session, &i.body).await?
    } else {
        None
    };
    let selected_refs = refs::prepare(&i,&app.db).await?;
    let receipt_hub=app.hub.clone();
    let (started, mut confirmed, admission) = app
        .db
        .run_owned_write_then(move |c,book,_| {
            #[cfg(feature="concentrated-session-stop-preview")]
            if let Some((task,sid,next,mark))=due_witness.as_ref(){
                crate::schedule::native_stop::verify_dispatch(c,*task,*sid,next.as_deref(),mark)?;
            }
            admission.writing();
            let goal_receipt=if let Some(ticket)=goal {
                Some(ticket.claim(c,book,sid.ok_or_else(||fail(409,"缺少目标会话"))?)?)
            }else{None};
            let mut work = create(
                c,
                &mut i,
                &wire,
                desktop,
                offer,
                docs.as_ref(),
                selected_refs.as_ref(),
            )?;
            // plan-align23-1 派发前按实际工具与当前输入整体分配历史预算，失败时与轮次一起回滚。
            let carry=turn_configuration::finalize(c,&mut work,selected_refs.is_some())?;
            Ok((work, docs, admission,carry,goal_receipt))
        }, move |(_,_,_,_,receipt)| {
            if let Some(receipt)=receipt.take(){receipt.publish(&receipt_hub);}
        }, |(work, docs, admission,carry,_)| ((work,carry), docs, admission.committed()))
        .await?;
    let (started,carry)=started;
    if let Some(bundle) = confirmed.as_mut() {
        bundle.commit();
    }
    drop(confirmed);
    let sid = started.job.sid;
    let tid = started.job.tid;
    // plan-1223-parity-fixes-1：所有运行中轮次（含 Ta+3）均开放轮中直接发送通道，对齐老版 engine_turn。
    app.inputs.open(sid, tid, started.job.ta3.as_ref().is_none_or(|b|b.tools_allowed()));
    let abort = app.jobs.begin(sid, tid);
    if !resumed {
        app.hub.publish(
            sid,
            "session.updated",
            json!({"last_activity_at":started.created["created_at"]}),
        );
        app.hub
            .publish(sid, "message.created", json!({"msg":started.created}));
    }
    if let Some(mut payload) = planned {
        payload["turn_id"] = json!(tid);
        app.hub.publish(sid, "scheduled.triggered", payload);
    }
    if !carry.is_empty(){
        app.hub.publish(sid,"todo.updated",json!({"session_id":sid,"turn_id":tid,"todos":carry,"persisted":true,"is_subagent":false,"carried":true}));
    }
    let shutdown = admission.shutdown_signal();
    admission.spawn(run(
        app.clone(),
        started.job,
        started.request,
        abort,
        permit,
        shutdown,
    ));
    Ok(started.turn)
}


