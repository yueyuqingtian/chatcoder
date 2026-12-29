//! 与 Python 共用 SQLite 表定义。只暴露注册信息，严禁将凭证值带回模型响应或查询日志。
use crate::{input::Input, store::*};

const PROFILE: &str = r#"SELECT id,name,scope,project_id,data AS "data#json",is_active AS "is_active#bool" FROM config_profiles"#;
fn profile(c: &Connection, id: i64) -> Result {
    single(
        rows(c, &format!("{PROFILE} WHERE id=?"), [id])?,
        "profile 不存在",
    )
}
fn activate(c: &Connection, id: i64, active: bool) -> Result<()> {
    if active {
        c.execute("UPDATE config_profiles SET is_active=0 WHERE scope=(SELECT scope FROM config_profiles WHERE id=?1) AND project_id IS (SELECT project_id FROM config_profiles WHERE id=?1) AND is_active<>0 AND id<>?1",[id])?;
    }
    if c.execute(
        "UPDATE config_profiles SET is_active=? WHERE id=?",
        params![active, id],
    )? == 0
    {
        return Err(fail(404, "profile 不存在"));
    }
    Ok(())
}
#[path = "session_profiles.rs"]
mod session_profiles;
pub(crate) use session_profiles::switch;
#[path = "session_profile_cap.rs"]
mod session_profile_cap;
pub(super) use session_profile_cap::scoped_caller;
pub fn profiles(c: &Connection, i: &Input) -> Result {
    match i.method.as_str() {
        "GET" if i.query.contains_key("session_id") => session_profiles::list(c,i),
        "GET" => Ok(V::Array(rows(
            c,
            &format!(
                "{PROFILE} WHERE ?1 IS NULL OR (scope='project' AND project_id=?1) ORDER BY id"
            ),
            [i.int("project_id")?],
        )?)),
        "POST" => {
            let name = i.required("name")?;
            let data = i.body.get("data").cloned().unwrap_or_else(|| json!({}));
            if !data.is_object() {
                return Err(fail(422, "配置应为对象"));
            }
            c.execute("INSERT INTO config_profiles(name,scope,project_id,data,is_active) VALUES (?,?,?,?,0)",params![name,i.text("scope")?.unwrap_or("global"),i.number("project_id")?,data])?;
            profile(c, c.last_insert_rowid())
        }
        "PATCH" => {
            let id = i.id("profile_id")?;
            let mut selected = profile(c, id)?;
            if !i.body["data"].is_null() {
                let patch = i.body["data"]
                    .as_object()
                    .ok_or_else(|| fail(422, "配置应为对象"))?;
                let data = selected["data"]
                    .as_object_mut()
                    .ok_or_else(|| fail(500, "历史配置格式异常"))?;
                data.extend(patch.clone());
                c.execute(
                    "UPDATE config_profiles SET data=? WHERE id=?",
                    params![selected["data"], id],
                )?;
            }
            if let Some(active) = i.boolean("is_active")? {
                activate(c, id, active)?
            }
            profile(c, id)
        }
        "DELETE" => deleted(
            c,
            "DELETE FROM config_profiles WHERE id=?",
            i.id("profile_id")?,
            "profile 不存在",
        ),
        _ => Err(fail(405, "Method Not Allowed")),
    }
}
fn deleted(c: &Connection, sql: &str, id: i64, msg: &str) -> Result {
    if c.execute(sql, [id])? == 0 {
        Err(fail(404, msg))
    } else {
        Ok(json!({"ok":true}))
    }
}

const HOOK: &str = r#"SELECT id,event,command,matcher,enabled AS "enabled#bool",hook_type,prompt FROM hook_configs"#;
fn hook(c: &Connection, id: i64) -> Result {
    single(rows(c, &format!("{HOOK} WHERE id=?"), [id])?, "钩子不存在")
}
pub fn hooks(c: &Connection, i: &Input) -> Result {
    match i.method.as_str() {
        "GET" => Ok(V::Array(rows(c, &format!("{HOOK} ORDER BY id"), [])?)),
        "POST" => {
            let ev = i.required("event")?;
            if !matches!(
                ev,
                "pre_tool_use"
                    | "post_tool_use"
                    | "user_prompt_submit"
                    | "permission_request"
                    | "session_start"
                    | "session_end"
                    | "turn_end"
                    | "compact"
            ) {
                return Err(fail(400, format!("未知钩子事件: {ev}")));
            }
            let kind = i.text("hook_type")?.unwrap_or("command");
            let cmd = i.text("command")?.unwrap_or("");
            let prompt = i.text("prompt")?;
            match kind {
                "command" if cmd.trim().is_empty() => {
                    return Err(fail(400, "命令型钩子必须提供 command"));
                }
                "prompt" if prompt.is_none_or(|p| p.trim().is_empty()) => {
                    return Err(fail(400, "提示词型钩子必须提供 prompt"));
                }
                "command" | "prompt" => {}
                _ => return Err(fail(400, "hook_type 必须为 command 或 prompt")),
            }
            c.execute("INSERT INTO hook_configs(event,command,matcher,enabled,hook_type,prompt) VALUES (?,?,?,?,?,?)",params![ev,cmd,i.text("matcher")?,i.boolean("enabled")?.unwrap_or(true),kind,prompt])?;
            hook(c, c.last_insert_rowid())
        }
        "PATCH" => {
            let id = i.id("hook_id")?;
            crate::schema_copy::migration_intent::review(c,"hook",id,&i.body)?;
            c.execute("UPDATE hook_configs SET event=COALESCE(?,event),command=COALESCE(?,command),matcher=COALESCE(?,matcher),enabled=COALESCE(?,enabled),hook_type=COALESCE(?,hook_type),prompt=COALESCE(?,prompt) WHERE id=?",
     params![i.text("event")?,i.text("command")?,i.text("matcher")?,i.boolean("enabled")?,i.text("hook_type")?,i.text("prompt")?,id])?;
            let saved=hook(c,id)?;
            if i.body["enabled"]==true && saved["enabled"]==true{
                crate::schema_copy::migration_intent::resolved(c,"hook",id)?;
            }
            Ok(saved)
        }
        "DELETE" => deleted(
            c,
            "DELETE FROM hook_configs WHERE id=?",
            i.id("hook_id")?,
            "钩子不存在",
        ),
        _ => Err(fail(405, "Method Not Allowed")),
    }
}

const MODELS: &str = r#"SELECT m.id,m.name,m.provider,m.provider_id,p.name AS provider_name,m.base_url,
 m.intelligence_level,m.context_window,m.source_type,m.is_active AS "is_active#bool",
 m.is_multimodal AS "is_multimodal#bool",m.api_format,coalesce(length(m.api_key)>0,0) AS "has_api_key#bool",
 CASE WHEN json_type(m.reasoning_efforts)='array' THEN m.reasoning_efforts ELSE '[]' END AS "reasoning_efforts#json",
 coalesce(p.is_active,1) AS "provider_active#bool",coalesce(p.sort_order,0) AS provider_sort_order,
 json_extract(m.trae_meta,'$.context_window_max') AS trae_max_context,
 CAST(json_extract(m.trae_meta,'$.consumption_rate') AS REAL) AS trae_consumption_rate,
 coalesce(json_extract(m.trae_meta,'$.is_available'),0) AS "trae_available#bool",
 coalesce(json_extract(m.trae_meta,'$.thinking'),0) AS "trae_thinking#bool"
 FROM models m LEFT JOIN providers p ON p.id=m.provider_id AND ?1 IS NULL
 WHERE ?1 IS NULL OR m.id=?1 ORDER BY m.id DESC"#;
// 已授权的专属桌面可选投影。与 generation::create 同口径，
// 不将宿主配置、提供商的继承地址或任何密钥投影给客户端。
pub(super) fn desktop_models(c: &Connection, wire: &crate::wire::Transport) -> Result {
    static SQL: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        let (fields, tables) = MODELS.split_once(" FROM models m").unwrap();
        format!("{fields},m.trae_meta AS external_meta,p.api_format AS external_kind, CASE WHEN m.is_active AND (m.provider_id IS NULL OR p.is_active)
                THEN coalesce(nullif(m.base_url,''),p.base_url,'') END AS effective_base
                FROM models m{tables}")
    });
    let mut list = rows(c, &SQL, [None::<i64>])?;
    let inventory=crate::provider_transport::inventory(c)?;
    let mut accounts=crate::external_dispatch::Catalog::new();
    for row in &mut list {
        let base = row.as_object_mut().and_then(|item| item.remove("effective_base"))
            .ok_or_else(|| fail(500, "模型状态投影缺失"))?;
        let revision=row["provider_id"].as_i64().and_then(|id|inventory.get(&id)).and_then(|binding|{
            if row["has_api_key"]==true{return None;}
            binding.revision(row["id"].as_i64()?,row["name"].as_str()?,row["api_format"].as_str()?,base.as_str()?)
        });
        let is_ta3=row["api_format"]=="ta3";
        let external=matches!(row["api_format"].as_str(),Some("workbuddy"|"antigravity"|"kiro"|"trae"));
        let meta=row.as_object_mut().and_then(|r|r.remove("external_meta")).unwrap_or(V::Null);
        let kind=row.as_object_mut().and_then(|r|r.remove("external_kind")).unwrap_or(V::Null);
        let revision=if external {
            if kind==row["api_format"] {crate::external_dispatch::catalog_revision(c,&mut accounts,row,&meta)} else {None}
        }else if is_ta3 {
            row["id"].as_i64().and_then(|id|crate::ta3::send_revision(c,id))
        }else{revision};
        let approved=revision.is_some();
        row["provider_authorized"]=V::Bool(approved);
        if is_ta3 && approved {
            row["desktop_send_contract"] = json!("ta3_manual_text_v1");
            row["desktop_agent_tools"] = V::Bool(std::env::var("CHATCODER_AGENT_TOOLS").as_deref()==Ok("1"));
        }
        if let Some(stamp)=revision{row["provider_revision"]=V::String(stamp);}
        let reason = match base.as_str() {
            _ if approved=>None,
            _ if is_ta3=>Some("ta3_dispatch_unavailable"),
            _ if external=>Some("account_unavailable"),
            _ if !wire.active() => Some("no_host"),
            None => Some("inactive"),
            Some(url) if wire.select(row["api_format"].as_str().unwrap_or_default(), url).is_none() => {
                Some("unmatched")
            }
            Some(_) => None,
        };
        if reason.is_none() && !is_ta3 && !external && std::env::var("CHATCODER_AGENT_TOOLS").as_deref()==Ok("1") {
            row["desktop_project_read"] = V::Bool(true);
        }
        row["desktop_compatible"] = V::Bool(reason.is_none());
        row["desktop_reason"] = V::from(reason);
    }
    Ok(V::Array(list))
}
pub fn by_provider(c: &Connection, id: i64, order: i64) -> Result {
    // 分组清单沿用 ModelOut 默认 provider_name/active，但保留排序值。
    static SQL: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        let (fields, _) = MODELS.split_once(" FROM models m").unwrap();
        let columns = fields
            .replace("p.name AS provider_name", "NULL AS provider_name")
            .replace("coalesce(p.is_active,1)", "1")
            .replace("coalesce(p.sort_order,0)", "0");
        format!("{columns} FROM models m WHERE m.provider_id=? ORDER BY m.name")
    });
    let mut list = rows(c, &SQL, [id])?;
    for row in &mut list {
        row["provider_sort_order"] = json!(order)
    }
    Ok(V::Array(list))
}
fn model(c: &Connection, id: i64) -> Result {
    single(rows(c, MODELS, [id])?, "model not found")
}
pub fn models(c: &Connection, i: &Input) -> Result {
    let efforts = match i.body.get("reasoning_efforts") {
        None | Some(V::Null) => None,
        Some(V::Array(items)) if items.iter().all(V::is_string) => {
            Some(&i.body["reasoning_efforts"])
        }
        _ => return Err(fail(422, "reasoning_efforts 应为字符串列表")),
    };
    match i.method.as_str() {
        "GET" => Ok(V::Array(rows(c, MODELS, [None::<i64>])?)),
        "POST" => {
            let active = i.boolean("is_active")?.unwrap_or(true);
            if i.body.get("name").is_none() {
                return Err(crate::input::invalid("body", "name", "missing", json!({})));
            }
            let media = i.boolean("is_multimodal")?.unwrap_or(false);
            let format = i.text("api_format")?.unwrap_or("openai");
            let meta = (format == "ta3" && media).then(|| json!({"multimodal_override":true}));
            c.execute("INSERT INTO models(tenant_id,name,provider,provider_id,base_url,intelligence_level,context_window,source_type,is_active,is_multimodal,api_format,api_key,reasoning_efforts,ta3_meta) VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?,?)",
     params![i.required("name")?,i.text("provider")?,i.number("provider_id")?,i.text("base_url")?,i.number("intelligence_level")?.unwrap_or(2),i.number("context_window")?,i.text("source_type")?.unwrap_or("byok"),active,media,format,i.text("api_key")?,efforts,meta])?;
            let id = c.last_insert_rowid();
            if active {
                c.execute("UPDATE agents SET model_id=? WHERE id=(SELECT id FROM agents WHERE kind='main' ORDER BY id LIMIT 1) AND model_id IS NULL",[id])?;
            }
            model(c, id)
        }
        "PATCH" => {
            let id = i.id("model_id")?;
            let clear_provider = i.body.get("provider_id").is_some_and(V::is_null);
            let clear_base = i.body.get("base_url").is_some_and(V::is_null);
            let clear_efforts = i.body.get("reasoning_efforts").is_some_and(V::is_null);
            let has_media = i.body.get("is_multimodal").is_some_and(|v| !v.is_null());
            c.execute("UPDATE models SET name=coalesce(?1,name),provider=coalesce(?2,provider),
   provider_id=CASE WHEN ?13 THEN NULL ELSE coalesce(?3,provider_id) END,
   base_url=CASE WHEN ?14 THEN NULL ELSE coalesce(?4,base_url) END,
   intelligence_level=coalesce(?5,intelligence_level),context_window=coalesce(?6,context_window),is_active=coalesce(?7,is_active),
   is_multimodal=coalesce(?8,is_multimodal),api_format=coalesce(?9,api_format),
   api_key=CASE WHEN ?10='' THEN NULL ELSE coalesce(?10,api_key) END,
   reasoning_efforts=CASE WHEN ?15 THEN NULL ELSE coalesce(?11,reasoning_efforts) END,
   ta3_meta=CASE WHEN ?16 AND coalesce(?9,api_format)='ta3' THEN json_set(CASE WHEN json_type(ta3_meta)='object' THEN ta3_meta ELSE '{}' END,'$.multimodal_override',json('true')) ELSE ta3_meta END WHERE id=?12",
   params![i.text("name")?,i.text("provider")?,i.number("provider_id")?,i.text("base_url")?,i.number("intelligence_level")?,i.number("context_window")?,i.boolean("is_active")?,i.boolean("is_multimodal")?,i.text("api_format")?,i.text("api_key")?,efforts,id,clear_provider,clear_base,clear_efforts,has_media])?;
            model(c, id)
        }
        "DELETE" => {
            let id = i.id("model_id")?;
            model(c, id)?;
            for table in ["sessions", "agents", "subagent_profiles"] {
                c.execute(
                    &format!("UPDATE {table} SET model_id=NULL WHERE model_id=?"),
                    [id],
                )?;
            }
            deleted(c, "DELETE FROM models WHERE id=?", id, "model not found")
        }
        _ => Err(fail(405, "Method Not Allowed")),
    }
}
