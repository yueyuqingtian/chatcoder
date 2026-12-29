//! 协作房间元数据与已落库历史。外部模型与活动流严格区分，不用模拟运行事件冒充代理执行。
use crate::{
    App, collab,
    input::{Input, invalid},
    prefix::{id, list},
    roles,
    store::*,
};
use std::{
    collections::HashSet,
    sync::{LazyLock, RwLock},
};
const ROOM: &str = r#"SELECT r.id,r.project_id AS project,r.title,r.updated,r.archived AS "archived#bool",r.pinned AS "pinned#bool",r.default_mode,
    r.roles_config AS "roles_config#json",r.members AS "members#json",r.contexts AS "contexts#json" FROM collaboration_rooms r"#;
const HISTORY: &str = r#"SELECT id,prompt,resources AS "resources#json",jobs AS "jobs#json",started,running AS "running#bool",mode,"plan" AS "plan#json" FROM collaboration_rounds"#;
pub(crate) const HISTORY_ROUTE: &str = "/api/collaboration/rooms/{room_id}";
#[path = "room_history_legacy.rs"]
mod legacy_history;
#[path = "room_open_receipt.rs"]
pub(crate) mod open_receipt;
#[path = "room_workbench_entry.rs"]
pub(crate) mod workbench_entry;

#[path="room_members.rs"]
pub(crate) mod members;
struct LegacyHistory { active_round: Option<i64> }

static PREFERENCES:LazyLock<RwLock<V>>=LazyLock::new(||RwLock::new(json!({})));
pub(crate) fn options()->V{PREFERENCES.read().unwrap().clone()}
static OPTIONS: LazyLock<RwLock<V>> = LazyLock::new(|| RwLock::new(V::Null));
pub fn configure(data: &V) {
    let mut snapshot=json!({});
    for (k,v) in data.as_object().into_iter().flatten(){if k.starts_with("collab_"){snapshot[k]=v.clone();}}
    *PREFERENCES.write().unwrap()=snapshot;
    *OPTIONS.write().unwrap() = json!({"default_mode":data["collab_default_mode"],"rounds":data["collab_handoff_rounds"],
        "chars":data["collab_handoff_max_chars"],"tools":data["collab_handoff_include_tools"],"prompt":data["collab_system_prompt"]})
}
pub(crate) fn system_prompt() -> Option<String> {
    OPTIONS.read().unwrap()["prompt"].as_str().map(str::trim).filter(|v| !v.is_empty()).map(str::to_owned)
}
fn info(mut v: V) -> V {
    members::decorate(&mut v);
    if !v["roles_config"].is_object() {
        v["roles_config"] = json!({})
    }
    if !v["contexts"].is_object() {
        v["contexts"] = json!({})
    }
    v["contexts"].as_object_mut().unwrap().retain(|_, n| {
        if n.is_null() || n == "" {
            return false;
        }
        if !n.is_string() {
            *n = V::String(n.to_string())
        }
        true
    });
    for (key, value) in [
        ("running", json!(false)),
        ("waiting", json!(false)),
        ("active", json!([])),
        ("active_mode", V::Null),
        ("active_targets", json!([])),
        ("queued", json!(0)),
    ] {
        v[key] = value
    }
    v
}
pub(crate) fn room(c: &Connection, n: i64) -> Result {
    single(rows(c, &format!("{ROOM} WHERE r.id=?"), [n])?, "找不到会话").map(info)
}
fn mode(i: &Input) -> Result<Option<&str>> {
    let v = i.text("default_mode")?;
    if v.is_some_and(|s| !matches!(s, "relay" | "parallel" | "orchestrated")) {
        return Err(fail(422, "协作模式无效"));
    }
    Ok(v)
}
fn create(c: &Connection, i: &Input, delta: &mut crate::session_life::SessionDelta) -> Result {
    let pid = i
        .number("project")?
        .ok_or_else(|| invalid("body", "project", "missing", i.body.clone()))?;
    let title = roles::field(i, "title", 0, 120)?.unwrap_or("");
    if !c.query_row(
        "SELECT EXISTS(SELECT 1 FROM projects WHERE id=? AND NOT archived)",
        [pid],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(fail(404, "请先选择可用项目"));
    }
    if i.body["contract_version"]==2{return members::create(c,i,pid,title,delta)}
    if i.body.get("contract_version").is_some() || list(&i.body["members"]).iter().any(|m|m.get("member_id").is_some()||m.get("display_name").is_some()){
        return Err(fail(409,"请使用受支持的协作协议"))
    }
    let mut members=collab::members(c,&i.body["members"])?;
    if members.is_empty(){return Err(fail(422,"会话至少保留一位成员"))}
    let raw = roles::submitted(&i.body["roles_config"])?;
    let config = roles::normalize(c, &raw, &mut members, false)?;
    let options = OPTIONS.read().unwrap();
    let mode = mode(i)?
        .or_else(|| options["default_mode"].as_str())
        .unwrap_or("relay");
    c.execute("INSERT INTO collaboration_rooms(project_id,title,members,contexts,updated,archived,pinned,default_mode,roles_config) VALUES(?,?,?,'{}',?,0,0,?,?)",params![pid,title,json!(members),roles::stamp(),mode,config])?;
    let rid = c.last_insert_rowid();
    delta.born(crate::session_life::EntityKey::Room(rid));
    room(c, rid)
}
fn edit(c: &Connection, i: &Input, mut current: V, delta: &mut crate::session_life::SessionDelta) -> Result {
    let n = id(&current["id"]);
    let running = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM collaboration_rounds WHERE room_id=? AND running)",
        [n],
        |r| r.get::<_, bool>(0),
    )?;
    if i.method == "DELETE" {
        if running || current["contract_version"]==2 && c.query_row("SELECT EXISTS(SELECT 1 FROM collaboration_runs WHERE room_id=? AND state IN ('waiting_user','paused_limit','paused_error','running','stopping'))",[n],|r|r.get::<_,bool>(0))? {
            return Err(fail(409, "请先停止或处理当前协作任务"));
        }
        delta.delete(
            c, crate::session_life::EntityKey::Session,
            "DELETE FROM sessions WHERE side_kind='bot' AND side_parent_id=?",
            [-n],
        )?;
        c.execute("DELETE FROM collaboration_rounds WHERE room_id=?", [n])?;
        delta.delete(
            c, crate::session_life::EntityKey::Room,
            "DELETE FROM collaboration_rooms WHERE id=?", [n],
        )?;
        return Ok(V::Bool(true));
    }
    if current["contract_version"]==2||i.body["contract_version"]==2{return members::edit(c,i,&current,running)}
    let mut members = list(&current["members"]).to_vec();
    let mut contexts = current["contexts"].take();
    let patch = &i.body;
    let archive = i.boolean("archived")?;
    let replace = match patch.get("replace_role_owners") {
        None => false,
        Some(V::Bool(enabled)) => *enabled,
        _ => {
            return Err(invalid(
                "body",
                "replace_role_owners",
                "bool_type",
                patch["replace_role_owners"].clone(),
            ));
        }
    };
    let submitted = roles::submitted(&patch["roles_config"])?;
    if replace && !submitted["role_owners"].is_object() {
        return Err(fail(422, "替换角色时需明确提交 role_owners"));
    }
    if running
        && (replace
            || !patch["order"].is_null()
            || archive == Some(true)
            || ["add", "update", "remove", "reset_contexts"]
                .iter()
                .any(|k| !list(&patch[*k]).is_empty()))
    {
        return Err(fail(409, "请先等待本轮完成"));
    }
    for member in collab::members(c, &patch["add"])? {
        if members.iter().any(|m| m["agent"] == member["agent"]) {
            return Err(fail(422, "每个软件只能选择一个模型"));
        }
        members.push(member)
    }
    for mut updated in collab::members(c, &patch["update"])? {
        let old = members
            .iter_mut()
            .find(|m| m["agent"] == updated["agent"])
            .ok_or_else(|| fail(422, "要更新的成员不在当前会话中"))?;
        if updated["agent"] == "codex" && old["account_id"] != updated["account_id"] {
            return Err(fail(409, "请使用切换续接更换成员账号"));
        }
        if !updated["roles"].is_array() {
            updated["roles"] = old["roles"].take()
        }
        *old = updated;
    }
    let remove = list(&patch["remove"]);
    members.retain(|m| !remove.contains(&m["agent"]));
    if members.is_empty() {
        return Err(fail(422, "会话至少保留一位成员"));
    }
    if let Some(order) = patch["order"].as_array() {
        let index = |v: &V| order.iter().position(|a| a == &v["agent"]);
        if order.len() != members.len() || members.iter().any(|v| index(v).is_none()) {
            return Err(fail(422, "成员排序列表无效"));
        }
        members.sort_by_key(index)
    }
    for a in remove
        .iter()
        .chain(list(&patch["reset_contexts"]))
        .filter_map(V::as_str)
    {
        if a == "*" {
            contexts = json!({})
        } else {
            contexts.as_object_mut().unwrap().remove(a);
        }
    }
    let raw = if submitted.is_null() {
        &current["roles_config"]
    } else {
        &submitted
    };
    let config = roles::normalize(c, raw, &mut members, replace)?;
    c.execute("UPDATE collaboration_rooms SET title=coalesce(?,title),pinned=coalesce(?,pinned),archived=coalesce(?,archived),default_mode=coalesce(?,default_mode),updated=?,members=?,contexts=?,roles_config=? WHERE id=?",
        params![roles::field(i,"title",1,120)?,i.boolean("pinned")?,archive,mode(i)?,roles::stamp(),json!(members),contexts,config,n])?;
    room(c, n)
}
pub(crate) fn clip(v: &V, max: usize) -> String {
    let s = v.as_str().unwrap_or_default();
    let mut chars = s.chars();
    let mut out = chars.by_ref().take(max).collect::<String>();
    if chars.next().is_some() {
        out.push_str("\n…（已截断）")
    }
    out
}
pub(crate) fn handoff(c: &Connection, current: &V, n: i64) -> Result {
    let settings = OPTIONS.read().unwrap().clone();
    let limit = settings["rounds"].as_i64().unwrap_or(4).clamp(0, 10);
    let cap = settings["chars"]
        .as_i64()
        .unwrap_or(8000)
        .clamp(1000, 32000);
    let mut shared = vec![];
    let agents = list(&current["members"])
        .iter()
        .filter_map(|m| m["agent"].as_str())
        .collect::<HashSet<_>>();
    if agents.len() > 1 && limit > 0 {
        for row in rows(
            c,
            &format!("{HISTORY} WHERE room_id=? ORDER BY id DESC LIMIT ?"),
            params![n, limit],
        )?
        .into_iter()
        .rev()
        {
            let jobs = list(&row["jobs"]);
            if jobs
                .iter()
                .filter_map(|j| j["agent"].as_str())
                .collect::<HashSet<_>>()
                != agents
                || jobs.iter().any(|j| j["shared"] == false)
            {
                continue;
            }
            let replies=jobs.iter().filter(|j|j["state"]=="done").map(|j|json!({"agent":j["agent"],"text":clip(&j["text"],400),
                "files":list(&j["files"]).iter().take(8).collect::<Vec<_>>(),"tools_count":list(&j["tools"]).len()})).collect::<Vec<_>>();
            shared.push(json!({"id":row["id"],"prompt":clip(&row["prompt"],300),"mode":row["mode"],"replies":replies}));
        }
    }
    Ok(
        json!({"handoff_rounds":limit,"handoff_max_chars":cap,"include_tools":settings["tools"].as_bool().unwrap_or(true),"system_prompt":settings["prompt"].as_str().unwrap_or(""),"contexts":current["contexts"],"shared_rounds":shared}),
    )
}

fn outline(c: &Connection, room: i64) -> Result {
    use rusqlite::types::ValueRef;

    // Match the shared plain-column projection; only the optional resource field can degrade.
    fn plain(value: ValueRef<'_>) -> Result {
        match value {
            ValueRef::Null => Ok(V::Null),
            ValueRef::Integer(n) => Ok(V::from(n)),
            ValueRef::Real(n) => Ok(V::from(n)),
            ValueRef::Text(bytes) => Ok(V::String(String::from_utf8_lossy(bytes).into_owned())),
            ValueRef::Blob(_) => Err(fail(500, "响应不支持二进制字段")),
        }
    }
    let mut query = c.prepare_cached(
        "SELECT id,substr(prompt,1,500),started,resources FROM collaboration_rounds WHERE room_id=? ORDER BY id",
    )?;
    let mut rows = query.query([room])?;
    let mut items = Vec::new();
    while let Some(row) = rows.next()? {
        let resources = match row.get_ref(3)? {
            ValueRef::Text(bytes) => serde_json::from_slice(bytes).unwrap_or(V::Null),
            ValueRef::Blob(_) => V::Null,
            value => plain(value)?,
        };
        items.push(json!({
            "id": plain(row.get_ref(0)?)?,
            "prompt": plain(row.get_ref(1)?)?,
            "started": plain(row.get_ref(2)?)?,
            "resources": resources,
        }));
    }
    Ok(V::Array(items))
}

fn dispatch(c: &Connection, i: &Input, delta: &mut crate::session_life::SessionDelta,
    legacy: Option<LegacyHistory>,
) -> Result {
    if i.route == "/api/collaboration/rooms" {
        if i.method == "POST" {
            return create(c, i, delta);
        }
        let mut list=rows(c,&format!("{ROOM} JOIN projects p ON p.id=r.project_id WHERE p.archived=0 ORDER BY r.pinned DESC,r.updated DESC,r.id DESC"),[])?.into_iter().map(info).collect::<Vec<_>>();
        if members::ready(c){
            let paused=rows(c,"SELECT room_id,state FROM collaboration_runs WHERE state IN ('waiting_user','paused_error','paused_limit')",[])?;
            for room in &mut list{
                if let Some(v)=paused.iter().find(|v|v["room_id"]==room["id"]){room["waiting"]=json!(true);room["task_state"]=v["state"].clone();}
            }
        }
        return Ok(V::Array(list));
    }
    let n = i.id("room_id")?;
    if i.route.ends_with("/resume-preview") {
        return crate::resume_card::read(c, i, n);
    }
    let current = room(c, n)?;
    if i.method != "GET" && i.body["contract_version"]==2&&current["contract_version"]!=2 &&
        (i.body["upgrade"]!=true||i.body["expected_updated"]!=current["updated"]||current["archived"]==true){
        return Err(fail(409,"旧会话已变化，请重新核对成员并确认启用"))
    }
    if i.method != "GET" {
        return edit(c, i, current, delta);
    }
    if i.route.ends_with("/outline") {
        return outline(c, n);
    }
    if i.route.ends_with("/handoff") {
        return handoff(c, &current, n);
    }
    if let Some(project) = i.bounds("restore_project_id", 1, crate::sessions::MAX_UI_ID)? {
        return crate::rooms::restored_history(c, &current, n, project);
    }
    if let Some(project) = i.bounds("open_project_id", 1, crate::sessions::MAX_UI_ID)? {
        return restored_history(c, &current, n, project);
    }
    let before = i.int("before")?.filter(|n| *n != 0);
    let after = i.int("after")?.filter(|n| *n != 0);
    let cap = i.inclusive("limit", 1, 50)?.unwrap_or(20) as usize;
    let mut items = rows(
        c,
        &format!(
            "{HISTORY} WHERE room_id=?1 AND (?2 IS NULL OR id<?2) AND (?3 IS NULL OR id>=?3) ORDER BY id DESC LIMIT ?4"
        ),
        params![n, before, after, cap as i64 + 1],
    )?;
    let more = items.len() > cap;
    items.truncate(cap);
    items.reverse();
    if current["contract_version"]==2{
        for r in &mut items{
            if r["plan"]["v2"]==true{
                r["rev"]=r["plan"]["snapshot_rev"].clone();
                r["room_id"]=json!(n);r["project_id"]=current["project"].clone();r["generation"]=current["generation"].clone();
            }
        }
    }
    if i.route == HISTORY_ROUTE && let Some(legacy) = legacy
        && let Some(project) = current["project"].as_i64()
    {
        legacy_history::add(c, n, project, &mut items, legacy.active_round);
    }
    Ok(json!({"more":more,"rounds":items,"queue":[]}))
}
// 冷启动只恢复位置与已完成文字。不返回角色设置、账户、授权、工具或运行中回执。
fn restored_history(c: &Connection, room: &V, n: i64, project: i64) -> Result {
    if room["project"].as_i64() != Some(project) || room["archived"] != false
        || !c.query_row("SELECT EXISTS(SELECT 1 FROM projects WHERE id=? AND archived=0)", [project], |row| row.get::<_, bool>(0))?
    {
        return Err(fail(404, "找不到当前项目的可用协作"));
    }
    let saved = rows(c, r#"SELECT id,prompt,jobs AS "jobs#json" FROM
        (SELECT id,prompt,jobs FROM collaboration_rounds WHERE room_id=?1 AND running=0 ORDER BY id DESC LIMIT 20)
        ORDER BY id"#, [n])?;
    let history: Vec<V> = saved.iter().map(|row| {
        let replies: Vec<V> = row["jobs"].as_array().into_iter().flatten().filter_map(|job| {
            let text = job["text"].as_str()?;
            if text.is_empty() || !matches!(job["state"].as_str(), Some("done" | "failed" | "stopped")) { return None }
            let mut reply=json!({"agent":job["agent"].as_str().unwrap_or(""),"text":text});
            if job["dispatch"]=="team-v2"{reply["display_name"]=job["display_name"].clone();}
            Some(reply)
        }).collect();
        json!({"id":row["id"],"prompt":row["prompt"],"replies":replies})
    }).collect();
    Ok(json!({"room_id":n,"project_id":project,"archived":false,"history":history}))
}

pub async fn handle(app: &App, i: Input, legacy_history_get: bool) -> Result {
    if i.route=="/api/collaboration/capabilities" {
        let ready=app.db.run(false,|c|Ok(c.prepare("SELECT 1 FROM collaboration_runs").is_ok())).await?;
        return Ok(json!({"contract_version":if ready{2}else{1},"bounds":crate::global::collaboration::bounds(),
            "strategies":["auto","discuss","parallel","orchestrated","relay"],"event_version":2,
            "cli_picker":std::env::var_os("CHATCODER_CLI_PICKER_HASH").is_some(),
            "channels":{"chatcoder":{"isolated_contexts":true,"project_read":std::env::var("CHATCODER_AGENT_TOOLS").as_deref()==Ok("1"),"workspace_write":false},
            "codex":{"isolated_contexts":true,"serial":true,"workspace_write":false},
            "antigravity":{"isolated_contexts":true,"serial":true,"workspace_write":false}}}));
    }
    if i.route.starts_with("/api/collaboration/teams"){
        return app.db.run(i.method!="GET",move|c|members::teams(c,&i)).await;
    }
    if i.route == collab::DISCOVERY_ROUTE {
        // Validate both arguments before the existing desktop runner can be entered.
        let (agent, refresh) = collab::discovery_input(&i)?;
        if i.flag("installed_only")? && agent != collab::DiscoveryAgent::ChatCoder {
            if !app.isolated { return Err(fail(409,"当前服务不提供桌面安装清单")); }
            let (name, key, detected_path) = match agent {
                collab::DiscoveryAgent::Codex => (
                    "codex",
                    "CHATCODER_DETECTED_CODEX",
                    crate::codex_account::locate_executable().ok(),
                ),
                collab::DiscoveryAgent::Antigravity => (
                    "antigravity",
                    "CHATCODER_DETECTED_ANTIGRAVITY",
                    crate::agy_cli::locate_executable().ok(),
                ),
                _ => unreachable!(),
            };
            let installed = detected_path.is_some()
                || std::env::var_os(key).as_deref() == Some(std::ffi::OsStr::new("1"));
            let path_str = detected_path
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default();
            return Ok(json!({"agent":name,"installed":installed,"installed_only":true,"models":[],"path":path_str,
                "error":if installed {""}
                else if name=="codex"&&std::env::var_os("CHATCODER_CODEX_INVENTORY_INCOMPLETE").is_some(){
                    "未能核对 Windows Store 登记；其他已知位置未发现"
                }else{"未在已知安装位置发现"}}));
        }
        return match agent {
            collab::DiscoveryAgent::ChatCoder => app.db.run(false, collab::models).await,
            collab::DiscoveryAgent::Codex if app.isolated => {
                crate::codex_account::member::models(app, refresh).await
            }
            collab::DiscoveryAgent::Antigravity if app.isolated => {
                crate::agy_cli::models(refresh).await
            }
            _ => Err(fail(409, "外部成员探测此版本未启用")),
        };
    }
    if let Some(raw)=i.ids.get("room_id") && let Ok(rid)=raw.parse::<i64>()
        && (crate::room_runtime::handles(i.route)||i.route.ends_with("/switch-resume")||i.route.ends_with("/resume-preview")
            ||i.route.ends_with("/continue")||i.route.ends_with("/events")||i.route.ends_with("/handoff/preview")||i.route.ends_with("/handoff")){
        let v2=app.db.run(false,move|c|Ok(room(c,rid)?["contract_version"]==2)).await?;
        if v2{
            if workbench_entry::requested(&i){return Err(fail(409,"请正式打开当前成员会话后操作"))}
            return crate::room_multi::v2::handle(app,i,rid).await
        }
        if i.body.get("contract_version").is_some()||i.body.get("target_member_ids").is_some()||i.route.ends_with("/continue")||i.route.ends_with("/events")||i.route.ends_with("/handoff/preview"){
            return Err(fail(409,"请先在团队面板为本会话创建独立成员"))
        }
    }
    if workbench_entry::requested(&i) { return workbench_entry::route(app,i).await; }
    if i.route.ends_with("/switch-resume")
        || (i.route.ends_with("/send") || i.route.ends_with("/queue"))
            && i.body["targets"] == json!(["codex"])
            && i.body["mode"] != "orchestrated"
            && !crate::room_resources::has_any(&i.body)
    {
        return crate::codex_room::handle(app, i).await;
    }
    if crate::room_runtime::handles(i.route) {
        return crate::room_runtime::handle(app, i).await;
    }
    let room = i.route.starts_with("/api/collaboration/rooms");
    let write = i.method != "GET";
    let bootstrap = i.route == "/api/collaboration/roles" && !write && app.db.writable();
    let delete = i.method == "DELETE";
    let patch = i.method == "PATCH";
    let n = if room && delete {
        Some(i.id("room_id")?)
    } else {
        None
    };
    let details = i.route == HISTORY_ROUTE;
    let listing = i.route == "/api/collaboration/rooms";
    let location_only = details && !write &&
        (i.query.contains_key("restore_project_id") || i.query.contains_key("open_project_id"));
    let rid = if details {
        Some(i.id("room_id")?)
    } else {
        None
    };
    let receipt = if details && !write { open_receipt::request(&i)? } else { None };
    let _gate = if let Some(n) = rid {
        Some(app.rooms.guard(n).await)
    } else {
        None
    };
    if let Some(n) = rid
        && patch
        && !app.rooms.list(n).is_empty()
        && [
            "members","reset_all",
            "add",
            "remove",
            "update",
            "order",
            "reset_contexts",
            "roles_config",
        ]
        .iter()
        .any(|k| !i.body[*k].is_null())
    {
        return Err(fail(409, "请先清理排队消息"));
    }
    let proof = if let (Some(request), Some(room)) = (receipt, rid) {
        open_receipt::capture(app, room, request)?
    } else { None };
    let legacy = (details && !write && legacy_history_get).then(|| LegacyHistory {
        // The existing room gate is held here and across the base read. No
        // history repair consults or replaces the actual live round.
        active_round: rid.and_then(|id| app.rooms.get(id).map(|active| active.row)),
    });
    let catalog = app.codex_models.clone();
    let wire=app.engine.wire.clone();
    let check = proof.clone();
    let (mut result, discard) = app
        .db
        .run_sessions(write || bootstrap, move |c, _, delta| {
            if bootstrap {
                roles::ensure(c)?
            }
            if room {
                if write {
                    for field in ["members", "add", "update"] {
                        for member in list(&i.body[field]) {
                            if member["agent"] == "codex" {
                                catalog.check(c, member)?;
                            } else if member["agent"] == "antigravity" {
                                crate::agy_cli::check_cached_model(member)?;
                            }
                        }
                    }
                }
                let old=if write&&let Some(n)=rid{self::room(c,n)?}else{V::Null};
                if let Some(proof)=&check{proof.verify_db(c)?;}
                let mut result=dispatch(c,&i,delta,legacy)?;
                if write&&result["contract_version"]==2&&i.body["members"].is_array()
                    && (rid.is_some()||list(&result["members"]).iter().any(|m|!m["auth_stamp"].is_string())){
                    let n=id(&result["id"]);
                    let mut stamp_changed=false;
                    let mut contexts=result["contexts"].clone();
                    for m in result["members"].as_array_mut().unwrap(){
                        let latest=crate::room_multi::v2::binding(c,&wire,n,m)?;
                        let prev=list(&old["members"]).iter().find(|o|o["member_id"]==m["member_id"]);
                        if prev.is_some_and(|o|o["auth_stamp"]!=latest&&o["binding_revision"]==m["binding_revision"]){
                            m["binding_revision"]=json!(crate::room_live::key()?);
                            m["context_epoch"]=json!(crate::room_live::key()?);
                            contexts.as_object_mut().unwrap().remove(m["member_id"].as_str().unwrap());
                        }
                        stamp_changed|=m["auth_stamp"]!=latest;
                        m["auth_stamp"]=json!(latest);
                    }
                    if stamp_changed{
                        c.execute("UPDATE collaboration_rooms SET members=?,contexts=? WHERE id=?",params![result["members"],contexts,n])?;
                        result["contexts"]=contexts;
                    }
                }
                let mut discard=Vec::new();
                if write&&let Some(previous)=old["contexts"].as_object(){
                    for (name,ctx) in previous{
                        if result["contexts"][name]!=*ctx&&let Some(id)=ctx.as_str().filter(|s|s.starts_with("codex:")){discard.push(id.to_owned());}
                    }
                }
                Ok((result,discard))
            } else {
                Ok((collab::handle(c, &i)?, vec![]))
            }
        })
        .await?;
    if let Some(proof) = proof {
        proof.verify_current(app)?;
        proof.attach(&mut result);
    }
    if app.isolated
        && let (Some(n), Some(dir)) = (rid, app.db.path.parent())
    {
        for ctx in discard{crate::codex_account::member::discard(dir,n,&ctx);}
    }
    if !write && !location_only && (details || listing) {
        app.rooms.show(rid, &mut result)
    }
    // plan-co2d-1 原生线程句柄和账号校验摘要仅供后端使用，通知与 HTTP 保持相同投影。
    let scrub = |value: &mut V| {
        if value["contract_version"]!=2{return}
        value["contexts"]=json!({});
        for member in value["members"].as_array_mut().into_iter().flatten(){
            if let Some(obj)=member.as_object_mut(){obj.remove("auth_stamp");}
        }
    };
    if listing && !write {
        for item in result.as_array_mut().into_iter().flatten(){scrub(item);}
    } else if room {scrub(&mut result);}
    if room && write {
        let n = n.unwrap_or_else(|| id(&result["id"]));
        if delete || result["archived"] == true {
            app.rooms.change(n, &app.hub, |q| {
                let any = !q.is_empty();
                q.clear();
                Ok(any)
            })?;
        }
        if patch {
            app.hub.notify(&format!("r{n}"), "room.updated", &result)
        }
        if delete {
            app.hub.notify_room_removed(n);
        } else {
            app.hub.notify("rooms", "rooms.changed", &json!({"room_id":n}));
        }
    }
    Ok(result)
}

#[path = "room_history_page.rs"]
pub(crate) mod history_page;

#[cfg(test)]
mod outline_tests {
    use super::*;

    fn read(c: &Connection, route: &'static str, room: i64) -> Result {
        let input = Input {
            route,
            method: "GET".into(),
            ids: [("room_id".into(), room.to_string())].into(),
            query: Default::default(),
            body: V::Null,
        };
        dispatch(c, &input, &mut crate::session_life::SessionDelta::new(false), None)
    }

    #[test]
    fn outline_keeps_rows_when_only_optional_resources_are_damaged() {
        const OUTLINE: &str = "/api/collaboration/rooms/{room_id}/outline";
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        c.execute_batch(BASE).unwrap();
        c.execute_batch(r#"
            INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
                VALUES(1,'fixture','fixture',0,0,0,0);
            INSERT INTO collaboration_rooms(id,project_id,title,members,contexts,updated,archived,pinned,default_mode)
                VALUES(1,1,'primary','[]','{}',0,0,0,'relay'), (2,1,'neighbor','[]','{}',0,0,0,'relay'),
                      (3,1,'empty','[]','{}',0,0,0,'relay'), (4,1,'bad prompt','[]','{}',0,0,0,'relay');
            INSERT INTO collaboration_rounds(id,room_id,prompt,jobs,started,running,mode,resources)
                VALUES(10,1,'okay','[]',11,0,'relay','{"attachments":[]}'),
                      (20,1,'bad metadata','[]',22,0,'relay','not json'),
                      (30,1,'blob metadata','[]',33,0,'relay',X'7B7D'),
                      (40,1,'no metadata','[]',44,0,'relay',NULL),
                      (50,1,'array metadata','[]',55,0,'relay','[true]'),
                      (60,1,'scalar metadata','[]',66,0,'relay',42),
                      (70,1,'boolean metadata','[]',77,0,'relay','false'),
                      (25,2,'not this room','[]',22,0,'relay','{}'),
                      (80,4,X'FF','[]',88,0,'relay',NULL);
        "#).unwrap();
        c.execute(
            "UPDATE collaboration_rounds SET prompt=? WHERE id=10",
            ["测".repeat(501)],
        ).unwrap();
        c.execute_batch("PRAGMA query_only=ON").unwrap();

        assert_eq!(read(&c, OUTLINE, 1).unwrap(), json!([
            {"id":10,"prompt":"测".repeat(500),"started":11,"resources":{"attachments":[]}},
            {"id":20,"prompt":"bad metadata","started":22,"resources":null},
            {"id":30,"prompt":"blob metadata","started":33,"resources":null},
            {"id":40,"prompt":"no metadata","started":44,"resources":null},
            {"id":50,"prompt":"array metadata","started":55,"resources":[true]},
            {"id":60,"prompt":"scalar metadata","started":66,"resources":42},
            {"id":70,"prompt":"boolean metadata","started":77,"resources":false}
        ]));
        assert_eq!(read(&c, OUTLINE, 2).unwrap().as_array().unwrap().len(), 1);
        assert_eq!(read(&c, OUTLINE, 3).unwrap(), json!([]));
        assert_eq!(read(&c, OUTLINE, 4).unwrap_err().0.as_u16(), 500);
        assert_eq!(read(&c, OUTLINE, 9).unwrap_err().0.as_u16(), 404);
        assert_eq!(read(&c, "/api/collaboration/rooms/{room_id}", 1).unwrap_err().0.as_u16(), 500);
        assert_eq!(c.query_row("SELECT resources FROM collaboration_rounds WHERE id=20", [],
            |r| r.get::<_, String>(0)).unwrap(), "not json");
    }
}
