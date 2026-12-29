//! 本地供应商登记与模型批处理；不发网络请求、不读取可用的密钥内容、不接管登录服务。
use crate::{
    input::{Input, invalid},
    registry,
    store::*,
};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};
use zeroize::Zeroizing;
fn normalized(s: &str) -> String {
    s.chars()
        .filter(|c| !matches!(c, '-' | '_' | '.') && !c.is_whitespace())
        .collect::<String>()
        .to_lowercase()
}
static CATALOG: LazyLock<Vec<(String, V)>> = LazyLock::new(|| {
    let data: V =
        serde_json::from_str(include_str!("../assets/model-catalog.json")).expect("目录格式异常");
    let mut entries = data
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (normalized(k), v.clone()))
        .collect::<Vec<_>>();
    entries.sort_by_key(|(k, _)| std::cmp::Reverse(k.len()));
    entries
});
pub(crate) fn meta(name: &str) -> Option<&'static V> {
    let name = normalized(name);
    CATALOG
        .iter()
        .find(|(k, _)| name == *k || k.len() >= 6 && name.starts_with(k))
        .map(|(_, v)| v)
}
const PUBLIC: &str = r#"WITH inventory AS (SELECT provider_id,count(*) AS n FROM models GROUP BY provider_id),
 flags AS (SELECT c.provider_id,count(*) n,sum(CASE WHEN c.is_active=1 AND c.status NOT IN ('disabled','invalid','exhausted') THEN 1 ELSE 0 END) active
   FROM provider_credentials c JOIN providers cp ON cp.id=c.provider_id
   WHERE cp.auth_status IS NOT NULL OR (c.token_ref IS NULL AND substr(c.api_key,1,6)='ccdp1:')
   GROUP BY c.provider_id),
 any_cred AS (SELECT provider_id,1 AS present FROM provider_credentials GROUP BY provider_id)
 SELECT p.id,p.name,CASE WHEN instr(p.base_url,'@')>0 THEN NULL ELSE p.base_url END AS base_url,p.api_format,p.is_active AS "is_active#bool",p.created_at,p.proxy_mode,CASE WHEN instr(p.proxy_url,'@')>0 THEN NULL ELSE p.proxy_url END AS proxy_url,p.sort_order,p.credential_strategy,
 p.auth_status AS auth_status,
 p.account_label,
 coalesce(inventory.n,0) AS model_count,coalesce(flags.n,0) AS credential_count,coalesce(flags.active,0) AS active_credential_count,
 (coalesce(length(p.api_key),0)>0 OR any_cred.present IS NOT NULL) AS "has_api_key#bool",
 coalesce(nullif(p.ta3_alt_base_urls,'null'),'[]') AS "ta3_alt_base_urls#json",
 CASE WHEN p.api_format='ta3' THEN p.base_url END AS ta3_resolved_base_url,
 a.tier AS antigravity_tier,a.project AS antigravity_project,a.auth_kind AS antigravity_auth_kind
 FROM providers p LEFT JOIN inventory ON inventory.provider_id=p.id LEFT JOIN flags ON flags.provider_id=p.id LEFT JOIN any_cred ON any_cred.provider_id=p.id
 LEFT JOIN antigravity_auth a ON p.api_format='antigravity' AND a.id=(SELECT min(id) FROM antigravity_auth WHERE provider_id=p.id)
 WHERE ?1 IS NULL OR p.id=?1 ORDER BY p.sort_order,p.id"#;

fn public_rows(c:&Connection,id:Option<i64>)->Result<Vec<V>>{
    let mut list=rows(c,PUBLIC,[id])?;
    for p in &mut list {
        if p["api_format"]=="workbuddy" && let Some(pid)=p["id"].as_i64() {
            if let Ok(saved)=crate::workbuddy::vault::read(c,pid){
                p["credential_count"]=json!(saved.entries.len());
                p["active_credential_count"]=json!(saved.entries.iter().filter(|r|r.state=="ok"&&saved.open(r).is_ok()).count());
                p["auth_status"]=if saved.entries.is_empty(){V::Null}else{json!("logged_in")};
            }
        }
    }
    Ok(list)
}
fn provider(c: &Connection, id: i64) -> Result {
    single(public_rows(c,Some(id))?, "provider not found")
}
fn model_info(c: &Connection, id: i64) -> Result<(i64, bool)> {
    c.query_row(
        "SELECT sort_order,api_format='ta3' FROM providers WHERE id=?",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?
    .ok_or_else(|| fail(404, "provider not found"))
}
fn ids(i: &Input, key: &str) -> Result<Vec<i64>> {
    let data = i
        .body
        .get(key)
        .ok_or_else(|| invalid("body", key, "missing", i.body.clone()))?;
    let values = data
        .as_array()
        .ok_or_else(|| invalid("body", key, "list_type", data.clone()))?;
    values
        .iter()
        .map(|x| {
            x.as_i64()
                .or_else(|| x.as_str()?.parse().ok())
                .ok_or_else(|| invalid("body", key, "int_parsing", x.clone()))
        })
        .collect()
}
fn reorder(c: &Connection, i: &Input) -> Result {
    let input = ids(i, "ids")?;
    let mut stmt = c.prepare_cached("SELECT id,sort_order FROM providers ORDER BY id")?;
    let mut list = stmt
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut current = list.iter().copied().collect::<HashMap<_, _>>();
    let selected = input.iter().copied().collect::<HashSet<_>>();
    let mut changed = 0;
    let mut rank = 0i64;
    let mut store = c.prepare_cached("UPDATE providers SET sort_order=? WHERE id=?")?;
    for id in input.into_iter().chain(
        list.drain(..)
            .map(|(id, _)| id)
            .filter(|id| !selected.contains(id)),
    ) {
        let Some(order) = current.get_mut(&id) else {
            continue;
        };
        if *order != rank {
            store.execute([rank, id])?;
            changed += 1;
            *order = rank
        }
        rank += 1;
    }
    Ok(json!({"ok":true,"updated":changed}))
}
fn no_auth() -> Fault {
    fail(409, "该供应商依赖账号或私密配置，请在原后端管理")
}
fn managed(c:&Connection,key:i64,desktop:bool)->Result<bool>{
    if !desktop || !cfg!(windows){return Ok(false)}
    Ok(c.query_row("SELECT coalesce(api_key,'')='' AND auth_status IS NULL AND api_format IN ('openai','anthropic','ollama','gemini','openai-responses','commandcode')
       AND NOT EXISTS(SELECT 1 FROM provider_credentials WHERE provider_id=?1 AND (token_ref IS NOT NULL OR substr(coalesce(api_key,''),1,6)!='ccdp1:'))
       FROM providers WHERE id=?1",[key],|r|r.get(0))?)
}
pub(crate) struct InitialKey(Zeroizing<String>);

// Validate only the existing create route, without including its body in a
// validation detail: malformed input can still carry a credential.
fn check_create_body(i: &Input) -> Result<()> {
    if !i.body.is_null() && !i.body.is_object() {
        return Err(fail(422, "供应商创建需要 JSON 对象"));
    }
    if i.body.get("api_key").is_some_and(|v| !v.is_null() && !v.is_string()) {
        return Err(fail(422, "密钥格式无效"));
    }
    Ok(())
}

// Split the legacy one-step create intent before any generic validation can
// echo the request body. Null or empty input still uses the ordinary path.
pub(crate) fn take_initial_key(i: &mut Input, guarded: bool) -> Result<Option<InitialKey>> {
    if !matches!((i.method.as_str(), i.route), ("POST", "/api/providers")) {
        return Ok(None);
    }
    check_create_body(i)?;
    match i.body.get("api_key") {
        None | Some(V::Null) => return Ok(None),
        Some(V::String(key)) if key.is_empty() => return Ok(None),
        _ => {}
    }
    let raw = i.body.as_object_mut().and_then(|body| body.remove("api_key"));
    match raw {
        Some(V::String(key)) => {
            let key = Zeroizing::new(key);
            if !guarded || !cfg!(windows) {
                return Err(no_auth());
            }
            Ok(Some(InitialKey(key)))
        }
        _ => Err(fail(422, "密钥格式无效")),
    }
}
fn initial_credential_unverified() -> Fault {
    fail(500, "未能核对供应商和凭据，登记未提交")
}
fn first_credential(c: &Connection, provider: i64, key: &InitialKey) -> Result<()> {
    // Same protected credential identity shape as the explicit credential
    // endpoint. An allocation/insert failure aborts this entire writer action.
    let mut bytes = [0u8; 8];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| fail(503, "无法分配凭据标识"))?;
    let id = (i64::from_le_bytes(bytes) & ((1i64 << 52) - 1)) + 1;
    let sealed = crate::key_vault::seal(provider, id, key.0.trim())?;
    let inserted = c.execute(
        "INSERT INTO provider_credentials(id,provider_id,label,api_key,priority,is_active,status,extra)
         VALUES(?,?, '默认凭据',?,0,1,'ok',NULL)",
        params![id, provider, sealed],
    ).map_err(|_| initial_credential_unverified())?;
    if inserted != 1 {
        return Err(initial_credential_unverified());
    }
    // The row and the provider are observed again in this same transaction.
    // Only the sealed bytes are compared and nothing private is projected.
    let exact: bool = c.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM provider_credentials k JOIN providers p ON p.id=k.provider_id
            WHERE k.id=?1 AND k.provider_id=?2 AND p.tenant_id=1 AND p.api_key IS NULL
              AND p.auth_status IS NULL AND k.label COLLATE BINARY='默认凭据'
              AND k.api_key COLLATE BINARY=?3 AND k.priority=0 AND k.is_active=1
              AND k.status COLLATE BINARY='ok' AND k.token_ref IS NULL AND k.extra IS NULL
         )",
        params![id, provider, sealed],
        |r| r.get(0),
    ).map_err(|_| initial_credential_unverified())?;
    if !exact {
        return Err(initial_credential_unverified());
    }
    Ok(())
}
pub(crate) fn create_with_initial_key(c: &Connection, i: &Input, key: InitialKey) -> Result {
    if !matches!((i.method.as_str(), i.route), ("POST", "/api/providers")) {
        return Err(no_auth());
    }
    save(c, i, None, true, Some(&key)).map_err(|err| {
        if err.0 == axum::http::StatusCode::UNPROCESSABLE_ENTITY {
            // Generic field errors may include other submitted values, so
            // the combined credential request always returns a fixed detail.
            fail(422, "供应商配置或密钥未通过校验")
        } else {
            err
        }
    })
}
fn save(c: &Connection, i: &Input, id: Option<i64>,desktop:bool, initial_key: Option<&InitialKey>) -> Result {
    if i.body["api_key"].as_str().is_some_and(|s| !s.is_empty()) {
        return Err(no_auth());
    }
    let format = i.text("api_format")?;
    if initial_key.is_some() && (!desktop || !cfg!(windows) || id.is_some()
        || !matches!(format.unwrap_or("openai"), "openai" | "anthropic" | "ollama" | "openai-responses" | "gemini" | "commandcode"))
    {
        return Err(no_auth());
    }
    let new_kiro=desktop && cfg!(windows) && id.is_none() && format==Some("kiro");
    let new_wb=desktop && cfg!(windows) && id.is_none() && format==Some("workbuddy");
    let new_ta3=desktop && cfg!(windows) && id.is_none() && format==Some("ta3");
    let new_ag=desktop && cfg!(windows) && id.is_none() && format==Some("antigravity");
    let new_trae=desktop && cfg!(windows) && id.is_none() && format==Some("trae");
    if !new_trae && !new_ag && !new_ta3 && !new_wb && !new_kiro && format.is_some_and(|s| {
        !matches!(
            s,
            "openai" | "anthropic" | "ollama" | "openai-responses" | "gemini" | "commandcode"
        )
    }) {
        return Err(no_auth());
    }
    let proxy = i.text("proxy_url")?.filter(|s| !s.is_empty());
    if proxy.is_some_and(|s| s.contains('@')) {
        return Err(no_auth());
    }
    let base = i.text("base_url")?;
    if base.is_some_and(|s| s.contains('@')) {
        return Err(no_auth());
    }
    let alts_json = match i.body.get("ta3_alt_base_urls") {
        None => None,
        Some(V::Null) => Some(json!([]).to_string()),
        Some(V::Array(items)) if items.iter().all(V::is_string) => {
            let list: Vec<String> = items
                .iter()
                .filter_map(V::as_str)
                .map(|s| s.trim().trim_end_matches('/').to_owned())
                .filter(|s| !s.is_empty() && !s.contains('@'))
                .collect();
            Some(json!(list).to_string())
        }
        Some(_) => return Err(fail(422, "ta3_alt_base_urls 应为字符串列表")),
    };
    let id = if let Some(key) = id {
        let old = provider(c, key)?;
        let is_oauth = matches!(old["api_format"].as_str(), Some("ta3" | "kiro" | "workbuddy" | "antigravity" | "trae"));
        if !is_oauth && ((old["has_api_key"] == true && !managed(c, key, desktop)?) || !old["auth_status"].is_null()) {
            return Err(no_auth());
        }
        // 登录型供应商允许更新名称、启停、代理、取用策略、以及 ta3/kiro/antigravity 的地址与备用地址
        if is_oauth && format.is_some_and(|v| old["api_format"] != v) {
            return Err(no_auth());
        }
        if desktop {
            let changed = base.is_some_and(|v| old["base_url"] != v)
                || format.is_some_and(|v| old["api_format"] != v)
                || i.text("proxy_mode")?.is_some_and(|v| old["proxy_mode"] != v)
                || i.body.get("proxy_url").is_some_and(|v| old["proxy_url"] != *v);
            if !is_oauth && changed && old["has_api_key"] == true {
                c.execute("UPDATE provider_credentials SET extra=NULL WHERE provider_id=?", [key])?;
            }
            if let Some(kind) = format.filter(|v| old["api_format"] != *v) {
                if let Some(prev) = old["api_format"].as_str() {
                    c.execute(
                        "UPDATE models SET api_format=? WHERE provider_id=? AND api_format=? AND coalesce(base_url,'')=''",
                        params![kind, key, prev],
                    )?;
                }
            }
        }
        c.execute(
            "UPDATE providers SET name=coalesce(?1,name),base_url=coalesce(?2,base_url),api_format=coalesce(?3,api_format),
             is_active=coalesce(?4,is_active),proxy_mode=coalesce(?5,proxy_mode),
             proxy_url=CASE WHEN ?6 THEN ?7 ELSE proxy_url END,credential_strategy=coalesce(?8,credential_strategy),
             ta3_alt_base_urls=CASE WHEN ?9 THEN ?10 ELSE ta3_alt_base_urls END WHERE id=?11",
            params![
                i.text("name")?.filter(|s| !s.is_empty()).map(str::trim),
                base,
                format,
                i.boolean("is_active")?,
                i.text("proxy_mode")?,
                i.body.get("proxy_url").is_some(),
                proxy,
                i.text("credential_strategy")?,
                alts_json.is_some(),
                alts_json.as_deref().unwrap_or("[]"),
                key
            ],
        )?;
        key
    } else {
        // 避免复用已有孤儿模型或账号记录指向的 id。不要在普通创建操作中悄悄清理别的记录。
        let next = c.query_row("SELECT max(coalesce((SELECT max(id) FROM providers),0),
       coalesce((SELECT max(provider_id) FROM provider_credentials),0),coalesce((SELECT max(provider_id) FROM models),0),
       coalesce((SELECT max(provider_id) FROM antigravity_auth),0),coalesce((SELECT max(provider_id) FROM workbuddy_auth),0),
       coalesce((SELECT max(provider_id) FROM trae_auth),0),coalesce((SELECT max(provider_id) FROM kiro_auth),0),coalesce((SELECT max(provider_id) FROM ta3_auth),0))+1", [], |r| r.get::<_, i64>(0))?;
        let inserted = c.execute(
            "INSERT INTO providers(id,tenant_id,name,base_url,api_format,is_active,proxy_mode,proxy_url,credential_strategy,ta3_alt_base_urls,sort_order)
             VALUES(?,1,?,?,?,?,?,?,?,?,(SELECT coalesce(max(sort_order),0)+1 FROM providers))",
            params![
                next,
                i.required("name")?.trim(),
                base,
                format.unwrap_or("openai"),
                i.boolean("is_active")?.unwrap_or(true),
                i.text("proxy_mode")?.filter(|s| !s.is_empty()).unwrap_or("inherit"),
                proxy,
                i.text("credential_strategy")?.filter(|s| !s.is_empty()).unwrap_or("sticky"),
                alts_json.as_deref().unwrap_or("[]")
            ],
        )?;
        if let Some(key) = initial_key {
            if inserted != 1 {
                return Err(initial_credential_unverified());
            }
            first_credential(c, next, key)?;
        }
        if new_kiro {crate::kiro::create(c,next,base.unwrap_or_default())?;}
        if new_wb {crate::workbuddy::create(c,next)?;}
        if new_ta3 {crate::ta3::create(c,next)?;}
        if new_ag {crate::antigravity::create(c,next)?;}
        if new_trae {crate::trae::create(c,next)?;}
        next
    };
    let result = provider(c, id);
    if initial_key.is_none() {
        return result;
    }
    let receipt = result.map_err(|_| initial_credential_unverified())?;
    if receipt["id"].as_i64() != Some(id)
        || receipt["has_api_key"] != true
        || receipt["credential_count"].as_i64() != Some(1)
        || receipt["active_credential_count"].as_i64() != Some(1)
    {
        return Err(initial_credential_unverified());
    }
    Ok(receipt)
}
fn remove_models(c: &Connection, id: i64, which: Option<&V>) -> Result<usize> {
    let filter = "provider_id=?1 AND (?2 IS NULL OR id IN(SELECT value FROM json_each(?2)))";
    for table in ["sessions", "agents", "subagent_profiles"] {
        c.execute(&format!("UPDATE {table} SET model_id=NULL WHERE model_id IN (SELECT id FROM models WHERE {filter})"),params![id,which])?;
    }
    Ok(c.execute(
        &format!("DELETE FROM models WHERE {filter}"),
        params![id, which],
    )?)
}
fn remove(c: &Connection, id: i64,desktop:bool) -> Result {
    let old = provider(c, id)?;
    if desktop && cfg!(windows) && old["api_format"]=="trae" {
        crate::trae::remove(c,id)?;
    } else if desktop && cfg!(windows) && old["api_format"]=="antigravity" {
        crate::antigravity::remove(c,id)?;
    } else if desktop && cfg!(windows) && old["api_format"]=="ta3" {
        crate::ta3::remove(c,id)?;
    } else if desktop && cfg!(windows) && old["api_format"]=="workbuddy" {
        crate::workbuddy::remove(c,id)?;
    } else if desktop && cfg!(windows) && old["api_format"]=="kiro" {
        crate::kiro::remove(c,id)?;
    } else if (old["has_api_key"] == true && !managed(c,id,desktop)?)
        || !old["auth_status"].is_null()
        || !matches!(
            old["api_format"].as_str(),
            Some("openai" | "anthropic" | "openai-responses" | "ollama" | "gemini" | "commandcode")
        )
    {
        return Err(no_auth());
    }
    if desktop && old["has_api_key"]==true{
        c.execute("DELETE FROM provider_credentials WHERE provider_id=?",[id])?;
    }
    remove_models(c, id, None)?;
    c.execute("DELETE FROM providers WHERE id=?", [id])?;
    Ok(json!({"ok":true}))
}

fn efforts(v: &V) -> Result<Option<&V>> {
    if v.is_null() {
        Ok(None)
    } else if v.as_array().is_some_and(|a| a.iter().all(V::is_string)) {
        Ok(Some(v))
    } else {
        Err(fail(422, "reasoning_efforts 应为字符串列表"))
    }
}
fn bulk(c: &Connection, i: &Input, id: i64, ta: bool) -> Result<()> {
    let input = i
        .body
        .get("models")
        .ok_or_else(|| invalid("body", "models", "missing", i.body.clone()))?;
    let items = input
        .as_array()
        .ok_or_else(|| invalid("body", "models", "list_type", input.clone()))?;
    let mut stmt =
        c.prepare_cached("SELECT name,id FROM models WHERE provider_id=? ORDER BY id")?;
    let mut existing = stmt
        .query_map([id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    let mut insert=c.prepare_cached("INSERT INTO models(tenant_id,provider_id,name,intelligence_level,context_window,source_type,is_active,is_multimodal,api_format,reasoning_efforts,ta3_meta) VALUES(1,?,?,2,?,'byok',?,?,(SELECT api_format FROM providers WHERE id=?1),?,?)")?;
    let mut update=c.prepare_cached("UPDATE models SET is_active=?1,is_multimodal=?2,context_window=coalesce(nullif(?3,0),nullif(context_window,0),?4),
    reasoning_efforts=coalesce(?5,reasoning_efforts),ta3_meta=CASE WHEN ?6 THEN json_set(CASE WHEN json_type(ta3_meta)='object' THEN ta3_meta ELSE '{}' END,'$.multimodal_override',json('true')) ELSE ta3_meta END WHERE id=?7")?;
    for item in items {
        let Some(s) = item["name"].as_str() else {
            return Err(fail(422, "模型名称不能为空"));
        };
        let name = s.trim();
        if name.is_empty() {
            continue;
        }
        let model = meta(name);
        let ctx = item["context_window"].as_i64().filter(|&n| n != 0);
        if !item["context_window"].is_null() && !item["context_window"].is_i64() {
            return Err(fail(422, "上下文窗口需为整数"));
        }
        let context = ctx
            .or_else(|| model.and_then(|v| v["context_window"].as_i64()))
            .unwrap_or(200000);
        let active = item["is_active"].as_bool().unwrap_or(true);
        let media = item["is_multimodal"].as_bool().unwrap_or(false);
        let reasoning = efforts(&item["reasoning_efforts"])?;
        if let Some(key) = existing.get(name) {
            update.execute(params![active, media, ctx, context, reasoning, ta, key])?;
        } else {
            let defaults = model.map(|m| &m["reasoning_efforts"]);
            let caps = reasoning
                .filter(|s| s.as_array().is_some_and(|a| !a.is_empty()))
                .or(defaults)
                .or(reasoning);
            insert.execute(params![
                id,
                name,
                context,
                active,
                media,
                caps,
                ta.then(|| json!({"multimodal_override":true}))
            ])?;
            existing.insert(name.to_owned(), c.last_insert_rowid());
        }
    }
    Ok(())
}
fn batch(c: &Connection, i: &Input, id: i64, delete: bool) -> Result {
    let mut selected = ids(i, "model_ids")?;
    if selected.is_empty() {
        return Err(fail(400, "请至少选择一个模型"));
    }
    selected.retain(|n| *n > 0);
    if delete && selected.is_empty() {
        return Ok(json!({"ok":true,"deleted":0}));
    }
    if !delete
        && ![
            "is_active",
            "is_multimodal",
            "context_window",
            "reasoning_efforts",
        ]
        .iter()
        .any(|&k| i.body.get(k).is_some())
    {
        return Err(fail(400, "请至少指定一项需要修改的配置"));
    }
    let ctx = i.number("context_window")?;
    if !delete
        && !selected.is_empty()
        && i.body.get("context_window").is_some()
        && ctx.is_none_or(|n| n <= 0)
    {
        return Err(fail(400, "上下文窗口需为大于 0 的整数"));
    }
    let (order, ta) = model_info(c, id)?;
    let selected = json!(selected);
    if delete {
        return Ok(json!({"ok":true,"deleted":remove_models(c,id,Some(&selected))?}));
    }
    let media = i.boolean("is_multimodal")?;
    let empty = json!([]);
    let eff = if i.body.get("reasoning_efforts").is_some() {
        Some(efforts(&i.body["reasoning_efforts"])?.unwrap_or(&empty))
    } else {
        None
    };
    c.execute("UPDATE models SET is_active=coalesce(?1,is_active),is_multimodal=coalesce(?2,is_multimodal),
   context_window=coalesce(?3,context_window),reasoning_efforts=coalesce(?4,reasoning_efforts),
   ta3_meta=CASE WHEN ?5 THEN json_set(CASE WHEN json_type(ta3_meta)='object' THEN ta3_meta ELSE '{}' END,'$.multimodal_override',json('true')) ELSE ta3_meta END
   WHERE provider_id=?6 AND id IN(SELECT value FROM json_each(?7))",params![i.boolean("is_active")?,media,ctx,eff,ta&&media.is_some(),id,selected])?;
    registry::by_provider(c, id, order)
}
pub fn handle(c: &Connection, i: &Input,desktop:bool) -> Result {
    if i.route == "/api/providers" {
        return if i.method == "GET" {
            Ok(V::Array(public_rows(c,None)?))
        } else {
            if i.method == "POST" {
                // Keep the old writer/read-only order for the unguarded lane.
                check_create_body(i)?;
            }
            save(c, i, None,desktop,None)
        };
    }
    if i.route.ends_with("/reorder") {
        return reorder(c, i);
    }
    let id = i.id("provider_id")?;
    match i.route.rsplit('/').next().unwrap_or_default() {
        "models" => {
            let (order, ta) = model_info(c, id)?;
            if i.method == "POST" {
                bulk(c, i, id, ta)?
            }
            registry::by_provider(c, id, order)
        }
        "batch" => batch(c, i, id, false),
        "batch-delete" => batch(c, i, id, true),
        _ if i.method == "DELETE" => remove(c, id,desktop),
        _ => save(c, i, Some(id),desktop,None),
    }
}
#[test]
fn malformed_provider_creates_do_not_echo_structure_or_secret() {
    for body in [
        json!("synthetic-secret"),
        json!([{"api_key":"synthetic-secret"}]),
        json!({"api_key":{"unexpected":"synthetic-secret"}}),
    ] {
        let mut i = Input {
            route: "/api/providers",
            method: "POST".into(),
            ids: Default::default(),
            query: Default::default(),
            body,
        };
        let c = Connection::open_in_memory().unwrap();
        let ordinary = handle(&c, &i, false).err().unwrap();
        let guarded = take_initial_key(&mut i, true).err().unwrap();
        for fault in [ordinary, guarded] {
            assert_eq!(fault.0.as_u16(), 422);
            assert!(!fault.1.to_string().contains("synthetic-secret"));
        }
    }
}

#[cfg(all(test, windows))]
#[test]
fn initial_key_stays_in_the_create_transaction_and_is_not_a_grant() {
    let mut i = Input {
        route: "/api/providers",
        method: "POST".into(),
        ids: Default::default(),
        query: Default::default(),
        body: json!({"name":"合成登记","base_url":"https://example.invalid/v1","api_key":"synthetic-provider-key"}),
    };
    let mut c = Connection::open_in_memory().unwrap();
    c.execute_batch(BASE).unwrap();

    let raw = "synthetic-provider-key";
    let key = take_initial_key(&mut i, true).unwrap().unwrap();
    assert!(!i.body.to_string().contains(raw));
    let tx = c.transaction().unwrap();
    let receipt = create_with_initial_key(&tx, &i, key).unwrap();
    assert_eq!(receipt["has_api_key"], true);
    assert_eq!(receipt["credential_count"], 1);
    assert!(!receipt.to_string().contains(raw));
    let pid = receipt["id"].as_i64().unwrap();
    let (key_id, stored, extra, legacy): (i64,String,Option<String>,Option<String>) = tx.query_row(
        "SELECT c.id,c.api_key,c.extra,p.api_key FROM provider_credentials c
         JOIN providers p ON p.id=c.provider_id WHERE p.id=?",
        [pid], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)),
    ).unwrap();
    assert!(extra.is_none() && legacy.is_none());
    assert!(stored.starts_with(crate::key_vault::PREFIX) && !stored.contains(raw));
    assert_eq!(crate::key_vault::open(pid, key_id, &stored).unwrap().as_str(), raw);
    tx.commit().unwrap();

    i.body["name"] = json!("不可提交");
    i.body["api_key"] = json!("   ");
    let key = take_initial_key(&mut i, true).unwrap().unwrap();
    let tx = c.transaction().unwrap();
    assert!(create_with_initial_key(&tx, &i, key).is_err());
    tx.rollback().unwrap();
    let count: i64 = c.query_row("SELECT count(*) FROM providers", [], |r| r.get(0)).unwrap();
    assert_eq!(count, 1);

    i.body = json!({"name":{"invalid":raw},"api_key":raw});
    let key = take_initial_key(&mut i, true).unwrap().unwrap();
    let fault = create_with_initial_key(&c, &i, key).err().unwrap();
    assert_eq!(fault.0.as_u16(), 422);
    assert!(!fault.1.to_string().contains(raw));

    i.body = json!({"name":"拒绝未授权","api_key":raw});
    let fault = take_initial_key(&mut i, false).err().unwrap();
    assert_eq!(fault.0.as_u16(), 409);
    assert!(!i.body.to_string().contains(raw) && !fault.1.to_string().contains(raw));
}

#[test]
fn desktop_provider_protocol_update_propagates_to_models_without_base_url() {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch(BASE).unwrap();
    c.execute(
        "INSERT INTO providers(id,tenant_id,name,base_url,api_format,is_active,proxy_mode,credential_strategy,sort_order)
         VALUES(1,1,'P','https://example.invalid/v1','openai',1,'inherit','sticky',1)",
        [],
    ).unwrap();
    c.execute(
        "INSERT INTO models(id,tenant_id,provider_id,name,intelligence_level,source_type,is_active,is_multimodal,api_format,base_url)
         VALUES(10,1,1,'m-inherit',2,'byok',1,0,'openai',''),(11,1,1,'m-override',2,'byok',1,0,'openai','https://override.invalid/v1')",
        [],
    ).unwrap();
    let input = Input {
        route: "/api/providers/{provider_id}",
        method: "PATCH".into(),
        ids: [("provider_id".into(), "1".into())].into_iter().collect(),
        query: Default::default(),
        body: json!({"api_format":"anthropic"}),
    };
    let updated = save(&c, &input, Some(1), true, None).unwrap();
    assert_eq!(updated["api_format"], "anthropic");
    let inherit_fmt: String = c.query_row("SELECT api_format FROM models WHERE id=10", [], |r| r.get(0)).unwrap();
    let override_fmt: String = c.query_row("SELECT api_format FROM models WHERE id=11", [], |r| r.get(0)).unwrap();
    assert_eq!(inherit_fmt, "anthropic");
    assert_eq!(override_fmt, "openai");
}

#[test]
fn matches_longest_public_name() {
    assert_eq!(
        meta("QWEN_2-5.coder-32b-1234").unwrap()["context_window"],
        32768
    );
    assert!(meta("QA unknown").is_none())
}
