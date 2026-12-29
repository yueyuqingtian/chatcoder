//! plan-ui08-1 / plan-r0108-13：内置浏览器 AI 工具集，1:1 复刻老版 orchestration/tools/browser.py + driver.py。
//! 统一通过 `browser_bridge` 下发原语给桌面端内置浏览器宿主；未启用开关或宿主未连接时诚实报错。
use crate::{
    agent_tools_fs::{ToolOutcome, pick_str},
    global,
    store::*,
};
use std::time::Duration;

// plan-r0108-4 / plan-r0108-12：进一步收敛浏览器稳态等待预算，加快连续交互。
const SETTLE_CLICK: u64 = 260;
const SETTLE_KEYS: u64 = 150;
const SETTLE_HOVER: u64 = 120;
const SETTLE_TEXT: u64 = 120;
const SETTLE_BATCH_MID: u64 = 40;

pub fn is_browser_readonly(name: &str) -> bool {
    matches!(
        name,
        "browser_snapshot"
            | "browser_get_text"
            | "browser_screenshot"
            | "browser_logs"
            | "browser_downloads"
            | "browser_tabs"
            | "browser_wait"
    )
}

pub fn is_browser_tool(name: &str) -> bool {
    is_browser_readonly(name)
        || matches!(
            name,
            "browser_navigate"
                | "browser_scroll"
                | "browser_hover"
                | "browser_recipe"
                | "browser_click"
                | "browser_type"
                | "browser_press"
                | "browser_drag"
                | "browser_fill"
                | "browser_clipboard"
                | "browser_evaluate"
                | "browser_batch"
        )
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum BrowserAccess { Observe, Interact, Invalid }

/// Match the action that the host will actually perform, not the schema name.
pub(crate) fn access(name: &str, args: &V) -> BrowserAccess {
    use BrowserAccess::*;
    let Some(fields) = args.as_object() else { return Invalid; };
    let action = args["action"].as_str().unwrap_or("").trim().to_ascii_lowercase();
    let valid_text = |key: &str| fields.get(key).and_then(V::as_str).is_some_and(|v| !v.trim().is_empty());
    match name {
        "browser_tabs" => match action.as_str() {
            "list" if fields.len() == 1 => Observe,
            "new" if fields.keys().all(|k| matches!(k.as_str(), "action" | "url"))
                && fields.get("url").is_none_or(V::is_string) => Interact,
            "select" if fields.len() == 2 && valid_text("tab_id") => Interact,
            "close" if fields.len() == 1 || (fields.len() == 2 && valid_text("tab_id")) => Interact,
            _ => Invalid,
        },
        // Both operations write: recall updates reuse counters on a hit.
        "browser_recipe" if matches!(action.as_str(), "recall" | "save" | "replay") => Interact,
        "browser_recipe" => Invalid,
        "browser_snapshot" if fields.contains_key("tab_id") => {
            if valid_text("tab_id") { Interact } else { Invalid }
        }
        "browser_screenshot" if fields.contains_key("url") => {
            if valid_text("url") { Interact } else { Invalid }
        }
        "browser_screenshot" if flag(&args["full_page"]) => Interact,
        "browser_logs" => match fields.get("clear") {
            None | Some(V::Bool(false)) => Observe,
            Some(value) if flag(value) => Interact,
            _ => Invalid,
        },
        _ if is_browser_readonly(name) => Observe,
        _ if is_browser_tool(name) => Interact,
        _ => Invalid,
    }
}

#[path = "browser_tools_schema.rs"]
mod schema_def;
#[path = "browser_tools_fmt.rs"]
mod fmt_helper;
#[path = "browser_recipe_tool.rs"]
mod recipe_tool;
#[path="browser_tools_batch.rs"]
mod batch;
#[path = "browser_tools_state.rs"]
mod state;

pub(crate) use state::current_url;

use fmt_helper::{click_no_change_hint, clip, events_lines, flag, normalize_url, settle_lines, target_args, type_result_line};
use state::{
    STATES, T_CAPTURE, T_DEFAULT, T_INPUT, T_KIT, T_NAV, attach_shot, call_host,
    current_tab_identity, kit, lookup_cf, new_browser_action_id, normalize_keys, remember_shot,
    resolve_target, store_cf_items_bound,
};

pub fn schemas(readonly: bool) -> Vec<V> {
    let mut schemas = schema_def::schemas(readonly);
    if readonly {
        schemas.retain(|t| t["function"]["name"].as_str().is_some_and(is_browser_readonly));
        for tool in &mut schemas {
            let name = tool["function"]["name"].as_str().unwrap_or("").to_owned();
            match name.as_str() {
                "browser_tabs" => tool["function"]["description"] = json!("只列出当前内置浏览器标签，不新建、切换或关闭。"),
                "browser_screenshot" => tool["function"]["description"] = json!("只截当前内置浏览器视口或元素，不导航或截取整页。"),
                _ => {}
            }
            let params = &mut tool["function"]["parameters"];
            match name.as_str() {
                "browser_tabs" => *params = json!({"type":"object","required":["action"],
                    "additionalProperties":false,"properties":{"action":{"type":"string","enum":["list"]}}}),
                "browser_snapshot" | "browser_screenshot" | "browser_logs" => {
                    if let Some(props) = params["properties"].as_object_mut() {
                        for key in match name.as_str() {
                            "browser_snapshot" => &["tab_id"][..],
                            "browser_screenshot" => &["url","full_page"][..],
                            _ => &["clear"][..],
                        } { props.remove(*key); }
                    }
                }
                _ => {}
            }
        }
    }
    schemas
}

pub async fn execute_with_db(db: &Db, sid: i64, name: &str, args: &V) -> ToolOutcome {
    if name == "browser_recipe" {
        return recipe_tool::execute(db, sid, &current_url(sid), args).await;
    }
    let mut out = execute(sid, name, args).await;
    if name=="browser_batch"&&global::desktop_recipe_enabled()&&batch::suggest(sid,args,&out){
        out.output.push_str("\n本站已连续完成相同流程。可用 browser_recipe(action=\"save\") 保存不含账号、凭据或临时引用的步骤。");
    }
    // plan-r0108-9：打开站点后轻查是否存在可执行配方，提醒模型优先零模型 replay。
    if name == "browser_navigate" && out.ok && global::desktop_recipe_enabled() {
        let cur = out.data["url"].as_str().unwrap_or("").to_owned();
        let host = recipe_tool::host_of(&cur);
        if !host.is_empty()
            && let Ok(Some((intent, step_n))) = db.run(true, move |c| {
                let all = rows(
                    c,
                    "SELECT app_name,intent,coalesce(steps,'[]') AS steps FROM desktop_recipes WHERE lower(trim(scope))='browser' ORDER BY usage_count DESC, coalesce(updated_at,created_at) DESC, id LIMIT 60",
                    [],
                )?;
                for r in all {
                    let app = r["app_name"].as_str().unwrap_or("").trim().to_ascii_lowercase();
                    if app.is_empty() || app!=host {
                        continue;
                    }
                    let raw_steps = r["steps"].as_str().unwrap_or("[]");
                    if let Ok(value) = serde_json::from_str::<V>(raw_steps)
                        && recipe_tool::replayable(&value,&host) && let Some(arr)=value.as_array()
                    {
                        return Ok(Some((r["intent"].as_str().unwrap_or("").to_owned(), arr.len())));
                    }
                }
                Ok(None)
            }).await
        {
            out.output.push_str(&format!(
                "\n💡 检测到当前站点已有可回放配方「{intent}」（{step_n} 步），可直接调用 browser_recipe(action=\"replay\", intent=\"{intent}\") 零模型极速完成。"
            ));
        }
    }
    out
}

pub async fn execute(sid: i64, name: &str, args: &V) -> ToolOutcome {
    if !global::browser_enabled() {
        return ToolOutcome::err("浏览器工具当前未启用。可在「设置 → 电脑操控 → 内置浏览器」中开启。");
    }
    match run_inner(sid, name, args).await {
        Ok(o) => o,
        Err(e) => ToolOutcome::err(e),
    }
}

async fn run_inner(sid: i64, name: &str, args: &V) -> std::result::Result<ToolOutcome, String> {
    if matches!(name,"browser_click"|"browser_type"|"browser_hover"|"browser_press")&&batch::supports("target_input"){
        return batch::input(sid,name,args).await;
    }
    match name {
        "browser_navigate" => {
            let action = args["action"].as_str().unwrap_or("").trim().to_ascii_lowercase();
            let mut payload = json!({
                "wait": args["wait_until"].as_str().unwrap_or("domcontentloaded"),
                "timeout_ms": 30000
            });
            if let Some(t) = pick_str(args, &["tab_id"]) {
                payload["tab"] = json!(t);
            }
            if matches!(action.as_str(), "back" | "forward" | "reload") {
                payload["action"] = json!(action);
                payload["label"] = json!(match action.as_str() {
                    "back" => "后退",
                    "forward" => "前进",
                    _ => "刷新页面",
                });
            } else {
                let url = normalize_url(args["url"].as_str().unwrap_or(""));
                if url.is_empty() {
                    return Err("url 不能为空（或传 action=back/forward/reload）".into());
                }
                payload["url"] = json!(url);
                payload["label"] = json!(format!("打开 {}", clip(&url, 60)));
                if flag(&args["new_tab"]) {
                    payload["new_tab"] = json!(true);
                }
            }
            let fused=batch::supports("nav_digest");
            payload["include_digest"]=json!(fused);
            let resp = call_host(sid, "nav", payload, T_NAV).await?;
            let mut lines = vec![
                format!("已打开：{} — {}", clip(resp["title"].as_str().unwrap_or("(无标题)"), 60), resp["url"].as_str().unwrap_or("")),
                format!("标签：{}", resp["tab"].as_str().unwrap_or("")),
            ];
            let digest=if fused{Ok(resp["digest"].clone())}else{kit(sid,"digest",json!({"max_chars":1000}),"").await};
            if let Ok(digest)=digest {
                if let Some(t) = digest["text"].as_str().filter(|s| !s.is_empty()) {
                    lines.push(format!("页面摘要：{}", clip(t, 500)));
                }
                if let Some(snap) = digest["snapshot"].as_str().filter(|s| !s.is_empty()) {
                    lines.push(format!("视口内的可交互元素：\n{snap}"));
                }
            }
            lines.extend(events_lines(&resp));
            Ok(ToolOutcome::ok(lines.join("\n"), json!({"url": resp["url"], "title": resp["title"], "tab": resp["tab"]})))
        }
        "browser_tabs" => {
            let action = args["action"].as_str().unwrap_or("").trim().to_ascii_lowercase();
            let tab_id = pick_str(args, &["tab_id"]);
            match action.as_str() {
                "new" => {
                    let mut p = json!({"activate": true, "label": "新建标签"});
                    if let Some(u) = pick_str(args, &["url"]) {
                        p["url"] = json!(normalize_url(u));
                    }
                    let resp = call_host(sid, "tabs.open", p, T_NAV).await?;
                    Ok(ToolOutcome::ok(format!("已新建标签 {}。", resp["tab"].as_str().unwrap_or("")), resp))
                }
                "select" => {
                    let Some(t) = tab_id else { return Err("select 需要 tab_id".into()); };
                    let resp = call_host(sid, "tabs.select", json!({"tab": t}), T_DEFAULT).await?;
                    Ok(ToolOutcome::ok(format!("已切换到标签 {t}。"), resp))
                }
                "close" => {
                    let target = tab_id.map(str::to_owned).or_else(|| STATES.lock().unwrap().get(&sid).and_then(|s| s.tab.clone()));
                    let Some(t) = target else { return Err("close 需要 tab_id".into()); };
                    let resp = call_host(sid, "tabs.close", json!({"tab": t}), T_DEFAULT).await?;
                    if let Some(st) = STATES.lock().unwrap().get_mut(&sid)
                        && st.tab.as_deref() == Some(t.as_str())
                    {
                        st.tab = None;
                    }
                    Ok(ToolOutcome::ok(format!("已关闭标签 {t}。"), resp))
                }
                "list" => {
                    let resp = call_host(sid, "tabs.list", json!({}), T_DEFAULT).await?;
                    let tabs = resp["tabs"].as_array().cloned().unwrap_or_default();
                    if tabs.is_empty() {
                        return Ok(ToolOutcome::ok("当前没有打开的标签。用 browser_navigate 打开网页。", resp));
                    }
                    let mut lines = vec![if resp["visible"] == true {
                        "浏览器标签（右侧面板当前可见）：".to_owned()
                    } else {
                        "浏览器标签（右侧面板当前未显示，AI 仍可在后台操作）：".to_owned()
                    }];
                    for t in &tabs {
                        let owner = if t["owner"].as_str() == Some("user") { "用户标签" } else { "AI 标签" };
                        let active = if t["active"] == true { " · 当前活跃" } else { "" };
                        lines.push(format!(
                            "- {}（{}{}）：{} — {}",
                            t["id"].as_str().unwrap_or(""),
                            owner,
                            active,
                            clip(t["title"].as_str().unwrap_or("(无标题)"), 50),
                            t["url"].as_str().unwrap_or("(空白页)")
                        ));
                    }
                    Ok(ToolOutcome::ok(lines.join("\n"), resp))
                }
                _ => Err("标签操作必须显式指定 list/new/select/close".into()),
            }
        }
        "browser_snapshot" => {
            if let Some(t) = pick_str(args, &["tab_id"]) {
                let _ = call_host(sid, "tabs.select", json!({"tab": t}), T_DEFAULT).await?;
            }
            let max_chars = args["max_chars"].as_i64().unwrap_or(12000).clamp(200, 40000);
            let mut a = json!({"filter": args["filter"].as_str().unwrap_or("interactive"), "max_chars": max_chars});
            if let Some(r) = pick_str(args, &["ref"]) { a["ref"] = json!(r); }
            if let Some(q) = pick_str(args, &["query"]) { a["query"] = json!(q); }
            if flag(&args["viewport_only"]) { a["viewport_only"] = json!(true); }
            if batch::supports("observe_fused"){
                a["snapshot_diff"]=json!(flag(&args["snapshot_diff"]));
                let resp=call_host(sid,"observeAll",json!({"snapshot":a,"screenshot":flag(&args["screenshot"])}),T_KIT).await?;
                return batch::observation(sid,&resp);
            }
            batch::legacy_observation(sid,args,a).await
        }
        "browser_get_text" => {
            let max_chars = args["max_chars"].as_i64().unwrap_or(8000).clamp(200, 40000);
            let mut a = target_args(args);
            a["max_chars"] = json!(max_chars);
            let v = kit(sid, "text", a, "读取页面正文").await?;
            let head = format!(
                "{}正文（{} 字）— {}",
                v["label"].as_str().unwrap_or("页面"),
                v["total"].as_i64().unwrap_or(0),
                v["url"].as_str().unwrap_or("")
            );
            let body = v["text"].as_str().unwrap_or("（没有可读文本）");
            Ok(ToolOutcome::ok(format!("{head}\n\n{body}"), json!({"url": v["url"], "title": v["title"]})))
        }
        "browser_screenshot" => {
            if let Some(u) = pick_str(args, &["url"]) {
                let _ = Box::pin(run_inner(sid, "browser_navigate", &json!({"url": u}))).await?;
            }
            let mut payload = json!({"max_side": 1280, "quality": 66, "label": "截图"});
            let target = target_args(args);
            let mut kind = "viewport";
            if !target.as_object().is_some_and(|m| m.is_empty()) {
                let info = kit(sid, "resolve", target, "定位截图区域").await?;
                let r = &info["rect"];
                payload["clip"] = json!({
                    "x": (r["x"].as_f64().unwrap_or(0.0) - 8.0).max(0.0),
                    "y": (r["y"].as_f64().unwrap_or(0.0) - 8.0).max(0.0),
                    "width": (r["width"].as_f64().unwrap_or(1.0) + 16.0).max(1.0),
                    "height": (r["height"].as_f64().unwrap_or(1.0) + 16.0).max(1.0),
                });
                kind = "element";
            } else if flag(&args["full_page"]) {
                payload["full_page"] = json!(true);
                payload["label"] = json!("整页截图");
                kind = "full";
            } else if flag(&args["marks"]) {
                payload["marks"] = json!(true);
            }
            let resp = call_host(sid, "capture", payload, T_CAPTURE).await?;
            let b64 = resp["base64"].as_str().unwrap_or("");
            if b64.is_empty() {
                return Err("截图失败：没有拿到图像数据".into());
            }
            let host_mode = resp["mode"].as_str().unwrap_or("");
            if kind == "full" && matches!(host_mode, "full" | "viewport") {
                kind = if host_mode == "full" { "full" } else { "viewport" };
            }
            let mime = resp["mime"].as_str().unwrap_or("image/jpeg");
            remember_shot(sid, resp["tab"].as_str().unwrap_or(""), &resp, kind);
            let w = resp["width"].as_i64().unwrap_or(0);
            let h = resp["height"].as_i64().unwrap_or(0);
            let mut lines = vec![
                format!("截图完成：{} — {}", clip(resp["title"].as_str().unwrap_or(""), 60), resp["url"].as_str().unwrap_or("")),
                format!("图片 {w}×{h}（{kind}）"),
            ];
            if let Some(marks) = resp["marks"].as_array() {
                for m in marks {
                    lines.push(format!("  [{}] {}", m["n"], m["label"].as_str().unwrap_or("")));
                }
            }
            lines.extend(events_lines(&resp));
            Ok(ToolOutcome::ok(
                lines.join("\n"),
                json!({
                    "url": resp["url"], "title": resp["title"], "width": w, "height": h,
                    "base64": b64, "mime_type": mime,
                    "filename": if mime.contains("png") { "browser-shot.png" } else { "browser-shot.jpg" }
                }),
            ))
        }
        "browser_click" => {
            let info = resolve_target(sid, args, "点击").await?;
            let force = flag(&args["force"]);
            if let Some(cov) = info["covered_by"].as_str().filter(|s| !s.is_empty())
                && !force
            {
                return Err(format!("{} 被 {cov} 遮挡；确认后可传 force=true", info["label"].as_str().unwrap_or("目标")));
            }
            let count = args["click_count"].as_i64().unwrap_or(1).clamp(1, 3);
            let button = args["button"].as_str().unwrap_or("left");
            let mods = args["modifiers"].as_array().cloned().unwrap_or_default();
            let is_cf = info["is_cf"] == true;
            let action = if info["covered_by"].is_string() && info["ref"].is_string() && !is_cf { "activate" } else { "click" };
            let is_mid = flag(&args["_batch_mid"]);
            // plan-r0108-9：DOM 优先快路径——常规点击默认不回传截图，仅在显式 screenshot=true、跨域 iframe、报错或无变化时附紧凑图。
            let want_shot = !is_mid && (args["screenshot"].as_bool().unwrap_or(false) || is_cf);
            let action_id = new_browser_action_id("click");
            let mut payload = json!({
                "action": action, "ref": if is_cf { V::Null } else { info["ref"].clone() },
                "action_id": action_id,
                "via_cdp": is_cf, "x": info["x"], "y": info["y"],
                "button": button, "count": count, "modifiers": mods,
                "label": format!("点击{}", info["label"].as_str().unwrap_or("")),
                "rect": info["rect"], "on_dialog": args["on_dialog"].as_str().unwrap_or("accept"),
                "settle_ms": if is_mid { SETTLE_BATCH_MID } else { SETTLE_CLICK },
                "shot": want_shot,
                "shot_on_idle": !is_mid
            });
            if is_cf {
                if let Some(t) = info["expected_tab"].as_str().filter(|s| !s.is_empty()) {
                    payload["expected_tab"] = json!(t);
                }
                if let Some(n) = info["expected_nav_seq"].as_u64().filter(|&v| v > 0) {
                    payload["expected_nav_seq"] = json!(n);
                }
            }
            let resp = call_host(sid, "mouse", payload, T_INPUT).await?;
            let mut lines = vec![format!("已点击 {}", info["label"].as_str().unwrap_or("目标"))];
            lines.extend(settle_lines(&resp));
            if let Some(hint) = click_no_change_hint(&resp, flag(&args["_batch_mid"])) {
                lines.push(hint);
            }
            lines.extend(events_lines(&resp));
            Ok(attach_shot(sid, &resp, ToolOutcome::ok(lines.join("\n"), json!({"url": resp["url"]}))))
        }
        "browser_type" => {
            let text = args["text"].as_str().unwrap_or("");
            let clear = if args.get("clear").is_some() {
                flag(&args["clear"])
            } else if args.get("clear_before").is_some() {
                flag(&args["clear_before"])
            } else {
                true
            };
            let submit = flag(&args["submit"]) || flag(&args["press_enter"]);
            let target = target_args(args);
            let mut info = V::Null;
            if let Some(r) = target["ref"].as_str().filter(|s| s.starts_with("cf_")) {
                let Some(hit) = lookup_cf(sid, r) else {
                    return Err(format!("{r} 已失效（页面已导航/切换标签或过期），请重新执行 browser_snapshot"));
                };
                info = json!({
                    "x": hit.x, "y": hit.y, "rect": hit.rect,
                    "expected_tab": hit.tab, "expected_nav_seq": hit.nav_seq
                });
            } else if !target.as_object().is_some_and(|m| m.is_empty()) {
                let mut f_args = target;
                f_args["clear"] = json!(false);
                // plan-r0108-14：仅滚入并读取坐标，避免先 JS click 再 CDP click 双击导致 Vue/ElementUI 搜索框下拉开合失焦。
                f_args["click"] = json!(false);
                info = kit(sid, "focus", f_args, "聚焦输入框").await?;
            }
            // plan-r0108-3：单次往返内由 CDP 完成点击聚焦 + 清空 + 真实键入 + 可选回车/失焦，触发搜索下拉浮窗并省去多余往返。
            let settle_ms = if flag(&args["_batch_mid"]) {
                SETTLE_BATCH_MID
            } else if submit {
                SETTLE_CLICK
            } else {
                SETTLE_TEXT
            };
            let is_mid = flag(&args["_batch_mid"]);
            let do_blur = flag(&args["blur"]);
            let action_id = new_browser_action_id("type");
            let mut text_payload = json!({
                "action_id": action_id,
                "text": text, "clear": clear, "submit": submit, "blur": do_blur,
                "key_events": flag(&args["key_events"]),
                "x": info["x"], "y": info["y"],
                "label": format!("输入「{}」", clip(text, 24)),
                "rect": info["rect"], "settle_ms": settle_ms,
                "shot": !is_mid && args["screenshot"].as_bool().unwrap_or(false),
                "shot_on_idle": submit && !is_mid
            });
            if let Some(t) = info["expected_tab"].as_str().filter(|s| !s.is_empty()) {
                text_payload["expected_tab"] = json!(t);
            }
            if let Some(n) = info["expected_nav_seq"].as_u64().filter(|&v| v > 0) {
                text_payload["expected_nav_seq"] = json!(n);
            }
            let resp = call_host(sid, "text", text_payload, T_INPUT).await?;
            let mut lines = vec![type_result_line(text, submit, do_blur, &resp)];
            if resp["value_mismatch"] == true {
                lines.push("⚠️ 输入后回读值与预期不符（可能未完全清空、触发了格式化或焦点偏移），请重新快照确认。".into());
            }
            lines.extend(settle_lines(&resp));
            lines.extend(events_lines(&resp));
            Ok(attach_shot(sid, &resp, ToolOutcome::ok(lines.join("\n"), json!({"url": resp["url"]}))))
        }
        "browser_press" => {
            let keys = normalize_keys(args["keys"].as_str().unwrap_or(""));
            if keys.is_empty() {
                return Err("keys 不能为空".into());
            }
            if let Some(r) = pick_str(args, &["ref"]) {
                let _ = kit(sid, "focus", json!({"ref": r, "clear": false}), "聚焦目标").await?;
            }
            let repeat = args["repeat"].as_i64().unwrap_or(1).clamp(1, 50);
            let is_mid = flag(&args["_batch_mid"]);
            let resp = call_host(
                sid,
                "keys",
                json!({
                    "keys": keys, "repeat": repeat, "label": format!("按键 {}", keys.join(" ")),
                    "on_dialog": args["on_dialog"].as_str().unwrap_or("accept"),
                    "settle_ms": if is_mid { SETTLE_BATCH_MID } else { SETTLE_KEYS },
                    "shot": !is_mid && args["screenshot"].as_bool().unwrap_or(false),
                    "shot_on_idle": !is_mid
                }),
                T_INPUT,
            )
            .await?;
            let mut lines = vec![format!("已按键 {}", keys.join(" "))];
            lines.extend(settle_lines(&resp));
            lines.extend(events_lines(&resp));
            Ok(attach_shot(sid, &resp, ToolOutcome::ok(lines.join("\n"), json!({"url": resp["url"]}))))
        }
        "browser_scroll" => {
            let to = args["to"].as_str().unwrap_or("");
            let dir = args["direction"].as_str().unwrap_or("");
            let target = target_args(args);
            let cf_hit = target["ref"]
                .as_str()
                .filter(|s| s.starts_with("cf_"))
                .and_then(|r| lookup_cf(sid, r));
            if cf_hit.is_none()
                && (!to.is_empty() || (!target.as_object().is_some_and(|m| m.is_empty()) && dir.is_empty()))
            {
                let mut a = target;
                if !to.is_empty() { a["to"] = json!(to); }
                let v = kit(sid, "scrollTo", a, "滚动页面").await?;
                return Ok(ToolOutcome::ok(format!("已滚动至 {}", v["position"].as_str().unwrap_or(to)), v));
            }
            let d = if dir.is_empty() { "down" } else { dir };
            let raw_amt = args["amount"].as_f64().unwrap_or(0.8);
            let px = if raw_amt.abs() <= 10.0 { raw_amt * 560.0 } else { raw_amt };
            let (dx, dy) = match d {
                "up" => (0.0, -px),
                "left" => (-px, 0.0),
                "right" => (px, 0.0),
                _ => (0.0, px),
            };
            let (x, y, rect) = if let Some(hit) = cf_hit {
                (hit.x, hit.y, hit.rect)
            } else {
                let pos = kit(sid, "scrollPos", json!({}), "").await.unwrap_or(json!({}));
                (pos["cx"].as_f64().unwrap_or(400.0), pos["cy"].as_f64().unwrap_or(300.0), None)
            };
            let mut req = json!({"action":"wheel","x":x,"y":y,"dx":dx,"dy":dy,"label":"滚动页面"});
            if let Some(r) = rect {
                req["rect"] = r;
            }
            let resp = call_host(sid, "mouse", req, T_INPUT).await?;
            Ok(ToolOutcome::ok(format!("已向 {d} 滚动 {}px", px.round() as i64), resp))
        }
        "browser_hover" => {
            let info = resolve_target(sid, args, "悬停").await?;
            let resp = call_host(
                sid,
                "mouse",
                json!({"action":"move","ref":info["ref"],"x":info["x"],"y":info["y"],"rect":info["rect"],"label":"悬停元素","settle_ms":SETTLE_HOVER,"shot":flag(&args["screenshot"])}),
                T_INPUT,
            )
            .await?;
            let mut lines = vec![format!("已悬停在 {}", info["label"].as_str().unwrap_or("元素"))];
            lines.extend(settle_lines(&resp));
            Ok(attach_shot(sid, &resp.clone(), ToolOutcome::ok(lines.join("\n"), resp)))
        }
        "browser_drag" => {
            let from_args = json!({"ref": args["from_ref"], "selector": args["from_selector"], "x": args["from_x"], "y": args["from_y"]});
            let to_args = json!({"ref": args["to_ref"], "selector": args["to_selector"], "x": args["to_x"], "y": args["to_y"]});
            let from = resolve_target(sid, &from_args, "拖拽起点").await?;
            let to = resolve_target(sid, &to_args, "拖拽终点").await?;
            let resp = call_host(
                sid,
                "mouse",
                json!({"action":"drag","x":from["x"],"y":from["y"],"to_x":to["x"],"to_y":to["y"],"label":"拖拽元素","settle_ms":SETTLE_CLICK}),
                T_INPUT,
            )
            .await?;
            let mut lines = vec!["已完成拖拽".into()];
            lines.extend(settle_lines(&resp));
            Ok(ToolOutcome::ok(lines.join("\n"), resp))
        }
        "browser_fill" => {
            let raw_fields = if let Some(arr) = args["fields"].as_array() {
                arr.clone()
            } else {
                let mut f = target_args(args);
                f["value"] = args["value"].clone();
                vec![f]
            };
            // plan-r0108-13：跨域 iframe cf_N 字段走 CDP text 原语并透传 rect 高亮框，主文档字段走 kit.fill。
            let mut dom_fields = Vec::new();
            let mut cf_done = 0usize;
            for f in raw_fields {
                if let Some(r) = f["ref"].as_str().filter(|s| s.starts_with("cf_")) {
                    let Some(hit) = lookup_cf(sid, r) else {
                        return Err(format!("{r} 已失效（页面已导航/切换标签或过期），请重新执行 browser_snapshot"));
                    };
                    let val = f["value"].as_str().unwrap_or("");
                    let _ = call_host(
                        sid,
                        "text",
                        json!({
                            "action_id": new_browser_action_id("fill"),
                            "expected_tab": hit.tab,
                            "expected_nav_seq": hit.nav_seq,
                            "text": val, "clear": true, "submit": false,
                            "x": hit.x, "y": hit.y, "rect": hit.rect,
                            "label": format!("填写「{}」", clip(val, 24)),
                            "settle_ms": SETTLE_TEXT,
                        }),
                        T_INPUT,
                    )
                    .await?;
                    cf_done += 1;
                } else {
                    dom_fields.push(f);
                }
            }
            let do_blur = flag(&args["blur"]);
            let v = if !dom_fields.is_empty() {
                kit(sid, "fill", json!({"fields": dom_fields, "blur": do_blur}), "填写表单").await?
            } else {
                json!({"filled": cf_done})
            };
            Ok(ToolOutcome::ok(format!("已填写表单：{}", serde_json::to_string(&v).unwrap_or_default()), v))
        }
        "browser_clipboard" => {
            let act = args["action"].as_str().unwrap_or("copy");
            let system = flag(&args["system"]);
            match act {
                "select_all" => {
                    let v = kit(sid, "selectAll", target_args(args), "全选文字").await?;
                    Ok(ToolOutcome::ok("已全选", v))
                }
                "copy" | "cut" => {
                    let fn_name = if act == "cut" { "cut" } else { "selection" };
                    let v = kit(sid, fn_name, target_args(args), "读取选区").await?;
                    let txt = v["text"].as_str().unwrap_or("");
                    if system && !txt.is_empty() {
                        let _ = call_host(sid, "clipboard", json!({"action":"write","text":txt}), T_DEFAULT).await;
                    }
                    Ok(ToolOutcome::ok(format!("已{act}（{} 字）", txt.chars().count()), json!({"text": txt})))
                }
                "paste" => {
                    let text = if let Some(t) = args["text"].as_str() {
                        t.to_owned()
                    } else if system {
                        call_host(sid, "clipboard", json!({"action":"read"}), T_DEFAULT)
                            .await?["text"]
                            .as_str()
                            .unwrap_or("")
                            .to_owned()
                    } else {
                        String::new()
                    };
                    let mut a = target_args(args);
                    a["text"] = json!(text);
                    let v = kit(sid, "paste", a, "粘贴文字").await?;
                    Ok(ToolOutcome::ok(format!("已粘贴 {} 字", text.chars().count()), v))
                }
                _ => Err("action 必须是 copy/cut/paste/select_all".into()),
            }
        }
        "browser_wait" => {
            if let Some(ms) = args["ms"].as_u64() {
                let capped = ms.min(30_000);
                tokio::time::sleep(Duration::from_millis(capped)).await;
                return Ok(ToolOutcome::ok(format!("已等待 {capped}ms"), json!({"ms": capped})));
            }
            let v = kit(sid, "wait", args.clone(), "等待页面条件").await?;
            Ok(ToolOutcome::ok(
                if v["met"] == true { format!("条件已满足（等待 {}ms）", v["waited"]) } else { format!("等待超时（{}ms）", v["waited"]) },
                v,
            ))
        }
        "browser_evaluate" => {
            let Some(script) = pick_str(args, &["script"]) else { return Err("缺少 script 参数".into()); };
            let resp = call_host(sid, "eval", json!({"script": script, "label": "执行页面脚本"}), T_KIT).await?;
            Ok(ToolOutcome::ok(serde_json::to_string_pretty(&resp["value"]).unwrap_or_default(), resp))
        }
        "browser_logs" => {
            if let Some(req_id) = pick_str(args, &["request_id"]) {
                let resp = call_host(sid, "net_body", json!({"request_id": req_id}), T_DEFAULT).await?;
                let body = resp["body"].as_str().unwrap_or("").to_owned();
                return Ok(ToolOutcome::ok(body, resp));
            }
            let resp = call_host(
                sid,
                "logs",
                json!({
                    "kind": args["kind"].as_str().unwrap_or("console"),
                    "only_errors": flag(&args["only_errors"]),
                    "pattern": args["pattern"].as_str().unwrap_or(""),
                    "limit": args["limit"].as_i64().unwrap_or(50).clamp(1, 300),
                    "clear": flag(&args["clear"])
                }),
                T_DEFAULT,
            )
            .await?;
            Ok(ToolOutcome::ok(serde_json::to_string_pretty(&resp).unwrap_or_default(), resp))
        }
        "browser_downloads" => {
            let wait_ms = args["wait_ms"].as_u64().unwrap_or(0).min(120_000);
            let limit = args["limit"].as_u64().unwrap_or(10).clamp(1, 50);
            let resp = call_host(
                sid,
                "downloads",
                json!({"wait_ms": wait_ms, "limit": limit}),
                T_DEFAULT + Duration::from_millis(wait_ms),
            )
            .await?;
            Ok(ToolOutcome::ok(serde_json::to_string_pretty(&resp).unwrap_or_default(), resp))
        }
        "browser_batch"=>batch::execute(sid,args).await,
        _ => Err(format!("未知浏览器工具：{name}")),
    }
}
