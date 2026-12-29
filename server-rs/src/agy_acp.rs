//! plan-ui08-1 Antigravity ACP v1 客户端：支持实时思考、工具 diff、计划、子代理与单次权限审批。
use super::{CliProc, apply_usage};
use crate::{
    external_member_lifecycle::ChildSlot,
    global,
    prefix::list,
    roles,
    room_live::Active,
    room_resources::BoundResources,
    store::*,
    supervisor::Supervisor,
    textdiff,
};
use std::{path::Path, time::Duration};
use tokio::time::timeout;

enum AcpErr {
    Unsupported,
    Fatal(Fault),
}

fn pick_option_value(option: &V, targets: &[&str]) -> Option<V> {
    let mut choices = Vec::new();
    for entry in list(&option["options"]) {
        let nested = list(&entry["options"]);
        if nested.is_empty() {
            choices.push(entry);
        } else {
            choices.extend(nested.iter());
        }
    }
    for target in targets {
        if target.is_empty() {
            continue;
        }
        for field in ["value", "name"] {
            for entry in &choices {
                if let Some(s) = entry[field].as_str()
                    && s.eq_ignore_ascii_case(target)
                {
                    return entry.get("value").cloned();
                }
            }
        }
    }
    None
}

struct Client {
    proc: CliProc,
    seq: u64,
    session_id: Option<String>,
    prompt_caps: V,
}

impl Client {
    async fn handle_notification(
        &mut self,
        active: &Active,
        slot: usize,
        event: &V,
        active_turn: bool,
    ) -> Result<()> {
        if event.get("id").is_some() {
            let mut reply = json!({"jsonrpc":"2.0","id":event["id"]});
            let params = &event["params"];
            if event["method"] == "session/request_permission" {
                let mut outcome = json!({"outcome":"cancelled"});
                let mut allow_once = None;
                let mut reject_once = None;
                for opt in list(&params["options"]) {
                    match opt["kind"].as_str() {
                        Some("allow_once") => allow_once = opt.get("optionId").cloned(),
                        Some("reject_once") => reject_once = opt.get("optionId").cloned(),
                        _ => {}
                    }
                }
                if active_turn && allow_once.is_some() {
                    let call = &params["toolCall"];
                    let label = call["title"].as_str().unwrap_or("工具操作");
                    let detail = json!({"args": if !call["rawInput"].is_null() { &call["rawInput"] } else { call }});
                    // 界面只问本次授权（allow_once / reject_once），绝不映射为永久允许。
                    let ok = active.ask_permission(slot,"antigravity", label, detail).await.unwrap_or(false);
                    if let Some(option_id) = if ok { allow_once } else { reject_once } {
                        outcome = json!({"outcome":"selected","optionId":option_id});
                    }
                }
                reply["result"] = json!({"outcome": outcome});
            } else {
                reply["error"] = json!({"code":-32601,"message":"暂不支持此交互"});
            }
            let _ = self.proc.write_json(&reply).await;
            return Ok(());
        }
        if event["method"] == "session/update" && active_turn {
            let data = &event["params"];
            let update = &data["update"];
            let kind = update["sessionUpdate"].as_str().unwrap_or("");
            if kind == "subagent_update" {
                apply_subagent(active, slot, update);
            } else if matches!(kind, "agent_thought_chunk" | "agent_message_chunk") {
                let content = &update["content"];
                if content["type"] == "text"
                    && let Some(t) = content["text"].as_str().filter(|s| !s.is_empty())
                {
                    let ev = if kind == "agent_thought_chunk" {
                        "thinking.delta"
                    } else {
                        "token.delta"
                    };
                    active.update(ev, &json!({"agent_id": slot, "delta": t}));
                }
            } else if matches!(kind, "tool_call" | "tool_call_update") {
                apply_tool(active, slot, update);
            } else if kind == "plan" {
                let raw = if update["entries"].is_array() {
                    &update["entries"]
                } else {
                    &update["steps"]
                };
                if raw.is_array() {
                    active.progress(|snap| {
                        if let Some(j) = snap["jobs"].as_array_mut().and_then(|a| a.get_mut(slot)) {
                            j["plan"] = raw.clone();
                        }
                    });
                }
            } else if kind == "usage_update" {
                active.progress(|snap| {
                    if let Some(j) = snap["jobs"].as_array_mut().and_then(|a| a.get_mut(slot)) {
                        if let Some(used) = update["used"].as_i64() { j["input"] = json!(used); }
                        if let Some(size) = update["size"].as_i64() { j["window"] = json!(size); }
                    }
                });
            }
            if let Some(u) = update["_meta"]["antigravity"]["turnUsage"]
                .as_object()
                .or_else(|| update["_meta"]["antigravity"]["usage"].as_object())
                .or_else(|| update["usage"].as_object())
            {
                apply_usage(active, slot, &V::Object(u.clone()), true);
            }
        }
        Ok(())
    }

    async fn request(
        &mut self,
        active: &Active,
        slot: usize,
        method: &str,
        mut params: V,
    ) -> std::result::Result<V, AcpErr> {
        self.seq += 1;
        let id = self.seq;
        let active_turn = method == "session/prompt";
        if let Some(sid) = &self.session_id
            && let Some(obj) = params.as_object_mut()
        {
            obj.insert("sessionId".into(), json!(sid));
        }
        self.proc
            .write_json(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .await
            .map_err(AcpErr::Fatal)?;
        loop {
            let ev = self.proc.read_json().await.map_err(AcpErr::Fatal)?;
            if ev.get("method").is_some() {
                let _ = self.handle_notification(active, slot, &ev, active_turn).await;
                continue;
            }
            if ev["id"] != id {
                continue;
            }
            if !ev["error"].is_null() {
                let code = ev["error"]["code"].as_i64().unwrap_or(0);
                if !active_turn && matches!(code, -32601 | -32602) {
                    return Err(AcpErr::Unsupported);
                }
                if code == -32002 {
                    return Err(AcpErr::Fatal(fail(
                        409,
                        "未找到原 Antigravity 会话，请核对账号或重置该成员上下文",
                    )));
                }
                let msg = ev["error"]["message"].as_str().unwrap_or("Antigravity 执行失败");
                return Err(AcpErr::Fatal(fail(502, msg)));
            }
            return Ok(ev["result"].clone());
        }
    }

    async fn configure(&mut self, active: &Active, slot: usize, session: &V, spec: &V) -> std::result::Result<(), AcpErr> {
        let mut options: std::collections::HashMap<String, V> = list(&session["configOptions"])
            .iter()
            .filter_map(|o| o["id"].as_str().map(|id| (id.to_owned(), o.clone())))
            .collect();
        let select = |opts: &std::collections::HashMap<String, V>, key: &str, targets: &[&str]| -> std::result::Result<(V, bool), AcpErr> {
            let opt = opts.get(key).ok_or(AcpErr::Unsupported)?;
            let value = pick_option_value(opt, targets).ok_or(AcpErr::Unsupported)?;
            let changed = opt["currentValue"] != value;
            Ok((value, changed))
        };
        let model = spec["model"].as_str().unwrap_or("");
        let variant = spec["variant"].as_str().unwrap_or("");
        let name = spec["name"].as_str().unwrap_or("");
        let (chosen, need_set) = select(&options, "model", &[model, variant, name])?;
        if need_set {
            let res = self.request(active, slot, "session/set_config_option", json!({"configId":"model","value":chosen})).await?;
            if res["configOptions"].is_array() {
                options = list(&res["configOptions"])
                    .iter()
                    .filter_map(|o| o["id"].as_str().map(|id| (id.to_owned(), o.clone())))
                    .collect();
            }
        }
        let effort = spec["effort"].as_str().unwrap_or("");
        if !effort.is_empty() && (options.contains_key("thought_level") || chosen != variant || variant == model) {
            let extra = if effort == "xhigh" { "extra" } else { "" };
            let (ev, e_changed) = select(&options, "thought_level", &[effort, extra, variant])?;
            if e_changed {
                let _ = self.request(active, slot, "session/set_config_option", json!({"configId":"thought_level","value":ev})).await?;
            }
        }
        let mode = if spec["member_id"].is_string(){"plan".to_owned()}else{global::collab_limits().agy_mode};
        if options.contains_key("mode") {
            let (mv, m_changed) = select(&options, "mode", &[&mode])?;
            if m_changed {
                let _ = self.request(active, slot, "session/set_config_option", json!({"configId":"mode","value":mv})).await?;
            }
        } else {
            let modes = &session["modes"];
            if !list(&modes["availableModes"]).iter().any(|m| m["id"] == mode) {
                return Err(AcpErr::Unsupported);
            }
            if modes["currentModeId"] != mode {
                let _ = self.request(active, slot, "session/set_mode", json!({"modeId": mode})).await?;
            }
        }
        Ok(())
    }
}

fn apply_subagent(active: &Active, slot: usize, update: &V) {
    let Some(child_id) = update["sessionId"].as_str().filter(|s| !s.trim().is_empty()) else {
        return;
    };
    active.progress(|snap| {
        let Some(j) = snap["jobs"].as_array_mut().and_then(|a| a.get_mut(slot)) else { return };
        if !j["subagents"].is_array() { j["subagents"] = json!([]); }
        let arr = j["subagents"].as_array_mut().unwrap();
        let entry = if let Some(item) = arr.iter_mut().find(|v| v["id"] == child_id) {
            item
        } else {
            if arr.len() >= 128 { return; }
            arr.push(json!({"id": child_id, "title": "", "state": "unknown", "source": "acp"}));
            arr.last_mut().unwrap()
        };
        if let Some(t) = update["title"].as_str() { entry["title"] = json!(t.chars().take(120).collect::<String>()); }
        if let Some(d) = update["description"].as_str() { entry["description"] = json!(d.chars().take(1000).collect::<String>()); }
        if let Some(st) = update["state"]["state"].as_str() {
            entry["state"] = json!(if matches!(st, "idle" | "running" | "requires_action") { st } else { "unknown" });
            if st == "idle" {
                entry["ended"] = json!(roles::stamp());
            } else if matches!(st, "running" | "requires_action") {
                entry.as_object_mut().unwrap().remove("ended");
                if entry["started"].is_null() { entry["started"] = json!(roles::stamp()); }
            }
        }
    });
}

fn apply_tool(active: &Active, slot: usize, update: &V) {
    let Some(key) = update["toolCallId"].as_str().filter(|s| !s.is_empty()) else { return };
    let status = update["status"].as_str().unwrap_or("");
    let done = matches!(status, "completed" | "failed" | "cancelled");
    let failed = matches!(status, "failed" | "cancelled");
    let mut kind = match update["kind"].as_str() {
        Some("read") => "read",
        Some("edit" | "delete" | "move") => "write",
        Some("search") => "search",
        Some("execute") => "command",
        Some("fetch") => "web",
        _ => "",
    };
    let mut diffs = Vec::new();
    let mut outputs = Vec::new();
    let mut paths = Vec::new();
    for item in list(&update["content"]) {
        if item["type"] == "diff"
            && let Some(p) = item["path"].as_str().filter(|s| !s.is_empty())
        {
            paths.push(p.to_owned());
            kind = "write";
            let before = item["oldText"].as_str().unwrap_or("");
            let after = item["newText"].as_str().unwrap_or("");
            if before.len() + after.len() <= 100_000 && diffs.len() < 10
                && let Ok(u) = textdiff::unified(p, before, after)
            {
                diffs.push(u.chars().take(8_000).collect::<String>());
            }
        } else if item["type"] == "content"
            && item["content"]["type"] == "text"
            && let Some(t) = item["content"]["text"].as_str().filter(|s| !s.is_empty())
        {
            outputs.push(t.to_owned());
        }
    }
    let title = update["title"].as_str().or_else(|| update["name"].as_str()).unwrap_or("工具");
    let out_val = if !outputs.is_empty() {
        json!(outputs.join("\n"))
    } else {
        update["rawOutput"].clone()
    };
    let diff_str = diffs.join("\n\n");
    active.update(if done{"tool.result"}else{"tool.call"},&json!({
        "agent_id":slot,"call_key":key,"tool":title,"kind":kind,"args":update["rawInput"],
        "output":out_val,"files":if paths.is_empty(){None}else{Some(&paths)},"path":paths.first(),
        "diff":diff_str,"ok":!failed,"returncode":update["rawOutput"]["exitCode"],
        "change_stat":update["change_stat"],"duration_ms":update["durationMs"]
    }));
}

/// 返回 Ok(Some(ctx)) 表示 ACP 成功执行；Ok(None) 表示提交前不支持 ACP 可回退 stream-json。
pub(super) async fn try_run(
    active: &Active,
    slot: usize,
    spec: &V,
    cwd: &Path,
    prompt: &str,
    ctx: &mut Option<String>,
    resources: Option<&BoundResources>,
    host: &Supervisor,
    child_slot: Option<ChildSlot>,
) -> Result<Option<Option<String>>> {
    if prompt.trim_start().starts_with('/') {
        return Ok(None);
    }
    let mut cfg = global::collab_limits();
    if spec["member_id"].is_string(){
        cfg.agy_skip_permissions=false;cfg.agy_sandbox=true;cfg.agy_mode="plan".into();
    }
    let mut args = vec!["acp".to_owned()];
    if let Some(bundle) = resources {
        for dir in bundle.upload_dirs() {
            args.push("--add-dir".into());
            args.push(dir);
        }
    }
    if cfg.agy_skip_permissions {
        args.push("--dangerously-skip-permissions".into());
    }
    if cfg.agy_sandbox {
        args.push("--sandbox".into());
    }
    let proc = CliProc::spawn(&args, cwd, child_slot)?;
    let mut client = Client {
        proc,
        seq: 0,
        session_id: ctx.clone(),
        prompt_caps: json!({}),
    };
    let prep = timeout(Duration::from_secs(10), async {
        let hello = client
            .request(
                active,
                slot,
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {"subagents": {}},
                    "clientInfo": {"name": "chatcoder", "version": "1.0"}
                }),
            )
            .await?;
        if hello["protocolVersion"] != 1 {
            return Err(AcpErr::Unsupported);
        }
        client.prompt_caps = hello["agentCapabilities"]["promptCapabilities"].clone();
        let method = if client.session_id.is_some() {
            let caps = &hello["agentCapabilities"]["sessionCapabilities"];
            if caps["resume"].is_null() {
                return Err(AcpErr::Unsupported);
            }
            "session/resume"
        } else {
            "session/new"
        };
        let mcp_caps = &hello["agentCapabilities"]["mcpCapabilities"];
        let mut servers = Vec::new();
        if let Some(bundle) = resources {
            for (alias, kind, url) in bundle.external_mcp_for("antigravity") {
                if mcp_caps[&kind] != true {
                    return Err(AcpErr::Fatal(fail(
                        409,
                        format!("当前 Antigravity 未声明支持 {} MCP，请取消引用", kind.to_ascii_uppercase()),
                    )));
                }
                servers.push(json!({"name": alias, "type": kind, "url": url, "headers": []}));
            }
        }
        let session = client
            .request(
                active,
                slot,
                method,
                json!({"cwd": crate::files::plain(cwd), "mcpServers": servers}),
            )
            .await?;
        let sid = session["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| client.session_id.clone())
            .ok_or(AcpErr::Unsupported)?;
        if let Some(expected) = &client.session_id
            && expected != &sid
        {
            return Err(AcpErr::Fatal(fail(409, "Antigravity 未恢复原会话，已停止以避免重复消耗")));
        }
        client.session_id = Some(sid);
        client.configure(active, slot, &session, spec).await?;
        Ok(())
    })
    .await;

    match prep {
        Ok(Ok(())) => {}
        Ok(Err(AcpErr::Unsupported)) | Err(_) => {
            client.proc.kill_tree().await;
            return Ok(None);
        }
        Ok(Err(AcpErr::Fatal(err))) => {
            client.proc.kill_tree().await;
            return Err(err);
        }
    }

    *ctx = client.session_id.clone();
    active.progress(|snap| {
        if let Some(j) = snap["jobs"].as_array_mut().and_then(|a| a.get_mut(slot)) {
            j["transport"] = json!("acp");
            j["context_id"] = json!(client.session_id);
        }
    });
    active.set_slot_state(slot, "running", "处理中");
    let blocks = match resources {
        Some(bundle) => bundle.agy_prompt_blocks(prompt, &client.prompt_caps),
        None => vec![json!({"type":"text","text":prompt})],
    };
    let cancel_msg = json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":client.session_id}});
    let mut stop = active.running();
    let mut closing = host.subscribe();
    let close_wait = async { let _ = closing.wait_for(|v| *v).await; };
    let res = tokio::select! {
        biased;
        _ = stop.changed() => {
            let _ = client.proc.write_json(&cancel_msg).await;
            Ok(None)
        }
        _ = close_wait => {
            let _ = client.proc.write_json(&cancel_msg).await;
            Ok(None)
        }
        r = client.request(active, slot, "session/prompt", json!({"prompt": blocks})) => match r {
            Ok(result) => {
                if let Some(u) = result["_meta"]["antigravity"]["turnUsage"]
                    .as_object()
                    .or_else(|| result["usage"].as_object())
                {
                    apply_usage(active, slot, &V::Object(u.clone()), true);
                }
                if result["stopReason"] != "end_turn" {
                    let reason = result["stopReason"].as_str().unwrap_or("已中断");
                    Err(fail(502, format!("Antigravity 未完成：{reason}")))
                } else {
                    Ok(ctx.clone())
                }
            }
            Err(AcpErr::Fatal(e)) => Err(e),
            Err(AcpErr::Unsupported) => Err(fail(502, "Antigravity ACP 执行失败")),
        }
    };
    client.proc.kill_tree().await;
    res.map(Some)
}
