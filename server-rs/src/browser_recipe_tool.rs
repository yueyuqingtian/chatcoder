//! plan-ui08-1 / plan-r0108-6 浏览器操作路线工具（browser_recipe）：复用 desktop_recipes 表（scope='browser'），
//! 在兼容文本 recall/save 的基础上新增 Skyvern 式可执行 steps 保存与 replay 零大模型极速回放（失败即带最新截图交回视觉模型）。
use crate::{agent_tools_fs::ToolOutcome, global, store::*};

fn web_url(raw: &str) -> Option<reqwest::Url> {
    let raw = raw.trim();
    if raw.contains('\\') || raw.chars().any(char::is_control) { return None; }
    let url = reqwest::Url::parse(raw).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.has_host()
        && url.username().is_empty() && url.password().is_none()).then_some(url)
}

pub(super) fn host_of(raw: &str) -> String {
    let raw = raw.trim();
    let url = if raw.contains("://") { web_url(raw) }
        else if !raw.is_empty() && !raw.contains(['/', '?', '#', '@']) { web_url(&format!("https://{raw}")) }
        else { None };
    url.map(|u| {
        let mut host = u.host_str().unwrap_or_default().to_owned();
        if let Some(port) = u.port() { host.push_str(&format!(":{port}")); }
        host
    }).unwrap_or_default()
}

fn clock() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Micros, false)
}

// plan-core4-1228：包括嵌套表单在内，不保存用于登录的字段；回放不能靠丢掉前置条件来继续点击。
fn sensitive(v:&V)->bool{
    let raw=v.to_string().to_lowercase();
    ["password","密码","验证码","secret","cookie","authorization","bearer ","api_key","apikey","api-key","access_token","refresh_token","passwd","passcode","one-time-code","credential","sessionid","session_id","otp=","type=pass","token="].iter().any(|s|raw.contains(s))
}
fn present(step:&V,key:&str)->bool {
    step[key].as_str().is_some_and(|s|!s.trim().is_empty())
}

fn stable_field(field:&V)->bool {
    present(field,"selector") && field.get("value").is_some_and(|value|
        value.is_string() || value.is_number() || value.is_boolean() ||
        value.as_array().is_some_and(|a|a.iter().all(V::is_string)))
}

fn site_safe(steps:&[V],site:&str)->bool{
    // plan-core4-1228：路线脱离原标签使用，不能将上一张快照编号、坐标或脚本带到新页面。
    !site.is_empty() && steps.len()<=20 && steps.iter().enumerate().all(|(i,s)|{
        let name=s["action"].as_str().unwrap_or("");
        if s.get("timeout_ms").is_some_and(|v|v.as_u64().is_none_or(|ms|!(1..=15000).contains(&ms)))
            || ["clear","clear_before","blur","key_events","submit","press_enter","gone"].iter()
                .any(|&k|s.get(k).is_some_and(|v|!v.is_boolean()))
            || s.get("button").is_some_and(|v|!matches!(v.as_str(),Some("left"|"middle"|"right")))
            || s.get("click_count").is_some_and(|v|v.as_u64().is_none_or(|n|!(1..=3).contains(&n)))
            || s.get("repeat").is_some_and(|v|v.as_u64().is_none_or(|n|!(1..=50).contains(&n))) {return false;}
        match name{
            "navigate"|"assert_url"=>(name!="navigate"||i==0) && s["url"].as_str().is_some_and(|u|
                web_url(u).is_some_and(|url|host_of(u)==site && !url.query_pairs().any(|(k,v)|sensitive(&json!([k,v]))))),
            "click"|"wait_click"|"hover"=>present(s,"selector")||present(s,"text")||present(s,"text_query"),
            "type"=>present(s,"selector")&&s["text"].is_string(),
            "fill"=>match s.get("fields"){
                Some(fields)=>fields.as_array().is_some_and(|a|(1..=25).contains(&a.len())&&a.iter().all(|f|
                    stable_field(f) && f.as_object().is_some_and(|obj|obj.keys().all(|k|matches!(k.as_str(),"selector"|"value"|"blur")))
                        && f.get("blur").is_none_or(V::is_boolean))),
                None=>stable_field(s)
            },
            "wait_selector"=>present(s,"selector"),
            "wait_text"|"assert_text"=>present(s,"text"),
            "wait"=>s.get("ms").map_or_else(||present(s,"selector")||present(s,"text"),
                |v|v.as_u64().is_some_and(|n|n<=15000)),
            "press"=>present(s,"keys")||s["keys"].as_array().is_some_and(|a| !a.is_empty()&&a.iter().all(|v|v.as_str().is_some_and(|k|!k.trim().is_empty()))),
            "scroll"=>s.get("direction").is_none_or(|d|matches!(d.as_str(),Some("left"|"right"|"up"|"down")))
                &&s.get("amount").is_none_or(|a|a.as_f64().is_some_and(|n|n.abs()<=50000.)),
            _=>false,
        }
    })
}

fn validated(raw:&V,site:&str)->Option<Vec<V>> {
    let steps=raw.as_array()?;
    let clean=sanitize_steps(Some(raw));
    // plan-core4-1228：拒绝删掉目标或选项之后仍保存、回放的残缺步骤。
    if steps.len()!=clean.len() || !site_safe(&clean,site) || steps.iter().zip(&clean).any(|(from,to)|
        from.as_object().map(|v|v.len())!=to.as_object().map(|v|v.len())) {return None;}
    Some(clean)
}

pub(super) fn replayable(raw:&V,site:&str)->bool {
    validated(raw,site).is_some_and(|steps| !steps.is_empty())
}

pub(super) fn signature(raw:&V,url:&str)->Option<u64>{
    use std::hash::{DefaultHasher,Hash,Hasher};
    let current=web_url(url)?;
    let mut steps=validated(raw,&host_of(url))?;
    if steps.len()<3{return None;}
    let mut state=DefaultHasher::new();
    current.origin().ascii_serialization().hash(&mut state);
    current.path().hash(&mut state);
    for step in &mut steps {
        if step["action"]=="type" {step["text"]=V::Null;}
        if step["action"]=="fill" {
            step["value"]=V::Null;
            if let Some(fields)=step["fields"].as_array_mut(){for field in fields {field["value"]=V::Null;}}
        }
        if let Some(obj)=step.as_object_mut(){obj.remove("timeout_ms");}
        step.to_string().hash(&mut state);
    }
    Some(state.finish())
}

fn sanitize_steps(raw: Option<&V>) -> Vec<V> {
    let Some(arr) = raw.and_then(V::as_array) else { return Vec::new(); };
    let mut out = Vec::new();
    for item in arr.iter().take(20) {
        let Some(obj) = item.as_object() else { continue; };
        let act = obj.get("action").and_then(V::as_str).unwrap_or("").trim().to_ascii_lowercase();
        if !matches!(act.as_str(), "navigate" | "click" | "hover" | "type" | "fill" | "press" | "scroll" | "wait" | "wait_click" | "wait_selector" | "wait_text" | "assert_text" | "assert_url") {
            continue;
        }
        let sel = obj.get("selector").and_then(V::as_str).unwrap_or("").to_ascii_lowercase();
        let txt = obj.get("text").and_then(V::as_str).unwrap_or("").to_ascii_lowercase();
        if sensitive(&item["selector"]) || sensitive(&item["text_query"]) || sel.contains("password") || txt.contains("密码")||sensitive(&item["fields"])||sensitive(&item["value"])||sensitive(&item["text"])||sensitive(&item["url"]) {
            continue;
        }
        let mut clean = serde_json::Map::new();
        clean.insert("action".into(), json!(act));
        for (k, v) in obj {
            let kl = k.to_ascii_lowercase();
            if kl == "action" || kl.contains("password") || kl.contains("secret") || kl.contains("token") {
                continue;
            }
            if matches!(k.as_str(), "url" | "selector" | "text" | "value" | "keys" | "submit" | "clear" | "direction" | "amount" | "to" | "ms" | "timeout_ms" | "fields" | "button" | "text_query" | "click_count" | "repeat" | "clear_before" | "press_enter" | "blur" | "key_events" | "gone") {
                clean.insert(k.clone(), v.clone());
            }
        }
        out.push(V::Object(clean));
    }
    out
}

pub(crate) async fn execute(app_db: &Db, sid: i64, current_url: &str, args: &V) -> ToolOutcome {
    if !global::browser_enabled() {
        return ToolOutcome::err("浏览器工具当前未启用。可在「设置 → 电脑操控 → 内置浏览器」中开启。");
    }
    if !global::desktop_recipe_enabled() {
        return ToolOutcome::err("操作路线功能已在「设置 → 电脑操控」中关闭。");
    }
    let action = args["action"].as_str().unwrap_or("").trim().to_ascii_lowercase();
    let raw_site = args["site"].as_str().unwrap_or("").trim();
    let site = if !raw_site.is_empty() {
        host_of(raw_site)
    } else {
        host_of(current_url)
    };
    if !raw_site.is_empty() && site.is_empty() { return ToolOutcome::err("站点格式不正确，请填写不含用户信息的域名或网页地址。"); }
    let intent = args["intent"].as_str().unwrap_or("").trim().to_owned();
    let principle = args["principle"].as_str().unwrap_or("").trim().to_owned();
    let pitfalls = args["pitfalls"].as_str().unwrap_or("").trim().to_owned();

    match action.as_str() {
        "recall" => {
            if site.is_empty() && intent.is_empty() {
                return ToolOutcome::err("至少提供 site 或 intent 之一（或先打开目标站点）。");
            }
            let site_q = site.clone();
            let intent_q = intent.clone();
            let res = app_db
                .run(true, move |c| {
                    let all = rows(
                        c,
                        "SELECT id,app_name,intent,principle,coalesce(pitfalls,'') AS pitfalls,coalesce(steps,'[]') AS steps,usage_count FROM desktop_recipes WHERE lower(trim(scope))='browser' ORDER BY usage_count DESC, coalesce(updated_at,created_at) DESC, id LIMIT 100",
                        [],
                    )?;
                    let mut hits: Vec<V> = all
                        .into_iter()
                        .filter(|r| {
                            let app = r["app_name"].as_str().unwrap_or("").to_ascii_lowercase();
                            let it = r["intent"].as_str().unwrap_or("").to_ascii_lowercase();
                            let site_ok = site_q.is_empty() || app == site_q;
                            let intent_ok = intent_q.is_empty()
                                || it.contains(&intent_q.to_ascii_lowercase())
                                || intent_q.to_ascii_lowercase().contains(&it);
                            if !site_q.is_empty() { site_ok } else { intent_ok }
                        })
                        .collect();
                    if !site_q.is_empty() && !intent_q.is_empty() {
                        let low = intent_q.to_ascii_lowercase();
                        hits.sort_by_key(|r| {
                            let it = r["intent"].as_str().unwrap_or("").to_ascii_lowercase();
                            if it.contains(&low) || low.contains(&it) { 0 } else { 1 }
                        });
                    }
                    hits.truncate(3);
                    for h in &hits {
                        if let Some(id) = h["id"].as_i64() {
                            let _ = c.execute("UPDATE desktop_recipes SET usage_count=usage_count+1 WHERE id=?1", [id]);
                        }
                    }
                    Ok(hits)
                })
                .await;
            match res {
                Ok(hits) if hits.is_empty() => ToolOutcome::ok(
                    format!("没有找到「{}」的网页操作路线。完成多步操作后可用 action=save（附带 steps）沉淀，下次可直接 replay 零模型回放。", if !site.is_empty() { site } else { intent }),
                    json!({"count": 0}),
                ),
                Ok(hits) => {
                    let mut lines = vec![format!("找到 {} 条网页操作路线：", hits.len())];
                    for h in &hits {
                        let n = h["usage_count"].as_i64().unwrap_or(0) + 1;
                        let step_cnt = serde_json::from_str::<V>(h["steps"].as_str().unwrap_or("[]")).ok().and_then(|v| validated(&v,h["app_name"].as_str().unwrap_or(""))).map_or(0,|v|v.len());
                        let replay_tip = if step_cnt > 0 { format!(" · 可直接 replay（{step_cnt} 步）") } else { String::new() };
                        lines.push(format!("\n【{} / {}】（已复用 {n} 次{replay_tip}）", h["app_name"].as_str().unwrap_or(""), h["intent"].as_str().unwrap_or("")));
                        lines.push(format!("  做法：{}", h["principle"].as_str().unwrap_or("")));
                        if let Some(pf) = h["pitfalls"].as_str().filter(|s| !s.is_empty()) {
                            lines.push(format!("  注意：{pf}"));
                        }
                    }
                    ToolOutcome::ok(lines.join("\n"), json!({"count": hits.len()}))
                }
                Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("查询操作路线失败")),
            }
        }
        "save" => {
            if site.is_empty() { return ToolOutcome::err("site（站点 host）不能为空"); }
            if intent.is_empty() { return ToolOutcome::err("intent 不能为空"); }
            if principle.is_empty() { return ToolOutcome::err("principle（通用做法）不能为空"); }
            if sensitive(&json!([&intent,&principle,&pitfalls])) {
                return ToolOutcome::err("路线说明疑似包含凭据，请移除敏感信息后保存。");
            }
            let Some(clean_steps)=validated(args.get("steps").unwrap_or(&json!([])),&site) else {
                return ToolOutcome::err("路线包含无效目标、临时引用、敏感字段或跨站跳转，未保存。只允许首步导航。");
            };
            let step_count=clean_steps.len();
            let steps_json = serde_json::to_string(&clean_steps).unwrap_or_else(|_| "[]".into());
            let site_s = site.clone();
            let intent_s = intent.clone();
            let res = app_db
                .run(true, move |c| {
                    let existing: Option<i64> = c
                        .query_row(
                            "SELECT id FROM desktop_recipes WHERE lower(trim(scope))='browser' AND lower(trim(app_name))=lower(?1) AND lower(trim(intent))=lower(?2) ORDER BY id LIMIT 1",
                            params![&site_s, &intent_s],
                            |r| r.get(0),
                        )
                        .optional()?;
                    let now = clock();
                    if let Some(id) = existing {
                        let keep_steps = if step_count > 0 { steps_json.as_str() } else { "" };
                        c.execute(
                            "UPDATE desktop_recipes SET principle=?1, pitfalls=coalesce(nullif(?2,''),pitfalls), steps=coalesce(nullif(?3,''),steps), usage_count=usage_count+1, last_used_at=?4, updated_at=?4 WHERE id=?5",
                            params![&principle, &pitfalls, keep_steps, &now, id],
                        )?;
                        Ok((id, false))
                    } else {
                        c.execute(
                            "INSERT INTO desktop_recipes(scope,app_name,intent,principle,pitfalls,steps,usage_count,last_used_at,source,updated_at) VALUES('browser',?1,?2,?3,nullif(?4,''),?5,1,?6,'agent',?6)",
                            params![&site_s, &intent_s, &principle, &pitfalls, &steps_json, &now],
                        )?;
                        Ok((c.last_insert_rowid(), true))
                    }
                })
                .await;
            match res {
                Ok((id, created)) => {
                    let verb = if created { "已记录" } else { "已更新" };
                    let suffix = if step_count > 0 { format!("（含 {step_count} 步可回放配方）") } else { String::new() };
                    ToolOutcome::ok(format!("{verb}网页操作路线「{site} / {intent}」{suffix}。"), json!({"id": id, "created": created, "steps": step_count}))
                }
                Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("保存操作路线失败")),
            }
        }
        "replay" => {
            if site.is_empty()||site!=host_of(current_url)||intent.is_empty(){
                return ToolOutcome::err("回放前请先打开准确的目标站点，并指定已保存的完整路线名称。");
            }
            let site_q = site.clone();
            let intent_q = intent.clone();
            let found = app_db
                .run(false, move |c| {
                    let hit=rows(c,
                        "SELECT id,steps FROM desktop_recipes WHERE lower(trim(scope))='browser' AND lower(trim(app_name))=lower(?1) AND lower(trim(intent))=lower(?2) ORDER BY usage_count DESC, id LIMIT 1",
                        params![site_q,intent_q])?.into_iter().next();
                    Ok(hit)
                }).await;
            let Ok(found)=found else {return ToolOutcome::err("读取网页操作路线失败，未执行操作。");};
            let Some(recipe) = found else {
                return ToolOutcome::ok("未找到包含可执行 steps 的匹配操作路线，请改用正常浏览器工具执行。", json!({"replayed": 0}));
            };
            let steps = serde_json::from_str::<V>(recipe["steps"].as_str().unwrap_or("[]")).unwrap_or(V::Null);
            let Some(clean) = validated(&steps,&site).filter(|v|!v.is_empty()) else {
                return ToolOutcome::err("无法核实整条路线的站点、目标和断言，已停止回放。");
            };
            let n=clean.len();
            let mut result=replay(sid,current_url,&clean).await;
            let done=result.data["completed_steps"].as_u64().unwrap_or(0);
            if result.ok && done==n as u64 && let Some(id)=recipe["id"].as_i64(){
                let _=app_db.run(true,move|c|{
                    c.execute("UPDATE desktop_recipes SET usage_count=usage_count+1,last_used_at=?1 WHERE id=?2",params![clock(),id])?;
                    Ok(())
                }).await;
            }
            if !result.data.is_object(){result.data=json!({});}
            result.data["replayed"]=json!(done);
            result.output=format!("回放「{site} / {intent}」已确认 {done}/{n} 步\n{}",result.output);
            result
        }
        _ => ToolOutcome::err("action 必须是 recall、save 或 replay。"),
    }
}

async fn replay(sid:i64,current_url:&str,steps:&[V])->ToolOutcome{
    let first_nav=usize::from(steps[0]["action"]=="navigate");
    let rest=&steps[first_nav..];
    if !rest.is_empty()&&!super::batch::supports("batch"){
        return ToolOutcome::err("当前宿主无法核实完整路线，请更新后重试。未执行任何操作。");
    }
    let Some(start)=web_url(current_url) else{return ToolOutcome::err("当前标签网址不适用，已停止回放。");};
    if current_url!=super::current_url(sid){return ToolOutcome::err("查询期间标签地址已变化，请重新确认。");}
    if first_nav==1 {
        let Some(url)=web_url(steps[0]["url"].as_str().unwrap_or("")) else{return ToolOutcome::err("路线网址无效。");};
        if url.origin()!=start.origin(){return ToolOutcome::err("路线导航会改变站点或连接协议，未执行操作。");}
        let mut navigation=super::execute(sid,"browser_navigate",&steps[0]).await;
        if !navigation.ok{return navigation;}
        let opened=navigation.data["url"].as_str().unwrap_or("");
        if web_url(opened).is_none_or(|u|u.origin()!=start.origin())||opened!=super::current_url(sid){
            return ToolOutcome::err("跳转后未能确认原站点，已停止后续操作。");
        }
        if rest.is_empty(){navigation.data["completed_steps"]=json!(1);return navigation;}
    }
    let mut out=super::execute(sid,"browser_batch",&json!({"actions":rest,"then":"snapshot_diff"})).await;
    let done=out.data["completed_steps"].as_u64().unwrap_or_default() as usize+first_nav;
    if !out.data.is_object(){out.data=json!({});}
    out.data["completed_steps"]=json!(done);
    out.data["total_steps"]=json!(steps.len());
    if done!=steps.len() && out.ok {return ToolOutcome::err("路线执行回执不完整，请先核对页面。");}
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_routes_never_drop_targets_and_only_allow_initial_navigation(){
        assert_eq!(host_of("https://ExAmPle.com:443/qa"),"example.com");
        assert_eq!(host_of("localhost:8080"),"localhost:8080");
        assert_eq!(host_of("https://user@example.com"),"");
        assert_eq!(host_of("file:///test"),"");
        for step in [
            json!({"action":"fill","fields":[{"ref":"ref_5","selector":"#q","value":"a"}]}),
            json!({"action":"click","selector":"#q","ref":"ref_1"}),
            json!({"action":"type","selector":"input[name=otp]","text":"验证码"}),
            json!({"action":"wait_text","selector":"#q"}),
            json!({"action":"press","keys":[]}),
            json!({"action":"assert_url","url":"https://example.com/?%61ccess_token=abc"}),
            json!({"action":"navigate","url":"https://example.com@other.invalid/a"}),
            json!({"action":"type","selector":"#q"}),
            json!({"action":"click","selector":"#go","count":2}),
            json!({"action":"scroll","direction":"other"}),
        ]{
            assert!(!replayable(&json!([step]),"example.com"),"{step}");
        }
        let nav=json!({"action":"navigate","url":"https://example.com/reports"});
        let wait=json!({"action":"wait_click","text":"报表"});
        assert!(replayable(&json!([nav,wait]),"example.com"));
        assert!(!replayable(&json!([wait,nav]),"example.com"));
    }
    #[test]
    fn replay_rejects_different_sites_and_nested_secret_fields(){
        assert!(!site_safe(&[json!({"action":"navigate","url":"https://notexample.com"})],"example.com"));
        assert!(sanitize_steps(Some(&json!([{"action":"fill","fields":[{"selector":"#password","value":"test"}]}]))).is_empty());
        assert!(site_safe(&[json!({"action":"wait_click","text":"报表"})],"example.com"));
    }
    #[test]
    fn sanitize_steps_keeps_safe_actions_and_drops_secrets() {
        let raw = json!([
            {"action": "navigate", "url": "https://example.com"},
            {"action": "evaluate", "script": "alert(1)"},
            {"action": "type", "selector": "input[type=password]", "text": "hunter2"},
            {"action": "type", "selector": "#q", "text": "报表", "submit": true, "secret_token": "abc"},
            {"action": "click", "selector": "button.submit"}
        ]);
        let clean = sanitize_steps(Some(&raw));
        assert_eq!(clean.len(), 3);
        assert_eq!(clean[0]["action"], "navigate");
        assert_eq!(clean[1]["action"], "type");
        assert!(clean[1].get("secret_token").is_none());
        assert_eq!(clean[2]["action"], "click");
    }
}
