//! plan-co2d-1 V2 先核验成员和请求代次，再决定通道。运行和继续都在房间互斥区内一次性登记。
use super::*;
use crate::{
    input::Input,
    room_resources as resources,
    rooms::{self, members},
};
use std::collections::HashSet;
use tokio::sync::OwnedSemaphorePermit;
#[path = "room_call_v2.rs"]
mod call;
#[path = "room_exchange.rs"]
mod exchange;
#[path = "room_handoff_v2.rs"]
mod handoff;
#[path = "room_worker_v2.rs"]
mod worker;

struct Task {
    request: V,
    snap: V,
    checkpoint: V,
}
fn text<'a>(v: &'a V, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
fn num(v: &V, k: &str) -> i64 {
    v[k].as_i64().unwrap_or_default()
}
fn stale() -> Fault {
    fail(409, "团队、项目或模型授权已变化，请核对后重新发送")
}
fn open(c: &Connection, rid: i64) -> Result {
    let mut room = rooms::room(c, rid)?;
    if room["contract_version"] != 2 || room["archived"] != false {
        return Err(stale());
    }
    let path: String = c
        .query_row("SELECT path FROM projects WHERE id=? AND NOT archived", [num(&room, "project")], |r| r.get(0))
        .optional()?
        .ok_or_else(stale)?;
    if !std::path::Path::new(&path).is_dir() {
        return Err(fail(409, "项目目录不可用"));
    }
    room["path"] = json!(path);
    Ok(room)
}
pub(crate) fn binding(c: &Connection, wire: &crate::wire::Transport, rid: i64, m: &V) -> Result<String> {
    let fingerprint = match text(m, "agent") {
        "chatcoder" => {
            let (mid, selected, model, _, auth) = bind_native(c, wire, rid, m, 0)?;
            let stamp = match auth {
                MemberAuth::Byok(b) => b.stamp(),
                MemberAuth::Ta3(b) => b.revision.clone(),
                MemberAuth::External(b) => b.stamp(),
                MemberAuth::Local => format!("local:{mid}:{model}"),
            };
            json!([selected, stamp])
        }
        "codex" => {
            let account = crate::desktop_accounts::active(c)?;
            if m["account_id"] != account.id {
                return Err(stale());
            }
            json!([account.id, account.uid, crate::codex_account::locate_executable()?])
        }
        "antigravity" => {
            crate::agy_cli::check_cached_model(m)?;
            json!([crate::agy_cli::locate_executable()?])
        }
        _ => return Err(stale()),
    };
    Ok(members::digest(&fingerprint))
}
fn decide(requested: &str, prompt: &str, count: usize) -> (&'static str, &'static str) {
    if count == 1 {
        return ("parallel", "仅点名一位成员");
    }
    match requested {
        "parallel" => ("parallel", "指定独立回答"),
        "relay" => ("relay", "指定顺序接力"),
        "orchestrated" => ("orchestrated", "指定分工执行"),
        "discuss" => ("discuss", "指定共同讨论"),
        _ if ["分别独立", "独立回答", "对比方案", "各自回答", "各自独立"].iter().any(|v| prompt.contains(v)) => {
            ("parallel", "要求独立对比")
        }
        _ if prompt.contains("接力") || prompt.contains("依次交接") => ("relay", "要求依次交接"),
        _ if prompt.contains("分工执行") || prompt.contains("分工开发") => {
            ("orchestrated", "要求分工，计划待你确认")
        }
        _ => ("discuss", "多人共同讨论"),
    }
}
fn checked_resources(c: &Connection, rid: i64, req: &V, m: &V) -> Result<Option<resources::BoundResources>> {
    if !list(&req["resource_member_ids"]).contains(&m["member_id"]) {
        return Ok(None);
    }
    let mut raw = req["raw_resources"].clone();
    if let Some(exts) = raw["extensions"].as_array_mut() {
        exts.retain(|e| list(&e["agents"]).contains(&m["agent"]));
        for e in exts {
            e["agents"] = json!([m["agent"]]);
        }
    }
    let bound = resources::validate_and_bind(c, rid, text(req, "cwd"), &[text(m, "agent")], &raw)?;
    if let Some(b) = &bound
        && let Some(hash) = req["resource_stamps"].get(text(m, "member_id"))
        && *hash != resource_stamp(b, m)?
    {
        return Err(fail(409, "排队后引用内容已变化，请重新核对资料"));
    }
    Ok(bound)
}
fn resource_stamp(b: &resources::BoundResources, m: &V) -> Result<String> {
    let mut stats = Vec::new();
    for path in b.uploads.iter().map(|u| &u.abs_path).chain(b.project_refs.iter().map(|p| &p.abs_path)) {
        let meta = path.metadata().map_err(|_| fail(409, "所选资料不再可用"))?;
        stats.push(json!([
            meta.len(),
            meta.modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
        ]));
    }
    Ok(members::digest(&json!([b.public, stats, b.hint_for_agent(text(m, "agent"))])))
}
fn freeze(c: &Connection, wire: &crate::wire::Transport, rid: i64, body: &V) -> Result {
    let room = open(c, rid)?;
    if body["contract_version"] != 2 || body.get("targets").is_some() || body.get("mode").is_some() {
        return Err(fail(409, "member_identity_required 请按成员选择接收人"));
    }
    if body["roster_rev"] != room["roster_rev"] || body["generation"] != room["generation"] {
        return Err(stale());
    }
    let ids = list(&body["target_member_ids"]);
    let bindings = list(&body["bindings"]);
    if ids.is_empty() || ids.len() != bindings.len() {
        return Err(fail(422, "请明确选择本轮接收成员"));
    }
    let request = members::token(&body["request_id"])?;
    let prompt = members::field(&body["prompt"], 40000, true)?;
    let requested = members::strategy(&body["strategy"])?;
    let (mode, reason) = decide(requested, &prompt, ids.len());
    let policy = handoff::policy(&rooms::options(), body)?;
    let mut roster = Vec::new();
    let mut seen = HashSet::new();
    for id in ids {
        if !seen.insert(members::token(id)?) {
            return Err(fail(422, "收件成员重复"));
        }
        let mut member = list(&room["members"]).iter().find(|m| m["member_id"] == *id).cloned().ok_or_else(stale)?;
        if !bindings.iter().any(|v| v["member_id"] == *id && v["binding_revision"] == member["binding_revision"]) {
            return Err(stale());
        }
        let stamp = binding(c, wire, rid, &member)?;
        if member["auth_stamp"].is_string() && member["auth_stamp"] != stamp {
            return Err(fail(409, "成员的账号或模型已变化。请编辑团队、核对绑定并保存后再发送"));
        }
        member["auth_stamp"] = json!(stamp);
        roster.push(member);
    }
    let grants = list(&body["resource_member_ids"]);
    if grants.iter().any(|v| !ids.contains(v)) || resources::has_any(body) && grants.is_empty() {
        return Err(fail(403, "请指定资料接收成员"));
    }
    if resources::has_any(body) && mode != "parallel" && ids.iter().any(|v| !grants.contains(v)) {
        return Err(fail(403, "该方式会交接结果，请改用独立回答或向全部参与人授权"));
    }
    let read = list(&body["read_member_ids"]);
    for (field, values) in [("read_member_ids", read), ("resource_member_ids", grants)] {
        if body.get(field).is_some_and(|v| !v.is_array()) || values.iter().collect::<HashSet<_>>().len() != values.len()
        {
            return Err(fail(422, "资料与只读授权的接收人无效或重复"));
        }
    }
    if body.get("overrides").is_some_and(|v| {
        !v.as_object().is_some_and(|o| {
            o.keys().all(|k| matches!(k.as_str(), "exchange_limit" | "handoff_rounds" | "handoff_max_chars"))
        })
    }) {
        return Err(fail(422, "任务覆盖项仅支持交流、历史和字数上限"));
    }
    if body.get("references").is_some_and(|v| !v.is_array() || list(v).len() > 32) {
        return Err(fail(422, "引用列表无效"));
    }
    if read.iter().any(|id| {
        !roster.iter().any(|m| m["member_id"] == *id && m["agent"] == "chatcoder" && m["access"] != "suggest")
    }) {
        return Err(fail(403, "该成员未获项目只读授权"));
    }
    let mut req = json!({"request_id":request,"hash":members::digest(body),"generation":room["generation"],"roster_rev":room["roster_rev"],
        "prompt":prompt,"strategy":requested,"effective":mode,"reason":reason,"policy":policy,"roster":roster,"target_member_ids":ids,
        "lead":if ids.contains(&room["lead_member_id"]){room["lead_member_id"].clone()}else{ids[0].clone()},
        "leader_present":ids.contains(&room["lead_member_id"]),"cwd":room["path"],"project":room["project"],"read_member_ids":read,
        "raw_resources":resources::raw_spec(body),"resource_member_ids":grants,"resources":null,"resource_stamps":{},"references":[]});
    if !body["references"].is_null() {
        for reference in list(&body["references"]) {
            let targets = list(&reference["recipient_member_ids"]);
            if targets.is_empty()
                || targets.iter().collect::<HashSet<_>>().len() != targets.len()
                || targets.iter().any(|m| !ids.contains(m))
                || mode != "parallel" && targets.len() != ids.len()
            {
                return Err(fail(403, "引用的接收范围不匹配"));
            }
            let event = members::token(&reference["event_id"])?;
            let exists = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM collaboration_events WHERE room_id=? AND event_id=?)",
                params![rid, event],
                |r| r.get::<_, bool>(0),
            )?;
            if !exists {
                return Err(fail(404, "交流记录已不可用"));
            }
            req["references"].as_array_mut().unwrap().push(json!({"event_id":event,"recipient_member_ids":targets}));
        }
    }
    for m in &roster {
        if let Some(r) = checked_resources(c, rid, &req, m)? {
            req["resource_stamps"][text(m, "member_id")] = json!(resource_stamp(&r, m)?);
        }
        call::preflight(c, rid, &req, m)?;
    }
    if resources::has_any(body) {
        let agents =
            roster.iter().filter(|m| grants.contains(&m["member_id"])).map(|m| text(m, "agent")).collect::<Vec<_>>();
        if let Some(bundle) = resources::validate_and_bind(c, rid, text(&req, "cwd"), &agents, &req["raw_resources"])? {
            req["resources"] = bundle.public;
            req["resources"]["recipient_member_ids"] = json!(grants);
        }
    }
    Ok(req)
}
fn verify(c: &Connection, wire: &crate::wire::Transport, rid: i64, req: &V) -> Result<()> {
    let room = open(c, rid)?;
    if room["roster_rev"] != req["roster_rev"]
        || room["generation"] != req["generation"]
        || room["path"] != req["cwd"]
        || room["project"] != req["project"]
    {
        return Err(stale());
    }
    for m in list(&req["roster"]) {
        if m["auth_stamp"] != binding(c, wire, rid, m)? {
            return Err(stale());
        }
        checked_resources(c, rid, req, m)?;
    }
    Ok(())
}
fn job(m: &V, kind: &str) -> Result {
    Ok(json!({"dispatch":"team-v2","agent":m["agent"],"member_id":m["member_id"],"display_name":m["display_name"],
        "avatar":m["avatar"],"access":m["access"],"model":m["model"],"model_name":m["name"],"role_name":m["role_name"],"window":m["window"],
        "effort":m["effort"],"binding_revision":m["binding_revision"],"context_epoch":m["context_epoch"],"job_id":key()?,
        "attempt":1,"kind":kind,"state":"queued","stage":"","text":"","thinking":"","tools":[],"plan":[],"files":[],"timeline":[],"shared":false}))
}
fn member<'a>(req: &'a V, id: &V) -> Result<&'a V> {
    list(&req["roster"]).iter().find(|m| m["member_id"] == *id).ok_or_else(stale)
}
fn exists(c: &Connection, rid: i64) -> Result<bool> {
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM collaboration_runs WHERE room_id=? AND state IN ('running','waiting_user','paused_limit','paused_error','stopping'))",[rid],|r|r.get(0))?)
}
fn load(c: &Connection, rid: i64, row: i64) -> Result<Task> {
    let mut data = single(
        rows(
            c,
            r#"SELECT r.id,r.mode,r.prompt,r.started,r.plan AS "plan#json",r.resources AS "resources#json",r.jobs AS "jobs#json",r.running AS "running#bool",u.request AS "request#json",u.checkpoint AS "checkpoint#json",u.rev,u.used,u.reserved,u.limit_total,u.state
      FROM collaboration_rounds r JOIN collaboration_runs u ON u.round_id=r.id AND u.room_id=r.room_id WHERE r.room_id=? AND r.id=?"#,
            params![rid, row],
        )?,
        "找不到协作任务",
    )?;
    let mut take = |k: &str| data.as_object_mut().unwrap().remove(k).unwrap_or_default();
    let request = take("request");
    let checkpoint = take("checkpoint");
    data["room_id"] = json!(rid);
    data["project_id"] = request["project"].clone();
    data["generation"] = request["generation"].clone();
    for k in ["rev", "state", "used", "reserved", "limit_total"] {
        data["plan"][k] = data[k].clone();
    }
    data["targets"] = request["target_member_ids"].clone();
    data["rev"] = data["plan"]["snapshot_rev"].clone();
    Ok(Task { request, snap: data, checkpoint })
}
fn create(c: &Connection, rid: i64, req: V) -> Result<Task> {
    if exists(c, rid)? {
        return Err(fail(409, "请先处理当前任务"));
    }
    let mode = text(&req, "effective");
    let mut jobs = Vec::new();
    if mode == "orchestrated" {
        jobs.push(job(member(&req, &req["lead"])?, "planner")?);
    } else {
        for m in list(&req["roster"]) {
            jobs.push(job(m, "opinion")?);
        }
    }
    let stamp = roles::stamp();
    let limit = &req["policy"]["exchange_limit"];
    let plan = json!({"v2":true,"round_seq":0,"strategy":req["strategy"],"reason":req["reason"],"state":"running","used":0,"reserved":0,
        "limit_total":limit,"rev":1,"steps":[],"calls":0,"lead_member_id":req["lead"],"last_seq":0,"target_member_ids":req["target_member_ids"],
        "request_id":req["request_id"],"handoff_rounds":req["policy"]["handoff_rounds"],"handoff_max_chars":req["policy"]["handoff_max_chars"]});
    let prompt = text(&req, "prompt");
    c.execute("UPDATE collaboration_rooms SET updated=?,title=CASE WHEN title='' THEN substr(?,1,36) ELSE title END WHERE id=?",params![stamp,prompt,rid])?;
    c.execute("INSERT INTO collaboration_rounds(room_id,prompt,jobs,started,running,mode,resources,plan) VALUES(?,?,?,?,1,?,?,?)",
        params![rid,prompt,json!(jobs),stamp,mode,req["resources"],plan])?;
    let row = c.last_insert_rowid();
    let checkpoint = json!({"todo":[],"phase":"start","recent":[]});
    c.execute("INSERT INTO collaboration_runs(round_id,room_id,request_id,request_hash,state,request,checkpoint,limit_total) VALUES(?,?,?,?,'running',?,?,?)",
        params![row,rid,req["request_id"].as_str(),req["hash"].as_str(),req,checkpoint,limit.as_i64()])?;
    load(c, rid, row)
}
fn resume(c: &Connection, wire: &crate::wire::Transport, rid: i64, row: i64, body: &V) -> Result<Task> {
    let mut t = load(c, rid, row)?;
    let state = text(&t.snap["plan"], "state").to_owned();
    if body["expected_rev"] != t.snap["plan"]["rev"]
        || !matches!(state.as_str(), "paused_limit" | "waiting_user" | "paused_error")
    {
        return Err(fail(409, "任务状态已变化，请刷新"));
    }
    verify(c, wire, rid, &t.request)?;
    let mut limit = num(&t.snap["plan"], "limit_total");
    match text(body, "action") {
        "extend" if state == "paused_limit" => {
            let add = body["add_rounds"]
                .as_i64()
                .filter(|n| (1..=10000).contains(n))
                .ok_or_else(|| fail(422, "追加轮数须为 1 至 10000 的整数"))?;
            limit =
                limit.checked_add(add).filter(|n| *n <= i32::MAX as i64).ok_or_else(|| fail(422, "累计轮次过大"))?;
        }
        "summarize" if state != "waiting_user" => {
            t.checkpoint["phase"] = json!("summary");
            t.checkpoint["todo"] = json!([]);
        }
        "confirm" if state == "waiting_user" => {
            t.checkpoint["phase"] = json!("steps");
        }
        "resume" if state == "paused_error" && t.checkpoint["phase"] == "exchange" => {
            t.checkpoint["recent"] = json!([]);
        }
        "retry" | "skip" if state == "paused_error" && t.snap["mode"] == "relay" => {
            let ix = num(&t.checkpoint, "failed_slot") as usize;
            let j = &mut t.snap["jobs"][ix];
            if j["state"] != "failed" {
                return Err(stale());
            }
            if body["action"] == "retry" {
                crate::room_live::timeline::retry(j);
            } else {
                j["state"] = json!("skipped");
            }
        }
        _ => return Err(fail(422, "当前任务不能执行该操作")),
    }
    let rev = num(&t.snap["plan"], "rev");
    if c.execute("UPDATE collaboration_runs SET state='running',limit_total=?,rev=rev+1,checkpoint=? WHERE room_id=? AND round_id=? AND rev=? AND state=?",
        params![limit,t.checkpoint,rid,row,rev,state])?!=1{return Err(stale())}
    t.snap["plan"]["state"] = json!("running");
    t.snap["plan"]["rev"] = json!(rev + 1);
    t.snap["plan"]["limit_total"] = json!(limit);
    t.snap["plan"]["pause_reason"] = V::Null;
    t.snap["running"] = json!(true);
    c.execute(
        "UPDATE collaboration_rounds SET running=1,plan=?,jobs=? WHERE id=? AND room_id=?",
        params![t.snap["plan"], t.snap["jobs"], row, rid],
    )?;
    c.execute(
        "INSERT INTO collaboration_commands VALUES(?,?,?,?)",
        params![
            rid,
            members::token(&body["request_id"])?,
            members::digest(body),
            json!({"row":row,"limit_total":limit})
        ],
    )?;
    Ok(t)
}
fn launch(app: &App, rid: i64, task: Task, permit: OwnedSemaphorePermit) -> V {
    let active = Active::new(app.hub.clone(), rid, task.snap);
    app.rooms.launch(active.clone());
    active.final_event();
    let snap = active.current();
    tokio::spawn(worker::drive(app.clone(), active, task.request, task.checkpoint, permit));
    snap
}
fn duplicate(c: &Connection, rid: i64, body: &V, continuing: bool) -> Result<Option<V>> {
    let request = members::token(&body["request_id"])?;
    let sql = if continuing {
        "SELECT json_extract(result,'$.row'),request_hash FROM collaboration_commands WHERE room_id=? AND request_id=?"
    } else {
        "SELECT round_id,request_hash FROM collaboration_runs WHERE room_id=? AND request_id=?"
    };
    if let Some((row, hash)) =
        c.query_row(sql, params![rid, request], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))).optional()?
    {
        if members::digest(body) != hash {
            return Err(fail(409, "请求编号已被另一条消息使用"));
        }
        return Ok(Some(load(c, rid, row)?.snap));
    }
    Ok(None)
}
async fn dispatch(app: App, i: Input, rid: i64) -> Result {
    let route = i.route;
    if route.ends_with("/events") {
        return app.db.run(false, move |c| exchange::events(c, rid, &i)).await;
    }
    if route.ends_with("/handoff") || route.ends_with("/handoff/preview") {
        return app.db.run(false,move|c|{
            let room=open(c,rid)?;
            let mut result=Vec::new();
            let policy=handoff::policy(&rooms::options(),&i.body)?;
            for m in list(&room["members"]){
                if !i.body["member_id"].is_null()&&i.body["member_id"]!=m["member_id"]{continue}
                let (_,stats)=handoff::prepare(c,rid,m,&policy,text(&i.body,"prompt"),&call::system(m,&policy),0)?;
                result.push(stats);
            }
            Ok(json!({"members":result,"roster_rev":room["roster_rev"],"handoff_rounds":policy["handoff_rounds"],"handoff_max_chars":policy["handoff_max_chars"]}))
        }).await;
    }
    if route.ends_with("resume-preview") || route.ends_with("switch-resume") {
        return Err(fail(409, "成员账号更换时请在团队中重新绑定，旧线程保留在原账号下"));
    }
    let _guard = app.rooms.guard(rid).await;
    let current = app.rooms.get(rid);
    if route.ends_with("/stop") {
        let row =
            i.int("round_id")?.or_else(|| i.body["round_id"].as_i64()).ok_or_else(|| fail(422, "请指定停止的任务"))?;
        if let Some(a) = &current
            && a.row != row
        {
            return Err(stale());
        }
        if let Some(a) = &current {
            a.stop();
        }
        app.db.run(true,move|c|{
            if c.execute("UPDATE collaboration_runs SET state='stopping',rev=rev+1 WHERE room_id=? AND round_id=? AND state='running'",[rid,row])?==0{
                if c.execute("UPDATE collaboration_runs SET state='stopped',rev=rev+1 WHERE room_id=? AND round_id=? AND state IN ('paused_error','paused_limit','waiting_user')",[rid,row])?==1{
                    let mut t=load(c,rid,row)?;
                    crate::room_live::timeline::end_unfinished(&mut t.snap,"stopped");
                    for step in t.snap["plan"]["steps"].as_array_mut().into_iter().flatten(){
                        if step["status"]!="done"&&step["status"]!="failed"{step["status"]=json!("stopped")}
                    }
                    let plan=&mut t.snap["plan"];
                    plan["state"]=json!("stopped");plan["pending_count"]=json!(0);plan["next_question"]=V::Null;plan["pause_reason"]=V::Null;
                    c.execute("UPDATE collaboration_rounds SET running=0,plan=?,jobs=? WHERE room_id=? AND id=?",params![t.snap["plan"],t.snap["jobs"],rid,row])?;
                }
            }
            Ok(())
        }).await?;
        crate::room_runtime::clear(&app, rid, None)?;
        crate::room_live::notify(&app.hub, rid);
        return Ok(json!(true));
    }
    if route.ends_with("/answer") {
        let active = current.ok_or_else(stale)?;
        let pending = active.current()["pending"].clone();
        if i.body["member_id"] != pending["member_id"]
            || i.body["job_id"] != pending["job_id"]
            || i.body["attempt"] != pending["attempt"]
            || i.body["round_id"] != active.row
        {
            return Err(stale());
        }
        return active.answer_with_local_admission(
            i.required("id")?,
            i.body["approved"] == true,
            &i.body["answers"],
            || crate::codex_account::admit_room_work(&app.supervisor),
        );
    }
    let item = i.ids.get("item_id").cloned();
    if let Some(id) = &item {
        if i.method == "DELETE" {
            return Ok(json!({"removed":app.rooms.discard(rid,&app.hub,id)?,"queue":app.rooms.public_queue(rid)}));
        }
        if current.is_some() {
            return Err(fail(409, "请先停止本轮再发送这条消息"));
        }
    }
    let continuing = route.ends_with("/continue");
    let row = if continuing { i.id("round_id")? } else { 0 };
    let mut body = i.body;
    if continuing {
        body["round_id"] = json!(row);
    }
    let wire = app.engine.wire.clone();
    let queued = app.rooms.list(rid);
    let supplied = if let Some(id) = &item {
        Some(queued.iter().find(|q| q["id"] == id.as_str()).ok_or_else(stale)?["frozen"].clone())
    } else {
        None
    };
    if supplied.is_none() && !continuing && body["contract_version"] != 2 {
        return Err(fail(409, "member_identity_required 请按成员选择接收人"));
    }
    if supplied.is_none() {
        let check = body.clone();
        if let Some(snap) = app.db.run(false, move |c| duplicate(c, rid, &check, continuing)).await? {
            return Ok(snap);
        }
        if let Some(q) = queued.iter().find(|q| q["request_id"] == body["request_id"]) {
            if q["frozen"]["hash"] != members::digest(&body) {
                return Err(stale());
            }
            return Ok(
                json!({"queued":true,"item":crate::room_live::public_item(q),"queue":app.rooms.public_queue(rid)}),
            );
        }
    }
    if current.is_some() {
        if !route.ends_with("/queue") {
            return Err(fail(409, "当前任务仍在执行"));
        }
        let req = app.db.run(false, move |c| freeze(c, &wire, rid, &body)).await?;
        let item = json!({"id":key()?,"request_id":req["request_id"],"prompt":req["prompt"],"targets":req["target_member_ids"],"mode":req["effective"],
            "created":roles::stamp(),"flushing":false,"resources":req["resources"],"frozen":req});
        return app.rooms.push(rid, &app.hub, item);
    }
    let permit = app.rooms.slot()?;
    crate::codex_account::admit_room_work(&app.supervisor)?;
    let task = app
        .db
        .run(true, move |c| {
            if continuing {
                return resume(c, &wire, rid, row, &body);
            }
            let req = if let Some(frozen) = supplied {
                verify(c, &wire, rid, &frozen)?;
                frozen
            } else {
                freeze(c, &wire, rid, &body)?
            };
            create(c, rid, req)
        })
        .await?;
    if let Some(id) = &item {
        app.rooms.discard(rid, &app.hub, id)?;
    }
    let snap = launch(&app, rid, task, permit);
    if item.is_some() || route.ends_with("/queue") {
        return Ok(json!({"queued":false,"started":true,"round":snap,"queue":app.rooms.public_queue(rid)}));
    }
    Ok(snap)
}
pub(crate) async fn recover(app: &App) -> Result<()> {
    app.db
        .run(true, |c| {
            if !members::ready(c) {
                return Ok(());
            }
            let ids = rows(
                c,
                "SELECT room_id,round_id,state FROM collaboration_runs WHERE state IN ('running','stopping')",
                [],
            )?;
            for v in ids {
                let (rid, row) = (num(&v, "room_id"), num(&v, "round_id"));
                let mut t = load(c, rid, row)?;
                let state = if v["state"] == "stopping" { "stopped" } else { "interrupted" };
                t.snap["plan"]["state"] = json!(state);
                t.snap["plan"]["error"] = json!("上次运行中断，未确认的结果待核对，未自动重新发送。");
                crate::room_live::timeline::end_unfinished(&mut t.snap,"stopped");
                c.execute(
                    "UPDATE collaboration_rounds SET jobs=?,plan=?,running=0 WHERE room_id=? AND id=?",
                    params![t.snap["jobs"], t.snap["plan"], rid, row],
                )?;
                c.execute(
                    "UPDATE collaboration_runs SET state=?,rev=rev+1 WHERE room_id=? AND round_id=?",
                    params![state, rid, row],
                )?;
            }
            Ok(())
        })
        .await
}
pub(crate) async fn handle(app: &App, i: Input, rid: i64) -> Result {
    tokio::spawn(dispatch(app.clone(), i, rid)).await.map_err(|_| fail(500, "协作请求意外中断"))?
}
