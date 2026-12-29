//! plan-r0108-2 / plan-r0108-6 / plan-r0108-13 / plan-r0108-14：全模型兼容准视频流电脑操控工具集入口。
//! 包含工具 Schema 声明（含 desktop_zoom 独立坐标系与 wait_click 异步下拉选择）、工具分类、摘要与主调度执行器。
#[path = "desktop_tools_batch.rs"]
mod batch;
#[path = "desktop_tools_observe.rs"]
mod observe;
#[path = "desktop_tools_ops.rs"]
mod ops;
#[path = "desktop_tools_state.rs"]
mod state;
#[path = "desktop_uia_diff.rs"]
mod uia;
#[cfg(test)]
use uia::parse_elements_clamped;
#[cfg(test)]
#[path = "desktop_tools_tests.rs"]
mod tests;

pub use state::set_active_model;

use crate::{
    App,
    agent_tools::ToolContext,
    agent_tools_fs::{ToolOutcome, pick_str},
    store::*,
};
use observe::*;
use ops::*;
use state::*;
use std::time::Duration;

pub fn is_desktop_readonly(name: &str) -> bool {
    // plan-r0108-13：desktop_zoom 为只读高清局部截图，与 desktop_observe 同属只读观察原语。
    matches!(name, "desktop_observe" | "desktop_zoom")
}

pub fn is_desktop_tool(name: &str) -> bool {
    matches!(
        name,
        "desktop_observe"
            | "desktop_zoom"
            | "desktop_click"
            | "desktop_type"
            | "desktop_keys"
            | "desktop_scroll"
            | "desktop_drag"
            | "desktop_launch"
            | "desktop_batch"
            | "desktop_watch_click"
    )
}

// plan-core4-1228：只在已获授权的新操控轮次第一次使用内核时交还输入。普通对话不能清除别处的物理接管。
async fn begin_desktop_turn(sid: i64, tid: i64) -> Result<()> {
    if DESKTOP_STATE
        .lock()
        .ok()
        .and_then(|m| m.get(&sid).and_then(|s| s.active_turn))
        == Some(tid)
    {
        return Ok(());
    }
    let status = super::pipe(
        &json!({"op":"stream_clear_override"}),
        Duration::from_secs(2),
    )
    .await?;
    if status["userTookOver"] == true || status["cancelled"] == true {
        return Err(fail(409, "桌面已被接管，未开始操作"));
    }
    if let Ok(mut map) = DESKTOP_STATE.lock() {
        let state = map.entry(sid).or_default();
        state.active_turn = Some(tid);
        state.last_click_pt = None;
        state.consecutive_no_change = 0;
        state.elems.clear();
        state.elem_range = (0, 0);
        state.zoom_shot = None;
    }
    Ok(())
}

pub fn schemas() -> Vec<V> {
    let batch_step_props = json!({
        "op":{"type":"string","enum":["click","wait_click","type","keys","scroll","drag","wait","focus","launch"]},
        "element":{"type":"string"},
        "x":{"type":"integer"},"y":{"type":"integer"},
        "x1":{"type":"integer"},"y1":{"type":"integer"},"x2":{"type":"integer"},"y2":{"type":"integer"},
        "coord_space":{"type":"string","enum":["physical","image","norm1000","zoom"]},
        "expect":{"type":"string","description":"点击前核对控件名或关联标签"},
        "assert_window":{"type":"boolean","description":"默认 true，步骤完成时同一窗口必须仍在前台"},
        "wait_change":{"type":"boolean","description":"继续前须看到稳定变化"},
        "wait_text":{"type":"string","description":"动作后等待并点击唯一匹配的下拉项"},
        "horizontal":{"type":"boolean"},"duration":{"type":"integer"},"repeat":{"type":"integer"},
        "button":{"type":"string"},"count":{"type":"integer"},
        "text":{"type":"string"},"clear_first":{"type":"boolean"},"trigger_search":{"type":"boolean"},
        "keys":{"type":"string"},
        "timeout_ms":{"type":"integer"},"fallback_keys":{"type":"string"},"prefer_popup":{"type":"boolean"},
        "clicks":{"type":"integer"},"ms":{"type":"integer"},
        "handle":{"type":"integer"},"title":{"type":"string"},"keyword":{"type":"string"},
        "label":{"type":"string","description":"给用户看的一句话进度说明"}
    });
    vec![
        json!({"type":"function","function":{
            "name":"desktop_observe",
            "description":"高速观察当前电脑屏幕：单次返回带单调递增 eN 编号角标的截图（标明截图 out_w×out_h 尺寸与物理范围）+ 弹窗正文顶置提醒 + 可见窗口列表 + 可交互元素清单（含相邻标签与当前值）。",
            "parameters":{"type":"object","properties":{
                "handle":{"type":"integer","description":"可选，指定要读取控件树的窗口句柄，默认前台窗口"},
                "title":{"type":"string","description":"可选，按窗口标题关键词匹配目标窗口"},
                "include_elements":{"type":"boolean","description":"默认 true，返回单调递增 eN 可交互元素清单"},
                "max_dim":{"type":"integer","description":"截图最长边像素，默认 1280（detail=true 时默认 1600）"},
                "detail":{"type":"boolean","description":"设为 true 时返回高清截图（1600px）与局部变化 ROI 图，用于查看小字"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"desktop_zoom",
            "description":"围绕指定位置或元素裁切并放大局部区域（高清小图并叠加物理像素坐标标尺），返回放大图及物理裁剪范围 (cropX, cropY, cropW, cropH)。按放大图坐标点击必须传 coord_space=\"zoom\"，按整屏截图点击仍传 \"image\"，按标尺物理像素传 \"physical\"。",
            "parameters":{"type":"object","properties":{
                "element":{"type":"string","description":"可选：以指定元素编号（如 e3）中心作为放大中心"},
                "x":{"type":"integer","description":"放大中心 X 坐标（配合 coord_space 指定坐标系）"},
                "y":{"type":"integer","description":"放大中心 Y 坐标（配合 coord_space 指定坐标系）"},
                "coord_space":{"type":"string","enum":["image","norm1000","physical","zoom"],"description":"坐标空间：按整屏截图传 \"image\"，0-1000 归一化传 \"norm1000\"，物理像素传 \"physical\"，按当前局部放大图传 \"zoom\""},
                "radius":{"type":"integer","description":"物理裁剪半径像素（40..1000，默认 180）"},
                "max_dim":{"type":"integer","description":"放大图最长边像素（320..1600，默认 960）"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"desktop_click",
            "description":"点击桌面元素或坐标（优先用最新 eN 编号）。执行前自动做自窗硬护栏、点击前语义校验与画面突变拦截；支持一键点击+防丢字输入+wait_text 异步下拉点击，默认回传带红白十字落点标记的最新画面。",
            "parameters":{"type":"object","properties":{
                "element":{"type":"string","description":"优先：最新元素编号（如 e124）或元素/标签关键词"},
                "x":{"type":"integer","description":"兜底：点击 X 坐标（请配合 coord_space 显式声明坐标系）"},
                "y":{"type":"integer","description":"兜底：点击 Y 坐标（请配合 coord_space 显式声明坐标系）"},
                "coord_space":{"type":"string","enum":["physical","image","norm1000","zoom"],"description":"坐标空间：按整屏截图传 \"image\"，按最近一次 desktop_zoom 放大图传 \"zoom\"，0-1000 归一化传 \"norm1000\"，物理像素传 \"physical\""},
                "expect":{"type":"string","description":"可选：预期命中控件名称（点击前若实际命中明显不符则中止按下防误点）"},
                "button":{"type":"string","enum":["left","right","middle"],"description":"默认 left"},
                "count":{"type":"integer","description":"点击次数，2 表示双击，默认 1"},
                "handle":{"type":"integer"},
                "title":{"type":"string"},
                "focus_first":{"type":"boolean","description":"默认 true，目标不在前台时先激活"},
                "text":{"type":"string","description":"可选：点击后立即输入的文本（自动防丢字回读自愈）"},
                "clear_first":{"type":"boolean","description":"可选：输入前先 Ctrl+A + BackSpace 清空"},
                "trigger_search":{"type":"boolean","description":"可选：长文本粘贴后补发空格+退格触发远程搜索下拉事件"},
                "keys":{"type":"string","description":"可选：动作后立即发送的按键，如 ENTER"},
                "wait_text":{"type":"string","description":"可选：点击/输入后内核级轮询等待并点击出现的下拉候选项文案"},
                "timeout_ms":{"type":"integer","description":"配合 wait_text 的最大等待毫秒数（300..5000，默认 1800）"},
                "fallback_keys":{"type":"string","description":"配合 wait_text 超时未命中时发送的兜底按键，如 \"DOWN ENTER\""},
                "then_observe":{"type":"boolean","description":"默认 true：动作稳定后直接回传最新画面与元素"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"desktop_type",
            "description":"向当前或指定前台窗口输入文本（自动防丢字回读自愈，>=20 字支持剪贴板备份还原粘贴），默认回传动作稳定后的最新画面。",
            "parameters":{"type":"object","required":["text"],"properties":{
                "text":{"type":"string"},
                "clear_first":{"type":"boolean"},
                "trigger_search":{"type":"boolean","description":"可选：粘贴后触发搜索框 input/keydown 事件"},
                "keys":{"type":"string","description":"输入后发送的按键，如 ENTER"},
                "handle":{"type":"integer"},
                "title":{"type":"string"},
                "focus_first":{"type":"boolean"},
                "then_observe":{"type":"boolean","description":"默认 true"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"desktop_keys",
            "description":"发送快捷键或按键序列（如 \"ctrl+c\"、\"alt+tab\"、\"DOWN DOWN ENTER\"），默认回传稳定后的最新画面。",
            "parameters":{"type":"object","required":["keys"],"properties":{
                "keys":{"type":"string"},
                "repeat":{"type":"integer","minimum":1,"maximum":20},
                "handle":{"type":"integer"},
                "title":{"type":"string"},
                "focus_first":{"type":"boolean"},
                "then_observe":{"type":"boolean","description":"默认 true"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"desktop_scroll",
            "description":"在指定坐标或屏幕中央滚动鼠标滚轮（clicks 正数向上、负数向下），默认回传最新画面。",
            "parameters":{"type":"object","required":["clicks"],"properties":{
                "clicks":{"type":"integer","minimum":-30,"maximum":30},
                "x":{"type":"integer"},
                "y":{"type":"integer"},
                "coord_space":{"type":"string","enum":["physical","image","norm1000","zoom"],"description":"坐标空间：\"image\" / \"zoom\" / \"norm1000\" / \"physical\""},
                "horizontal":{"type":"boolean"},
                "handle":{"type":"integer"},
                "title":{"type":"string"},
                "then_observe":{"type":"boolean","description":"默认 true"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"desktop_drag",
            "description":"从 (x1,y1) 拖拽到 (x2,y2)，默认回传最新画面。",
            "parameters":{"type":"object","required":["x1","y1","x2","y2"],"properties":{
                "x1":{"type":"integer"},"y1":{"type":"integer"},
                "x2":{"type":"integer"},"y2":{"type":"integer"},
                "coord_space":{"type":"string","enum":["physical","image","norm1000","zoom"],"description":"坐标空间：\"image\" / \"zoom\" / \"norm1000\" / \"physical\""},
                "duration":{"type":"integer","description":"拖拽毫秒数，默认 260"},
                "then_observe":{"type":"boolean","description":"默认 true"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"desktop_launch",
            "description":"查找或启动本机桌面应用程序（传 keyword 按名称匹配并启动，或 find_only=true 仅检索）。",
            "parameters":{"type":"object","required":["keyword"],"properties":{
                "keyword":{"type":"string"},
                "find_only":{"type":"boolean"}
            }}
        }}),
        batch::watch_schema(),
        json!({"type":"function","function":{
            "name":"desktop_batch",
            "description":"单次下发 1–12 步。窗口失焦、语音中断、物理接管、等待超时或断言失败即停止并报告已完成步数。跨窗先显式 focus，launch 仅可作首步。",
            "parameters":{"type":"object","required":["steps"],"properties":{
                "steps":{"type":"array","minItems":1,"maxItems":12,"items":{"type":"object","required":["op"],"properties":batch_step_props}},
                "then_observe":{"type":"boolean","description":"默认 true，批量结束后立即回传最新画面与元素"}
            }}
        }}),
    ]
}

pub fn tool_summary(name: &str, args: &V) -> String {
    match name {
        "desktop_observe" => "正在观察当前电脑屏幕与界面元素".into(),
        "desktop_zoom" => {
            if let Some(el) = pick_str(args, &["element"]) {
                format!("正在局部放大查看元素「{el}」周边细节")
            } else {
                format!(
                    "正在局部放大查看位置 ({}, {}) 周边细节",
                    args["x"].as_i64().unwrap_or(0),
                    args["y"].as_i64().unwrap_or(0)
                )
            }
        }
        "desktop_click" => {
            if let Some(el) = pick_str(args, &["element"]) {
                format!("正在点击界面元素「{el}」")
            } else {
                format!(
                    "正在点击屏幕位置 ({}, {})",
                    args["x"].as_i64().unwrap_or(0),
                    args["y"].as_i64().unwrap_or(0)
                )
            }
        }
        "desktop_wait_click" => format!(
            "正在等待并点击下拉候选项「{}」",
            args["text"].as_str().unwrap_or("")
        ),
        "desktop_type" => format!(
            "正在输入文本（{} 字）",
            args["text"].as_str().unwrap_or("").chars().count()
        ),
        "desktop_keys" => format!("正在发送快捷键 {}", args["keys"].as_str().unwrap_or("")),
        "desktop_scroll" => format!("正在滚动画面（{}）", args["clicks"].as_i64().unwrap_or(0)),
        "desktop_drag" => "正在执行桌面拖拽操作".into(),
        "desktop_launch" => format!("正在启动应用「{}」", args["keyword"].as_str().unwrap_or("")),
        "desktop_watch_click" => format!(
            "正在跟踪{}，最多点击 {} 次",
            if args["mode"] == "region" {
                "指定区域"
            } else {
                "同一控件"
            },
            args["max_clicks"].as_u64().unwrap_or(3)
        ),
        "desktop_batch" => format!(
            "正在连续执行 {} 步桌面操作",
            args["steps"].as_array().map_or(0, Vec::len)
        ),
        _ => "正在执行电脑操控".into(),
    }
}

pub async fn execute(app: &App, ctx: &ToolContext, name: &str, args: &V) -> ToolOutcome {
    if !super::enabled() || !crate::global::limits().desktop_controls {
        return ToolOutcome::err("电脑操控当前未启用，请在「设置 → 电脑操控」中开启。");
    }
    let Some(lease) = super::cancel::Lease::begin(ctx.sid, ctx.tid) else {
        return ToolOutcome::err("已有桌面操作进行中，未发送新动作");
    };
    if app.inputs.has_pending(ctx.sid, ctx.tid) || app.supervisor.is_closing() {
        return ToolOutcome::err("收到新的用户指示或服务正在退出，已停止操控");
    }
    lease
        .run(ctx.sid, ctx.tid, execute_inner(app, ctx, name, args))
        .await
}

async fn execute_inner(app: &App, ctx: &ToolContext, name: &str, args: &V) -> ToolOutcome {
    if let Err(e) = begin_desktop_turn(ctx.sid, ctx.tid).await {
        return ToolOutcome::err(e.1["message"].as_str().unwrap_or("无法取得桌面操作权"));
    }
    let summary = tool_summary(name, args);
    emit_overlay(app, ctx, "working", &summary, 1, 1);
    match name {
        "desktop_observe" => {
            let detail = args["detail"].as_bool().unwrap_or(false);
            match observe_rich(ctx.sid, args, last_frame_seq(ctx.sid), false, detail, true).await {
                Ok((text, data)) => {
                    emit_overlay(app, ctx, "working", "屏幕观察完成", 1, 1);
                    ToolOutcome::ok(text, data)
                }
                Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("屏幕观察失败")),
            }
        }
        "desktop_zoom" => match zoom_region(ctx.sid, args).await {
            Ok((text, data)) => {
                let rx = data["cropX"].as_i64().unwrap_or(0);
                let ry = data["cropY"].as_i64().unwrap_or(0);
                let rw = data["cropW"].as_i64().unwrap_or(0);
                let rh = data["cropH"].as_i64().unwrap_or(0);
                let tel = OverlayTelemetry {
                    cursor: Some((rx + rw / 2, ry + rh / 2, "AI · 放大查看", false)),
                    rect: Some((rx, ry, rw, rh)),
                };
                emit_overlay_with(app, ctx, "working", &summary, 1, 1, Some(&tel));
                ToolOutcome::ok(text, data)
            }
            Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("局部放大截图失败")),
        },
        "desktop_batch" | "desktop_watch_click" => {
            batch::execute(app, ctx, name, args, &summary).await
        }
        "desktop_click" if pick_str(args, &["wait_text"]).is_some() => {
            let mut step = args.clone();
            step["op"] = json!("click");
            let spec = json!({"steps":[step],"then_observe":args["then_observe"].as_bool().unwrap_or(true)});
            batch::execute(app, ctx, "desktop_batch", &spec, &summary).await
        }
        "desktop_launch" => batch::launch(args).await,
        _ => execute_single(app, ctx, name, args, &summary).await,
    }
}

async fn execute_single(
    app: &App,
    ctx: &ToolContext,
    name: &str,
    args: &V,
    summary: &str,
) -> ToolOutcome {
    let short = name.strip_prefix("desktop_").unwrap_or(name);
    let is_pointer = matches!(short, "click" | "drag" | "scroll");
    let is_mutating = matches!(short, "click" | "type" | "keys" | "scroll" | "drag");
    let want_obs = args["then_observe"].as_bool().unwrap_or(is_mutating);
    let (bx, by, bw, bh, target_y) = if is_pointer {
        target_box_for(ctx.sid, args)
    } else {
        (0, 0, 0, 0, None)
    };
    let tel = action_telemetry(ctx.sid, short, args);

    // plan-core4-1228：未派发和未知回执均明确交还给模型，不使用可能绕过窗口栅栏的旧通道。
    if is_mutating {
        match build_fused_act_req(ctx.sid, short, args, want_obs, bx, by, bw, bh) {
            Err(err_msg) => return ToolOutcome::err(err_msg),
            Ok(Some((act_req, label, intended, px, py))) => {
                clear_zoom(ctx.sid);
                let _lock = if is_pointer {
                    Some(ActionLockGuard::lock(
                        app,
                        ctx,
                        summary,
                        target_y,
                        1,
                        1,
                        Some(&tel),
                    ))
                } else {
                    emit_overlay_with(app, ctx, "working", summary, 1, 1, Some(&tel));
                    None
                };
                let action_id = act_req["actionId"].as_str().unwrap_or("").to_owned();
                let pipe_res =
                    crate::desktop_info::pipe_classified(&act_req, Duration::from_secs(14)).await;
                match pipe_res {
                    Err(crate::desktop_info::PipeCallErr::OutcomeUnknown(f)) => {
                        record_action(&action_id, short, ActionLedgerState::DispatchedUnknown);
                        let err_msg = f.1["message"]
                            .as_str()
                            .unwrap_or("桌面动作响应超时，结果未知");
                        return batch::failed(
                            format!(
                                "⚠️ {err_msg}（动作 ID: {action_id}）。为防重复点击/输入/提交，已禁止自动重放；请先调用 desktop_observe 核实实际画面状态。"
                            ),
                            json!({"outcome_unknown": true, "action_id": action_id, "aborted": true}),
                        );
                    }
                    Err(crate::desktop_info::PipeCallErr::RemoteError(f)) => {
                        record_action(&action_id, short, ActionLedgerState::Refused);
                        return ToolOutcome::err(
                            f.1["message"].as_str().unwrap_or("桌面操作被内核拒绝"),
                        );
                    }
                    Err(crate::desktop_info::PipeCallErr::NotDispatched(f)) => {
                        record_action(&action_id, short, ActionLedgerState::NotDispatched);
                        return ToolOutcome::err(
                            f.1["message"].as_str().unwrap_or("桌面动作未派发"),
                        );
                    }
                    Ok(res)
                        if res["userTookOver"] == true
                            || res["mutated"] == true
                            || res["action"].is_object() =>
                    {
                        if res["userTookOver"] == true && res["aborted"] == true {
                            record_action(&action_id, short, ActionLedgerState::NotDispatched);
                            emit_takeover_reply(app, ctx);
                            return batch::failed(
                                "⏸️ 检测到你移动了物理鼠标，已立即暂停电脑操控并交还控制权。请简短告知用户并等待指示。",
                                json!({"user_took_over": true}),
                            );
                        }
                        if res["mutated"] == true {
                            record_action(&action_id, short, ActionLedgerState::NotDispatched);
                            let pct = extract_guard_pct(&res["guard"]);
                            let mut warn = format!(
                                "⚠️ 点击前目标区域画面突变 {pct:.1}%（可能有弹窗/菜单突然遮挡），已安全中止盲点，请按最新画面重新确认。"
                            );
                            let mut data = json!({"mutated": true});
                            if res["observe"]["base64"]
                                .as_str()
                                .is_some_and(|s| !s.is_empty())
                            {
                                let (obs_text, mut obs_data) =
                                    format_observe_payload(ctx.sid, &res["observe"], true, false);
                                warn.push('\n');
                                warn.push_str(&obs_text);
                                obs_data["mutated"] = json!(true);
                                data = obs_data;
                            }
                            return batch::failed(warn, data);
                        }
                        let act = &res["action"];
                        let px = act["at"][0].as_i64().unwrap_or(px);
                        let py = act["at"][1].as_i64().unwrap_or(py);
                        if act["clicked"] == true {
                            record_click_pt(ctx.sid, px, py);
                        }
                        if let Some((mut abort_msg, mut abort_data)) =
                            format_abort_if_any(act, px, py)
                        {
                            record_action(
                                &action_id,
                                short,
                                if act["dispatched"] == true {
                                    ActionLedgerState::DispatchedUnknown
                                } else {
                                    ActionLedgerState::Refused
                                },
                            );
                            if want_obs
                                && res["observe"]["base64"]
                                    .as_str()
                                    .is_some_and(|s| !s.is_empty())
                            {
                                let (obs_text, mut obs_data) =
                                    format_observe_payload(ctx.sid, &res["observe"], true, false);
                                abort_msg.push('\n');
                                abort_msg.push_str(&obs_text);
                                if let Some(obj) = abort_data.as_object() {
                                    for (k, v) in obj {
                                        obs_data[k] = v.clone();
                                    }
                                }
                                abort_data = obs_data;
                            }
                            abort_data["action_id"] = json!(action_id);
                            if let Some(preview) = pick_str(act, &["pointPreview"]) {
                                abort_data["point_preview_base64"] = json!(preview);
                            }
                            return batch::failed(abort_msg, abort_data);
                        }
                        if res["actionState"] != "dispatched_ok"
                            || res["dispatched"] != true
                            || res["actionId"] != action_id
                            || res["settle"]["status"] == "cancelled"
                        {
                            record_action(&action_id, short, ActionLedgerState::DispatchedUnknown);
                            return batch::failed(
                                "桌面动作回执不完整或已中止，结果未知，禁止自动重放",
                                json!({"outcome_unknown":true,"action_id":action_id}),
                            );
                        }
                        record_action(&action_id, short, ActionLedgerState::Verified);
                        let verify_note = format_text_verify_note(act);
                        let mut msg = match short {
                            "click" => {
                                let hit = extract_hit_name(&act["hit"]);
                                let mismatch = if !intended.is_empty()
                                    && is_hit_mismatch(&intended, hit)
                                {
                                    format!(
                                        "\n⚠️ 实际命中「{hit}」与目标「{intended}」不符，可能窗口移位或被遮挡，请按最新画面重试。"
                                    )
                                } else {
                                    String::new()
                                };
                                let unverified_note = if act["hitVerified"] == false
                                    && !intended.is_empty()
                                    && hit.is_empty()
                                {
                                    "（命中控件无名，未语义复核）"
                                } else {
                                    ""
                                };
                                format!(
                                    "已点击 {}({px},{py}){}{}{}{}",
                                    if label.is_empty() {
                                        String::new()
                                    } else {
                                        format!("{label} ")
                                    },
                                    if hit.is_empty() {
                                        String::new()
                                    } else {
                                        format!(" · 命中「{hit}」")
                                    },
                                    unverified_note,
                                    verify_note,
                                    mismatch
                                )
                            }
                            "type" => format!("已{label}{verify_note}"),
                            _ => format!("已{label}"),
                        };
                        let mut data = json!({"ok": true, "action_id": action_id});
                        if res["settle"].is_object() {
                            let st = &res["settle"];
                            let took = st["userTookOver"] == true;
                            let no_new_frame =
                                st["noNewFrame"] == true || st["status"] == "no_new_frame";
                            let saw = st["sawChange"] == true;
                            let delta = st["maxDeltaPct"].as_f64().unwrap_or(0.0);
                            let elapsed = st["elapsedMs"].as_u64().unwrap_or(0);
                            if took {
                                msg.push_str("\n⏸️ 检测到你移动了物理鼠标，已立即暂停电脑操控。");
                                data["user_took_over"] = json!(true);
                            } else if no_new_frame {
                                msg.push_str(&format!("\n⚠️ 动作后未取得新帧（等待 {elapsed}ms），无法确认界面是否已稳定变化，请勿盲目重复操作。"));
                                data["no_new_frame"] = json!(true);
                            } else if matches!(short, "click" | "type" | "keys" | "drag") {
                                if let Some(warn) = update_no_change(ctx.sid, saw, delta) {
                                    msg.push('\n');
                                    msg.push_str(&warn);
                                    data["no_change"] = json!(true);
                                } else {
                                    msg.push_str(&format!(
                                        "（稳态 {elapsed}ms，变化 {delta:.1}%）"
                                    ));
                                }
                            }
                        }
                        if want_obs
                            && res["observe"]["base64"]
                                .as_str()
                                .is_some_and(|s| !s.is_empty())
                        {
                            let (obs_text, mut obs_data) =
                                format_observe_payload(ctx.sid, &res["observe"], true, false);
                            msg.push('\n');
                            msg.push_str(&obs_text);
                            for k in ["no_change", "no_new_frame", "user_took_over", "action_id"] {
                                if data.get(k).is_some() {
                                    obs_data[k] = data[k].clone();
                                }
                            }
                            data = obs_data;
                        }
                        if res["reprojected"] == true {
                            data["reprojected"] = json!(true);
                            msg.push_str("\n已按窗口平移量修正落点并核实控件名称。");
                        }
                        if data["user_took_over"] == true {
                            emit_takeover_reply(app, ctx);
                            return batch::failed(msg, data);
                        }
                        return ToolOutcome::ok(msg, data);
                    }
                    Ok(_) => {
                        record_action(&action_id, short, ActionLedgerState::DispatchedUnknown);
                        return batch::failed(
                            format!(
                                "⚠️ 融合动作回执格式异常（动作 ID: {action_id}），结果未知；已禁止自动重放，请先调用 desktop_observe 核实。"
                            ),
                            json!({"outcome_unknown": true, "action_id": action_id, "aborted": true}),
                        );
                    }
                }
            }
            Ok(None) => {}
        }
    }

    ToolOutcome::err("当前桌面动作暂不支持")
}
