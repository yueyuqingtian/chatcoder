//! plan-ui07-1 房间派发按成员选择执行通道，编排与接力共用相同授权和流式快照。
#[path="room_orchestrator.rs"]
mod orchestrator;
#[path="room_team.rs"]
mod team;
use team::Team;
use crate::{
    App,
    prefix::list,
    protocol::Format,
    roles,
    room_live::{Active, key},
    store::*,
    wire::{Feed, Reply},
};
use std::{sync::Arc, time::Instant};

#[derive(Clone)]
enum MemberAuth {
    Local,
    Byok(crate::provider_transport::Binding),
    Ta3(crate::ta3::SendBinding),
    External(crate::external_dispatch::ExternalBinding),
}

#[derive(Clone)]
struct MemberJob {
    slot: usize,
    mid:i64,
    model_name: String,
    effort: String,
    role_prompt: String,
    format: Format,
    auth: MemberAuth,
    tools: Option<crate::agent_tools::ToolContext>,
}

fn targets<'a>(members:&'a [V],body:&V) -> Result<Vec<&'a V>> {
    let requested=list(&body["targets"]);
    let mut selected=Vec::new();
    for agent in requested {
        let entry=members.iter().find(|m| m["agent"]==*agent)
            .ok_or_else(||fail(422,"接收成员无效"))?;
        if selected.contains(&entry) {return Err(fail(422,"接收成员重复"));}
        selected.push(entry);
    }
    if requested.is_empty() {selected.extend(members.iter());}
    if selected.is_empty() {return Err(fail(422,"请选择接收成员"));}
    if selected.iter().any(|m|!matches!(m["agent"].as_str(),Some("chatcoder"|"codex"|"antigravity"))) {
        return Err(fail(409,"所选成员未连接"));
    }
    if selected.iter().any(|m|m["agent"]=="codex") &&
        (!requested.iter().any(|a|a=="codex") || !body["account_id"].as_i64().is_some_and(|v|v>0)) {
        return Err(fail(409,"请明确选择 Codex 成员与账号"));
    }
    Ok(selected)
}

fn resource_body<'a>(body: &'a V) -> &'a V {
    if body["raw_resources"].is_object() && !crate::room_resources::has_any(body) {
        &body["raw_resources"]
    } else {
        body
    }
}

fn mode(room:&V,body:&V)->Result<String>{
    match body["mode"].as_str().or(room["default_mode"].as_str()).unwrap_or("relay") {
        v @ ("parallel"|"relay"|"orchestrated")=>Ok(v.to_owned()),
        _=>Err(fail(422,"协作模式无效")),
    }
}

// plan-ui08-1 支持单成员与混合成员排队；仅保存引用与授权版本，出队时严格重验账号、模型与资源，绝不保存密钥。
pub(crate) fn queued(c:&Connection,wire:&crate::wire::Transport,rid:i64,body:&V)->Result {
    let room=crate::rooms::room(c,rid)?;
    if room["archived"]==true {return Err(fail(409,"协作已归档"));}
    let cwd = c
        .query_row(
            "SELECT path FROM projects WHERE id=?1 AND NOT archived",
            [room["project"].as_i64()],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .ok_or_else(|| fail(409, "项目已归档或工作目录不存在"))?;
    let selected=targets(list(&room["members"]),body)?;
    let target_names: Vec<&str> = selected.iter().filter_map(|m| m["agent"].as_str()).collect();
    let bound = crate::room_resources::validate_and_bind(c, rid, &cwd, &target_names, resource_body(body))?;
    let mut item = json!({
        "id": &key()?[..12],
        "prompt": body["prompt"],
        "targets": target_names,
        "mode": mode(&room, body)?,
        "resources": bound.as_ref().map(|b| b.public.clone()).unwrap_or(V::Null),
        "raw_resources": bound.as_ref().map(|b| b.raw.clone()).unwrap_or(V::Null),
        "created": roles::stamp(),
        "flushing": false,
    });
    for spec in &selected {
        match spec["agent"].as_str().unwrap_or("") {
            "chatcoder" => {
                let mid=spec["model"].as_str().and_then(|v|v.parse::<i64>().ok()).ok_or_else(||fail(409,"请选择有效模型"))?;
                let stamp=if let Some(rev)=crate::ta3::send_revision(c,mid) {
                    if body["provider_revision"]!=rev{return Err(fail(409,"模型授权已变化，请重新排队"));}
                    rev
                } else if let Some(external)=crate::external_dispatch::select(c,mid)? {
                    let expected=external.stamp();
                    if body["provider_revision"]!=expected{return Err(fail(409,"账号已变化，请刷新后重新排队"));}
                    expected
                } else {
                    if body.get("provider_revision").is_some(){return Err(fail(409,"成员通道已变化，请重新选择"));}
                    if let Some(local)=crate::provider_transport::select(c,mid)?{local.attach_room(c,rid)?.stamp()}
                    else{
                        let row=single(rows(c,"SELECT m.api_format,m.name,coalesce(nullif(m.base_url,''),p.base_url,'') AS base FROM models m LEFT JOIN providers p ON m.provider_id=p.id WHERE m.id=? AND m.is_active AND (p.is_active OR m.provider_id IS NULL)",[mid])?,"成员模型不可用")?;
                        if wire.select(row["api_format"].as_str().unwrap_or(""),row["base"].as_str().unwrap_or("")).is_none(){return Err(fail(409,"该成员通道暂不支持排队"));}
                        format!("local:{mid}:{}",row["name"].as_str().unwrap_or(""))
                    }
                };
                item["queued_revision"] = json!(stamp);
            }
            "codex" => {
                let account = crate::desktop_accounts::active(c)?;
                if spec["account_id"] != account.id || body["account_id"] != account.id {
                    return Err(fail(409, "房间 Codex 账号与当前账号不一致，请刷新后重试"));
                }
                item["account_id"] = json!(account.id);
            }
            "antigravity" => {
                if !crate::agy_cli::available() {
                    return Err(fail(409, "未找到 Antigravity CLI，请安装并运行 agy login"));
                }
                item["agy_model"] = spec["model"].clone();
            }
            _ => {}
        }
    }
    Ok(item)
}

pub(crate) fn system_prompt(c:&Connection,member:&V)->Result<String>{
    let mut parts=Vec::new();
    if let Some(prompt)=crate::rooms::system_prompt(){parts.push(prompt);}
    for role in list(&member["roles"]).iter().filter_map(V::as_str){
        let entry=c.query_row("SELECT name,system_prompt,responsibilities FROM collaboration_roles WHERE key=?1",
            [role],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<String>>(2)?))).optional()?;
        if let Some((name,prompt,details))=entry {
            parts.push(format!("你的协作角色：{name}"));
            parts.extend([prompt,details].into_iter().flatten().filter(|s|!s.trim().is_empty()));
        }
    }
    Ok(parts.join("\n\n"))
}

pub(crate) fn can_handle_multi(c: &Connection, wire: &crate::wire::Transport, rid: i64, body: &V) -> bool {
    let Ok(Some((members_raw,default_mode))) = c
        .query_row(
            "SELECT members,default_mode FROM collaboration_rooms WHERE id=?1 AND NOT archived",
            [rid],
            |r| Ok((r.get::<_, String>(0)?,r.get::<_,Option<String>>(1)?)),
        )
        .optional()
    else {
        return false;
    };
    let members: V = serde_json::from_str(&members_raw).unwrap_or_else(|_| json!([]));
    let m_list = list(&members);
    let targets = list(&body["targets"]);
    if targets.len() > 1
        || m_list.len() > 1
        || targets.iter().any(|t| t == "antigravity")
        || crate::room_resources::has_any(resource_body(body))
        || body["mode"].as_str().or(default_mode.as_deref()) == Some("orchestrated")
    {
        return true;
    }
    let Some(spec) = m_list.iter().find(|m| m["agent"] == "chatcoder") else {
        return false;
    };
    let Some(mid) = spec["model"].as_str().and_then(|s| s.parse::<i64>().ok()) else {
        return false;
    };
    let Ok(Some((fmt, base))) = c
        .query_row(
            "SELECT m.api_format,coalesce(nullif(m.base_url,''),p.base_url,'') FROM models m LEFT JOIN providers p ON p.id=m.provider_id WHERE m.id=?1",
            [mid],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()
    else {
        return false;
    };
    // 只有非本机 loopback 夹具的真实模型（BYOK / Ta+3 / 外部账号）才由多成员派发器接管，保证既有冷恢复与单测不变
    wire.select(&fmt, &base).is_none()
}

#[path="room_dispatch_v2.rs"]
pub(crate) mod v2;
fn bind_native(c:&Connection,wire:&crate::wire::Transport,rid:i64,spec:&V,slot:usize)->Result<(i64,V,String,Format,MemberAuth)>{
        let mid = spec["model"]
            .as_str()
            .and_then(|s| s.parse::<i64>().ok())
            .ok_or_else(|| fail(409, "成员尚未绑定有效模型"))?;
        let selected = single(
            rows(
                c,
                "SELECT m.name,m.api_format,m.context_window,coalesce(nullif(m.base_url,''),p.base_url,'') AS base
                 FROM models m LEFT JOIN providers p ON p.id=m.provider_id
                 WHERE m.id=?1 AND m.is_active=1 AND (m.provider_id IS NULL OR p.is_active=1)",
                [mid],
            )?,
            "未找到已启用的成员模型",
        )?;
        let fmt_str = selected["api_format"].as_str().unwrap_or_default();
        let base_str = selected["base"].as_str().unwrap_or_default();
        let model_name = selected["name"].as_str().unwrap_or_default().to_owned();
        let (format, auth) = if fmt_str == "ta3" {
            let Some((binding, _)) = crate::ta3::select_send(c, -rid, mid, &json!({
                "model_id": mid,
                "ta3_send_intent": "manual_text_v1",
                "client_request_id": format!("room-{rid}-{slot}-{}", key()?),
            }))? else {
                return Err(fail(409, "Ta+3 成员模型尚无可核对的发送授权，请重新同步目录"));
            };
            (binding.format, MemberAuth::Ta3(binding))
        } else if matches!(fmt_str, "workbuddy" | "antigravity" | "kiro" | "trae") {
            let ext = crate::external_dispatch::select(c, mid)?
                .ok_or_else(|| fail(409, "外部账号成员模型尚未登录"))?;
            (ext.format(), MemberAuth::External(ext))
        } else if let Some(b) = crate::provider_transport::select(c, mid)? {
            let bound = b.attach_room(c, rid)?;
            (bound.format, MemberAuth::Byok(bound))
        } else if let Some(f) = wire.select(fmt_str, base_str) {
            (f, MemberAuth::Local)
        } else {
            return Err(fail(409, "成员模型缺少可用凭据或未配置本机端点"));
        };
        Ok((mid,selected,model_name,format,auth))
}

fn prepare_multi(
    c: &Connection,
    wire: &crate::wire::Transport,
    rid: i64,
    body: &V,
    admission: Option<(&mut crate::external_member_lifecycle::Admission,&crate::supervisor::Supervisor)>,
) -> Result<Team> {
    let room = single(
        rows(
            c,
            r#"SELECT r.project_id,r.default_mode,r.members AS "members#json",r.contexts AS "contexts#json",r.roles_config AS "roles_config#json",p.path
               FROM collaboration_rooms r LEFT JOIN projects p ON p.id=r.project_id AND NOT p.archived
               WHERE r.id=?1 AND NOT r.archived"#,
            [rid],
        )?,
        "协作会话不存在或已归档",
    )?;
    if !room["path"].as_str().is_some_and(|p| std::path::Path::new(p).is_dir()) {
        return Err(fail(409, "项目已归档或工作目录不存在"));
    }
    if c.query_row(
        "SELECT EXISTS(SELECT 1 FROM collaboration_rounds WHERE room_id=?1 AND running)",
        [rid],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(fail(409, "请等待本轮结束"));
    }
    let prompt = body["prompt"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| fail(422, "请输入消息"))?
        .to_owned();
    let mode=mode(&room,body)?;
    let chosen=targets(list(&room["members"]),body)?;
    let target_names: Vec<&str> = chosen.iter().filter_map(|m| m["agent"].as_str()).collect();
    let cwd = room["path"].as_str().unwrap_or_default().to_owned();
    let resources = crate::room_resources::validate_and_bind(c, rid, &cwd, &target_names, resource_body(body))?;
    let mut history=Vec::new();
    let shared=chosen.len()>1;
    let mut native=None;
    let mut codex=None;
    let mut agy=None;
    let mut jobs_json=Vec::new();
    for (slot,spec) in chosen.iter().enumerate() {
        let agent=spec["agent"].as_str().ok_or_else(||fail(422,"成员无效"))?;
        if agent=="codex" {
            if admission.is_none() || body.get("project_read").is_some() {return Err(fail(409,"当前请求没有外部成员授权"));}
            let account=crate::desktop_accounts::active(c)?;
            if spec["account_id"]!=account.id || body["account_id"]!=account.id {return Err(fail(409,"房间账号已变化，请重新选择"));}
            let prior=room["contexts"]["codex"].as_str().map(str::to_owned);
            jobs_json.push(json!({"agent":agent,"account_id":account.id,"model":spec["model"],"model_name":spec["name"],
                "effort":spec["effort"],"state":"queued","stage":"","text":"","thinking":"","tools":[],"plan":[],"files":[],
                "continued":prior.is_some(),"context_id":prior,"compacted":false,"shared":shared}));
            codex=Some(team::Binding{account,spec:(*spec).clone(),cwd:cwd.clone(),
                role:system_prompt(c,spec)?,prior});
            continue;
        }
        if agent=="antigravity" {
            if !crate::agy_cli::available() {
                return Err(fail(409, "未找到 Antigravity CLI，请安装并运行 agy login"));
            }
            if let Some(expected) = body["agy_model"].as_str()
                && spec["model"].as_str() != Some(expected)
            {
                return Err(fail(409, "排队后 Antigravity 模型已变化，请重新确认"));
            }
            let prior=room["contexts"]["antigravity"].as_str().map(str::to_owned);
            jobs_json.push(json!({"agent":agent,"model":spec["model"],"model_name":spec["name"],
                "effort":spec["effort"],"state":"queued","stage":"","text":"","thinking":"","tools":[],"plan":[],"files":[],
                "continued":prior.is_some(),"context_id":prior,"compacted":false,"shared":shared}));
            agy=Some(team::AgyBinding{spec:(*spec).clone(),cwd:cwd.clone(),
                role:system_prompt(c,spec)?,prior});
            continue;
        }
        let (mid,selected,model_name,format,auth)=bind_native(c,wire,rid,spec,slot)?;
        if let MemberAuth::Ta3(b)=&auth {
            if body.get("queued_revision").or_else(||body.get("provider_revision")).and_then(V::as_str)!=Some(b.revision.as_str()){
                return Err(fail(409,"Ta+3 成员授权已变化，请刷新模型后重试"));
            }
        }else if let MemberAuth::External(ext)=&auth {
            let expected=ext.stamp();
            if body.get("queued_revision").or_else(||body.get("provider_revision")).and_then(V::as_str)!=Some(expected.as_str()){
                return Err(fail(409,"账号已变化，请刷新后重试"));
            }
        }else if body.get("provider_revision").is_some(){
            return Err(fail(409,"成员通道已变化，请重新选择"));
        }else if let Some(revision)=body.get("queued_revision") {
            if !matches!(&auth,MemberAuth::Byok(b) if revision==&b.stamp()) &&
                !matches!(&auth,MemberAuth::Local if revision==&format!("local:{mid}:{model_name}")) {
                return Err(fail(409,"排队后模型或凭据已变化，请重新确认"));
            }
        }
        let tools = crate::room_runtime::room_tools::prepare(&room, body, rid, mid)?;
        if tools.is_some() {
            match &auth {
                MemberAuth::Byok(b) if body["project_read"]["revision"] == b.stamp() => {}
                MemberAuth::Local if body["project_read"]["revision"].is_null() => {}
                _ => return Err(fail(409, "协作模型授权不可用或已发生变化，请刷新后再试")),
            }
        }
        // plan-ui06-1 私聊只续接已成功落库的同房间、同模型上下文，重置后不能读到旧轮次。
        let prefix=format!("{}:{rid}:{mid}:",if matches!(&auth, MemberAuth::Local){"local"}else{"collab"});
        let existing=room["contexts"]["chatcoder"].as_str().filter(|v| v.starts_with(&prefix));
        let ctx_id=match existing {Some(id)=>id.to_owned(), None=>format!("{prefix}{}",key()?)};
        let budget=selected["context_window"].as_u64().unwrap_or(65536).clamp(1,256*1024) as usize;
        history=crate::room_runtime::messages(c,rid,&ctx_id,&prompt,budget)?;
        history.pop();
        let effort = spec["effort"].as_str().unwrap_or("").to_owned();
        jobs_json.push(json!({
            "agent": agent,
            "model": spec["model"],
            "model_name": model_name,
            "effort": effort,
            "state": "queued",
            "stage": "",
            "text": "",
            "thinking": "",
            "tools": [],
            "plan": [],
            "files": [],
            "continued": existing.is_some(),
            "context_id": ctx_id,
            "compacted": false,
            "window": selected["context_window"],
            "shared": shared,
        }));
        if tools.is_some() { jobs_json[slot]["timeline"] = json!([]); }
        native=Some(MemberJob {
            mid,tools,
            slot,
            model_name,
            effort,
            role_prompt: system_prompt(c,spec)?,
            format,
            auth,
        });
    }

    let stamp = roles::stamp();
    let config=room["roles_config"].clone();
    let roles=roles::all(c)?;
    let handoff=crate::rooms::handoff(c,&room,rid)?;
    let planner=jobs_json.iter().position(|j|j["agent"]==config["planner_agent"])
        .or_else(||jobs_json.iter().position(|j|j["agent"]==config["role_owners"]["planner"]))
        .or_else(||jobs_json.iter().position(|j|roles.iter().any(|r|r["can_plan"]==true &&
            j["agent"]==config["role_owners"][r["key"].as_str().unwrap_or("")])))
        .unwrap_or(0);
    let mut jobs_val=if mode=="orchestrated" {
        let mut job=jobs_json[planner].clone();
        job["job_id"]=json!("planner");
        job["step_id"]=json!("plan");
        job["step_title"]=json!("制定执行计划");
        job["role_name"]=json!("规划负责人");
        job["role_key"]=json!("planner");
        json!([job])
    }else{json!(jobs_json)};
    let targets=jobs_json.iter().map(|j|j["agent"].clone()).collect::<Vec<_>>();
    for job in jobs_val.as_array_mut().unwrap(){job["dispatch"]=json!("team-v1");}
    if let Some((ticket,host))=admission && !ticket.writing(host)? {return Err(fail(503,"工作台正在关闭"));}

    let public_resources = resources.as_ref().map(|b| b.public.clone()).unwrap_or(V::Null);
    c.execute(
        "UPDATE collaboration_rooms SET updated=?1,title=CASE WHEN title='' AND NOT EXISTS(SELECT 1 FROM collaboration_rounds WHERE room_id=?2) THEN substr(?3,1,36) ELSE title END WHERE id=?2",
        params![stamp, rid, prompt],
    )?;
    c.execute(
        "INSERT INTO collaboration_rounds(room_id,prompt,jobs,started,running,mode,resources) VALUES(?1,?2,?3,?4,1,?5,?6)",
        params![rid, prompt, jobs_val, stamp, mode, public_resources],
    )?;
    let row = c.last_insert_rowid();
    let snap = json!({
        "id": row, "targets":targets,
        "prompt": prompt,
        "started": stamp,
        "jobs": jobs_val,
        "resources": public_resources,
        "mode": mode,
        "running": true,
        "plan": null,
    });
    Ok(Team{native,codex,agy,resources,history,prompt,mode,snap,templates:jobs_json,config,roles,handoff})
}

async fn run_one_member(
    app: App,
    active: Arc<Active>,
    rid: i64,
    row: i64,
    job: MemberJob,
    prompt: String,
    images: Vec<(std::path::PathBuf, String)>,
    handoff: Vec<V>,
) -> (usize, &'static str, String, String, Option<String>) {
    active.set_slot_state(job.slot, "running", "生成中");
    let mut messages = Vec::new();
    if !job.role_prompt.is_empty() {
        messages.push(json!({"role": "system", "content": job.role_prompt}));
    }
    messages.extend(handoff);
    let user_content = if images.is_empty() {
        json!(prompt)
    } else {
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        let mut parts = vec![json!({"type": "text", "text": prompt})];
        for (path, mime) in images {
            if let Ok(bytes) = std::fs::read(&path)
                && bytes.len() <= 5 * 1024 * 1024
            {
                let url = format!("data:{mime};base64,{}", STANDARD.encode(&bytes));
                parts.push(json!({"type": "image_url", "image_url": {"url": url}}));
            }
        }
        V::Array(parts)
    };
    messages.push(json!({"role":"user","content":user_content}));
    let limits = crate::global::limits();
    let mut req = json!({
        "model": job.model_name,
        "messages": messages,
        "stream": true,
    });
    if !crate::agent_context::is_reasoning_no_temp_model(&job.model_name) {
        req["temperature"] = json!(limits.temperature);
    }
    if limits.output > 0 {
        req["max_tokens"] = json!(limits.output);
    }
    if !job.effort.is_empty() {
        req["reasoning_effort"] = json!(job.effort);
    }
    let feed = Feed {
        room: Some(active.clone()),
        hub: app.hub.clone(),
        session: if matches!(job.auth, MemberAuth::Ta3(_)) { -rid } else { 0 },
        agent: job.slot as i64,
        started: Instant::now(),
    };
    let mut reply = Reply::start(job.format);
    match job.auth {
        MemberAuth::Byok(b) => reply.binding = Some((b, app.db.clone(), row)),
        MemberAuth::Ta3(b) => reply.ta3 = Some((b, app.db.clone(), row)),
        MemberAuth::External(e) => reply.external = Some(e),
        MemberAuth::Local => {}
    }
    let _ = rid;
    let res = if let Some(mut ctx) = job.tools {
        let Ok(permit) = app.engine.slots.clone().try_acquire_owned() else {
            return (job.slot, "failed", String::new(), String::new(), Some("模型并发已满".into()));
        };
        ctx.tid = row;
        req["tools"] = crate::room_runtime::room_tools::schemas();
        let mut abort = active.running();
        let seal = abort.clone();
        let mut polled = false;
        tokio::select! {
            biased;
            _ = abort.changed() => Ok(crate::wire::SendEnd::HostClosing),
            result = crate::agent_loop::drive_agent(&app,&app.engine.wire,&ctx,req,
                &mut reply,&feed,row,permit,&seal,&mut polled,0,Vec::new(),0) => result.map(|end| match end {
                    crate::questions::DriveEnd::Complete => crate::wire::SendEnd::Complete,
                    crate::questions::DriveEnd::HostClosing => crate::wire::SendEnd::HostClosing,
                }),
        }
    } else { app
        .engine
        .wire
        .send_with_admission(&req, &mut reply, &feed, || app.supervisor.is_closing())
        .await };
    if !reply.usage.is_null(){
        active.progress(|snap|if let Some(j)=snap["jobs"].get_mut(job.slot){j["usage"]=reply.usage.clone()});
    }
    match res {
        Ok(crate::wire::SendEnd::Complete) => (job.slot, "done", reply.text, reply.thinking, None),
        Ok(crate::wire::SendEnd::HostClosing) => (job.slot, "stopped", reply.text, reply.thinking, None),
        Err(e) => (
            job.slot,
            "failed",
            reply.text,
            reply.thinking,
            Some(e.1["message"].as_str().unwrap_or("成员生成失败").to_owned()),
        ),
    }
}

pub(crate) use team::dispatch;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_partial_or_duplicate_delivery(){
        let members=json!([{"agent":"chatcoder"},{"agent":"codex"},{"agent":"antigravity"}]);
        for body in [json!({"targets":["chatcoder","unknown"]}),json!({"targets":["chatcoder","chatcoder"]}),
            json!({"targets":["codex"]})] {
            assert!(targets(list(&members),&body).is_err());
        }
        assert_eq!(targets(list(&members),&json!({"targets":["chatcoder"]})).unwrap().len(),1);
        assert_eq!(targets(list(&members),&json!({"targets":["antigravity"]})).unwrap().len(),1);
        assert_eq!(mode(&json!({}),&json!({"mode":"orchestrated"})).unwrap(),"orchestrated");
        assert_eq!(mode(&json!({}),&json!({"mode":"parallel"})).unwrap(),"parallel");
    }
    #[test]
    fn history_is_bound_to_room_and_context(){
        let c=Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE collaboration_rounds(id INTEGER PRIMARY KEY,room_id,prompt,jobs,running);").unwrap();
        for (rid,ctx,state) in [(1,"old","done"),(1,"new","failed"),(2,"new","done"),(1,"new","done")] {
            c.execute("INSERT INTO collaboration_rounds(room_id,prompt,jobs,running) VALUES(?,?,?,0)",
              params![rid,ctx,json!([{"agent":"chatcoder","text":"回复","state":state,"context_id":ctx}])]).unwrap();
        }
        let turns=crate::room_runtime::messages(&c,1,"new","继续",4000).unwrap();
        assert_eq!(turns.len(),3);
        assert_eq!(turns[0]["content"],"new");
        assert_eq!(turns[2]["content"],"继续");
        assert_eq!(crate::room_runtime::messages(&c,1,"reset","重新开始",4000).unwrap().len(),1);
    }
}
