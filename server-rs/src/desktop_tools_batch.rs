//! plan-core4-1228：Rust 只解析模型参数和当前会话的坐标。一次管道请求完成所有动作、断言和末帧观察。
use super::*;
use crate::desktop_info::{PipeCallErr, pipe_classified};

type Prepared<T> = std::result::Result<T, String>;

pub(super) fn watch_schema() -> V {
    json!({"type":"function","function":{
        "name":"desktop_watch_click",
        "description":"仅用于用户明确要求的重复、可逆操作。先观察窗口。control 复核同一控件后限次点击，region 等待指定窗口区域内唯一变化目标。焦点变化、接管或目标不确定立即停止，禁止用于支付、删除或授权。",
        "parameters":{"type":"object","required":["mode"],"properties":{
            "mode":{"type":"string","enum":["control","region"]},
            "element":{"type":"string","description":"控件模式优先用最新 eN"},
            "expect":{"type":"string","description":"控件名称，控件模式下坐标点击必填"},
            "handle":{"type":"integer"},"x":{"type":"integer"},"y":{"type":"integer"},
            "region":{"type":"array","minItems":4,"maxItems":4,"items":{"type":"integer"},"description":"[左,上,右,下]，限制在刚观察的目标窗口中"},
            "coord_space":{"type":"string","enum":["physical","image","norm1000","zoom"]},
            "max_clicks":{"type":"integer","minimum":1,"maximum":20,"default":3},
            "interval_ms":{"type":"integer","minimum":200,"maximum":2000,"default":250},
            "timeout_ms":{"type":"integer","minimum":250,"maximum":15000,"default":5000},
            "then_observe":{"type":"boolean","default":true}
        }}
    }})
}

fn bounded(a: &V, key: &str, min: i64, max: i64, default: i64) -> Prepared<i64> {
    let Some(v) = a.get(key) else {
        return Ok(default);
    };
    v.as_i64()
        .filter(|n| (min..=max).contains(n))
        .ok_or_else(|| format!("{key} 必须是 {min}–{max} 的整数"))
}

pub(super) fn attach_frame(sid: i64, req: &mut V) {
    let Ok(map) = DESKTOP_STATE.lock() else {
        return;
    };
    let Some(st) = map.get(&sid) else { return };
    if st.target_win_h == 0 || st.target_pid == 0 || st.target_start_ticks <= 0 {
        return;
    }
    let handle = req["handle"]
        .as_u64()
        .or_else(|| req["lockedHandle"].as_u64());
    if handle.is_some_and(|h| h != st.target_win_h)
        || (handle.is_none() && req["title"].is_string())
    {
        return;
    }
    req["handle"] = json!(st.target_win_h);
    req["lockedHandle"] = json!(st.target_win_h);
    req["expectedPid"] = json!(st.target_pid);
    req["expectedStartTicks"] = json!(st.target_start_ticks);
    if st.target_win_rect[2] > 0 && st.target_win_rect[3] > 0 {
        req["targetRect"] = json!(st.target_win_rect);
    }
    req["frameTsMs"] = json!(st.frame_ts_ms);
    req["sinceFrame"] = json!(st.last_frame_seq);
}

fn step(sid: i64, index: usize, args: &V, switched: bool) -> Prepared<V> {
    let kind = pick_str(args, &["op"]).ok_or("缺少动作名")?;
    let timeout = bounded(args, "timeout_ms", 300, 5000, 1800)?;
    let mut req = match kind {
        "click" | "keys" | "type" | "scroll" | "drag" => {
            let (x, y, w, h, _) = target_box_for(sid, args);
            let (mut req, ..) =
                build_fused_act_req(sid, kind, args, false, x, y, w, h)?.ok_or("未知输入动作")?;
            let obj = req.as_object_mut().ok_or("动作解析失败")?;
            for key in [
                "op",
                "actionId",
                "thenObserve",
                "observeFg",
                "maxDim",
                "quality",
                "includeElements",
                "marks",
                "filmstrip",
                "roi",
                "budget",
                "timeBudgetMs",
                "idBase",
                "streamSettle",
                "settle",
                "minMs",
                "stillMs",
                "noChangeMs",
                "timeoutMs",
                "focusFirst",
            ] {
                obj.remove(key);
            }
            req
        }
        "wait" => json!({"kind":"wait","ms":bounded(args,"ms",1,5000,300)?}),
        "wait_click" => {
            json!({"kind":"wait_click","text":pick_str(args,&["text"]).ok_or("缺少下拉候选文案")?, "timeoutMs":timeout})
        }
        "focus" => {
            let mut req = json!({"kind":"focus"});
            if let Some(h) = args["handle"].as_u64().filter(|h| *h > 0) {
                req["handle"] = json!(h);
            } else if let Some(t) = pick_str(args, &["title"]) {
                req["title"] = json!(t);
            } else {
                return Err("激活步骤须指定窗口".into());
            }
            req
        }
        "launch" if index == 0 => {
            json!({"kind":"launch","keyword":pick_str(args,&["keyword"]).ok_or("缺少应用名")?})
        }
        _ => return Err("不支持的动作，启动程序只能作为第一步".into()),
    };
    for key in ["wait_change", "assert_window", "prefer_popup"] {
        if args.get(key).is_some_and(|v| !v.is_boolean()) {
            return Err(format!("{key} 需要布尔值"));
        }
    }
    if switched {
        if args.get("element").is_some()
            || ((args.get("x").is_some() || args.get("x1").is_some())
                && args["coord_space"] != "physical")
        {
            return Err("跨窗后请重新观察，再使用新图坐标或元素编号".into());
        }
        let obj = req.as_object_mut().ok_or("动作无效")?;
        for k in [
            "lockedHandle",
            "expectedPid",
            "expectedStartTicks",
            "targetRect",
            "frameTsMs",
            "sinceFrame",
        ] {
            obj.remove(k);
        }
        if args.get("handle").is_none() {
            obj.remove("handle");
        }
    } else if !matches!(kind, "focus" | "launch") {
        if matches!(kind, "wait_click" | "wait") {
            if let Some(h) = args["handle"].as_u64().filter(|h| *h > 0) {
                req["handle"] = json!(h);
            }
            if let Some(t) = pick_str(args, &["title"]) {
                req["title"] = json!(t);
            }
        }
        attach_frame(sid, &mut req);
    }
    if let Some(text) = pick_str(args, &["wait_text"]) {
        if !matches!(kind, "click" | "type" | "keys") {
            return Err("wait_text 仅能在点击、输入或按键后使用".into());
        }
        req["waitText"] = json!(text);
        req["waitTimeoutMs"] = json!(timeout);
    }
    if kind == "wait_click" || req["waitText"].is_string() {
        req["preferPopup"] = json!(args["prefer_popup"].as_bool().unwrap_or(true));
        if let Some(keys) = pick_str(args, &["fallback_keys"]) {
            req["fallbackKeys"] = json!(keys);
        }
    }
    req["assertWindow"] = json!(args["assert_window"].as_bool().unwrap_or(true));
    if args["wait_change"] == true {
        req["waitChange"] = json!(true);
        req["changeTimeoutMs"] = json!(timeout);
    }
    Ok(req)
}

pub(super) fn prepare(sid: i64, watch: bool, args: &V) -> Prepared<V> {
    let op = if watch { "watch_click" } else { "batch" };
    let mut req = json!({
        "op":op, "actionId":new_action_id(op), "thenObserve":args["then_observe"].as_bool().unwrap_or(true),
        "idBase":alloc_id_base(sid),"quality":66, "maxDim":1280,"roi":true,"marks":true,"includeElements":true,
    });
    if !watch {
        let steps = args["steps"]
            .as_array()
            .filter(|v| (1..=12).contains(&v.len()))
            .ok_or("桌面批量操作必须提供 1–12 步")?;
        let mut parsed = Vec::with_capacity(steps.len());
        let mut switched = false;
        for (i, s) in steps.iter().enumerate() {
            let mut current =
                step(sid, i, s, switched).map_err(|err| format!("第 {} 步：{err}", i + 1))?;
            if current["kind"] == "wait_click" {
                if let Some(prev) = parsed.last().filter(|p: &&V| p["kind"] == "click") {
                    current["anchorX"] = prev["x"].clone();
                    current["anchorY"] = prev["y"].clone();
                } else if !switched && let Some((x, y)) = last_click_pt(sid) {
                    current["anchorX"] = json!(x);
                    current["anchorY"] = json!(y);
                }
            }
            switched |= matches!(current["kind"].as_str(), Some("focus" | "launch"));
            parsed.push(current);
        }
        req["steps"] = V::Array(parsed);
    } else {
        if let Some(h) = args["handle"].as_u64() {
            req["handle"] = json!(h);
        }
        attach_frame(sid, &mut req);
        if req["targetRect"].is_null() || !req["frameTsMs"].as_i64().is_some_and(|v| v > 0) {
            return Err("跟踪前请先调用 desktop_observe 核实窗口身份及边界".into());
        }
        req["mode"] = args["mode"].clone();
        req["maxClicks"] = json!(bounded(args, "max_clicks", 1, 20, 3)?);
        req["timeoutMs"] = json!(bounded(args, "timeout_ms", 250, 15000, 5000)?);
        req["intervalMs"] = json!(bounded(args, "interval_ms", 200, 2000, 250)?);
        match args["mode"].as_str() {
            Some("control") => {
                let (click, ..) = build_fused_act_req(sid, "click", args, false, 0, 0, 0, 0)?
                    .ok_or("缺少控件")?;
                if click["handle"] != req["handle"] || pick_str(&click, &["expectName"]).is_none() {
                    return Err("控件模式须提供同窗的具名控件，或坐标及 expect".into());
                }
                for key in ["x", "y", "expectName"] {
                    req[key] = click[key].clone();
                }
            }
            Some("region") => {
                let range = args["region"]
                    .as_array()
                    .filter(|r| r.len() == 4)
                    .ok_or("区域须为四个坐标")?;
                let mut coords = Vec::with_capacity(4);
                for pair in range.chunks_exact(2) {
                    let (x, y, _) = try_map_to_physical(
                        sid,
                        pair[0].as_i64().ok_or("横坐标无效")?,
                        pair[1].as_i64().ok_or("纵坐标无效")?,
                        args["coord_space"].as_str().unwrap_or("auto"),
                    )
                    .map_err(|e| e.1["message"].as_str().unwrap_or("区域越界").to_string())?;
                    coords.extend([x, y]);
                }
                let rect = &req["targetRect"];
                let (l, t) = (rect[0].as_i64().unwrap_or(0), rect[1].as_i64().unwrap_or(0));
                if coords[0] < l
                    || coords[1] < t
                    || coords[2] > l + rect[2].as_i64().unwrap_or(0)
                    || coords[3] > t + rect[3].as_i64().unwrap_or(0)
                    || coords[2] - coords[0] < 8
                    || coords[3] - coords[1] < 8
                {
                    return Err("跟踪区域越界或过小".into());
                }
                req["region"] = json!(coords);
                if let Some(expect) = pick_str(args, &["expect"]) {
                    req["expectName"] = json!(expect);
                }
            }
            _ => return Err("请选择 control 或 region 跟踪模式".into()),
        }
    }
    Ok(req)
}

pub(super) fn failed(message: impl Into<String>, data: V) -> ToolOutcome {
    let mut out = ToolOutcome::err(message);
    out.data = data;
    out.data["aborted"] = json!(true);
    out
}

fn unknown(id: &str, op: &str) -> ToolOutcome {
    record_action(id, op, ActionLedgerState::DispatchedUnknown);
    failed(
        format!("动作 {id} 的执行结果未知，禁止重放。请先重新观察并核对现场。"),
        json!({"action_id":id,"outcome_unknown":true}),
    )
}

pub(super) fn finish(sid: i64, req: &V, reply: &V) -> ToolOutcome {
    let id = req["actionId"].as_str().unwrap_or("");
    let op = req["op"].as_str().unwrap_or("");
    let total = req["maxClicks"]
        .as_u64()
        .unwrap_or_else(|| req["steps"].as_array().map_or(0, |s| s.len() as u64));
    let completed = reply["completed_steps"].as_u64().unwrap_or(u64::MAX);
    let steps = reply["steps"].as_array();
    if reply["actionId"] != id
        || reply["total_steps"] != total
        || completed > total
        || steps.is_none_or(|s| {
            s.len() > total as usize
                || s.len() < completed as usize
                || s.iter().enumerate().any(|(i, v)| {
                    let kind = if op == "watch_click" {
                        Some("click")
                    } else {
                        req["steps"][i]["kind"].as_str()
                    };
                    v["op"].as_str() != kind || v["ok"].as_bool() != Some(i < completed as usize)
                })
        })
    {
        return unknown(id, op);
    }
    let Some(reason) = reply["stopped_reason"].as_str() else {
        return unknown(id, op);
    };
    let ok = reply["aborted"] == false
        && completed == total
        && reason.is_empty()
        && reply["actionState"] == "completed"
        && reply["userTookOver"] != true
        && reply["cancelled"] != true;
    let (obs, mut data) = if reply["observe"]["base64"]
        .as_str()
        .is_some_and(|s| !s.is_empty())
    {
        format_observe_payload(sid, &reply["observe"], true, false)
    } else {
        (String::new(), json!({}))
    };
    for k in [
        "steps",
        "completed_steps",
        "total_steps",
        "stopped_reason",
        "dispatched",
        "cancelled",
    ] {
        data[k] = reply[k].clone();
    }
    data["action_id"] = json!(id);
    data["user_took_over"] = json!(reply["userTookOver"] == true);
    if let Some(preview) = pick_str(reply, &["pointPreview"]) {
        data["point_preview_base64"] = json!(preview);
    }
    if let Some(at) = reply["at"].as_array()
        && let (Some(x), Some(y)) = (
            at.first().and_then(V::as_i64),
            at.get(1).and_then(V::as_i64),
        )
    {
        record_click_pt(sid, x, y);
    }
    let unit = if op == "watch_click" {
        "次点击"
    } else {
        "步"
    };
    let mut message = format!("已完成 {completed}/{total} {unit}。");
    if !ok {
        message.push_str(if reason.is_empty() {
            "执行中止，请核对现场。"
        } else {
            reason
        });
        if reply["dispatched"] == true {
            message.push_str(" 已发送的动作不可自动重放。");
        }
    }
    if let Some(error) = pick_str(reply, &["observeError"]) {
        message.push_str(error);
        data["no_new_frame"] = json!(true);
    }
    if !obs.is_empty() {
        message.push('\n');
        message.push_str(&obs);
    }
    record_action(
        id,
        op,
        if ok {
            ActionLedgerState::Verified
        } else if reply["dispatched"] == true {
            ActionLedgerState::DispatchedUnknown
        } else {
            ActionLedgerState::Refused
        },
    );
    if ok {
        ToolOutcome::ok(message, data)
    } else {
        failed(message, data)
    }
}

pub(super) async fn execute(
    app: &App,
    ctx: &ToolContext,
    name: &str,
    args: &V,
    summary: &str,
) -> ToolOutcome {
    let watch = name == "desktop_watch_click";
    let req = match prepare(ctx.sid, watch, args) {
        Ok(req) => req,
        Err(e) => return ToolOutcome::err(e),
    };
    let total = req["steps"]
        .as_array()
        .map_or_else(|| req["maxClicks"].as_u64().unwrap_or(1) as usize, Vec::len);
    let id = req["actionId"].as_str().unwrap_or("");
    let op = req["op"].as_str().unwrap_or("");
    let _lock = ActionLockGuard::lock(app, ctx, summary, None, 1, total, None);
    clear_zoom(ctx.sid);
    let result = pipe_classified(&req, Duration::from_secs(if watch { 21 } else { 45 })).await;
    match result {
        Ok(reply) => {
            if reply["userTookOver"] == true {
                emit_takeover_reply(app, ctx);
            }
            finish(ctx.sid, &req, &reply)
        }
        Err(PipeCallErr::OutcomeUnknown(_)) => unknown(id, op),
        Err(PipeCallErr::NotDispatched(f)) => {
            record_action(id, op, ActionLedgerState::NotDispatched);
            ToolOutcome::err(f.1["message"].as_str().unwrap_or("批量操作未派发"))
        }
        Err(PipeCallErr::RemoteError(f)) => {
            record_action(id, op, ActionLedgerState::Refused);
            ToolOutcome::err(
                f.1["message"]
                    .as_str()
                    .unwrap_or("内核拒绝批量操作，请核对版本"),
            )
        }
    }
}

pub(super) async fn launch(args: &V) -> ToolOutcome {
    let Some(kw) = pick_str(args, &["keyword"]) else {
        return ToolOutcome::err("缺少应用名");
    };
    let find = args["find_only"] == true;
    let req = if find {
        json!({"op":"findapp","keyword":kw,"limit":8})
    } else {
        json!({"op":"startapp","keyword":kw,"timeout":8000})
    };
    match pipe_classified(&req, Duration::from_secs(12)).await {
        Ok(v) if find => ToolOutcome::ok(v.to_string(), v),
        Ok(v) if v["handle"].as_u64().is_some_and(|h| h > 0) => {
            ToolOutcome::ok(format!("已启动应用「{kw}」"), v)
        }
        Ok(_) => failed(
            "程序可能已启动，但没有确认目标窗口，请先观察，勿重复启动",
            json!({"outcome_unknown":true}),
        ),
        Err(PipeCallErr::OutcomeUnknown(_)) => unknown(&new_action_id("launch"), "launch"),
        Err(e) => ToolOutcome::err(
            e.failure_ref().1["message"]
                .as_str()
                .unwrap_or("无法启动应用"),
        ),
    }
}
