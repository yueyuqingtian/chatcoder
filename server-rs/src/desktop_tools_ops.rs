//! plan-r0108-13 / plan-r0108-14：电脑操控动作原语（单步动作、内核 wait_click 与单管道融合 op="act" 组装）。
use super::state::*;
use crate::{agent_tools_fs::pick_str, store::*};
use std::{
    collections::VecDeque,
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

/// plan-dkbw-1226：动作执行账本状态——只有明确未发送才允许重试，结果未知严禁自动重放。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ActionLedgerState {
    NotDispatched,
    DispatchedUnknown,
    Verified,
    Refused,
}

#[derive(Clone, Debug)]
struct ActionRecord {
    action_id: String,
    #[allow(dead_code)]
    op: String,
    state: ActionLedgerState,
}

static ACTION_SEQ: AtomicU64 = AtomicU64::new(1);
static ACTION_LEDGER: LazyLock<Mutex<VecDeque<ActionRecord>>> = LazyLock::new(Default::default);

pub(super) fn new_action_id(short: &str) -> String {
    let n = ACTION_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("act_{short}_{n}")
}

pub(super) fn record_action(action_id: &str, op: &str, state: ActionLedgerState) {
    if let Ok(mut q) = ACTION_LEDGER.lock() {
        if let Some(existing) = q.iter_mut().find(|r| r.action_id == action_id) {
            existing.state = state;
            return;
        }
        q.push_back(ActionRecord {
            action_id: action_id.to_owned(),
            op: op.to_owned(),
            state,
        });
        while q.len() > 256 {
            q.pop_front();
        }
    }
}

#[cfg(test)]
pub(super) fn can_retry_action(action_id: &str) -> bool {
    ACTION_LEDGER
        .lock()
        .ok()
        .and_then(|q| {
            q.iter()
                .find(|r| r.action_id == action_id)
                .map(|r| r.state == ActionLedgerState::NotDispatched)
        })
        .unwrap_or(true)
}

/// plan-r0108-14：汇总防丢字回读自愈输入结果（密码框不回显原文）。
pub(super) fn format_text_verify_note(res: &V) -> String {
    let typed = res["typed"].as_i64().unwrap_or(0);
    let pasted = res["pasted"] == true;
    if typed <= 0 && !pasted {
        return String::new();
    }
    let mut s = if pasted {
        " · 已安全粘贴文本".to_owned()
    } else {
        " · 已输入文本".to_owned()
    };
    if res["healed"] == true {
        s.push_str("（尾字自愈补全）");
    }
    if res["focusedPwd"] == true {
        s.push_str("（密码框已脱敏）");
    } else if let Some(val) = res["actualValue"].as_str() {
        let mark = if res["verified"] == true { "✓" } else { "" };
        s.push_str(&format!(" · 回读值=\"{val}\"{mark}"));
    }
    s
}

/// plan-r0108-14 / plan-dkbw-1226：全面拦截自窗护栏、点击前语义护栏、禁用/歧义/通用错误、clicked=false 与 keysError，杜绝假成功。
pub(super) fn format_abort_if_any(act: &V, px: i64, py: i64) -> Option<(String, V)> {
    if act["selfWindowBlocked"] == true {
        let err = act["error"].as_str().filter(|s| !s.is_empty()).unwrap_or(
            "目标点或前台窗口属于 ChatCoder 自身，已拦截防误点（如确需操作请先切回目标软件）",
        );
        return Some((
            format!("⚠️ {err}"),
            json!({"aborted": true, "self_window_blocked": true}),
        ));
    }
    if act["targetDisabled"] == true {
        return Some((
            format!("⚠️ 目标控件 ({px},{py}) 处于禁用状态，已取消点击。"),
            json!({"aborted": true, "target_disabled": true}),
        ));
    }
    if act["ambiguous"] == true {
        let err = act["error"]
            .as_str()
            .unwrap_or("存在多个同分候选控件，已拒绝盲点");
        return Some((
            format!("⚠️ {err}"),
            json!({"aborted": true, "ambiguous": true}),
        ));
    }
    if act["preHitMismatch"] == true {
        let exp = act["expected"].as_str().unwrap_or("");
        let hit = extract_hit_name(&act["hit"]);
        let err = act["error"].as_str().filter(|s| !s.is_empty());
        let msg = if let Some(e) = err {
            format!("⚠️ 点击前护栏拦截：{e}")
        } else {
            format!(
                "⚠️ 点击前语义护栏拦截：预期命中「{exp}」，但坐标 ({px},{py}) 实际位于「{hit}」，已取消按下防误点，请按最新画面重新确认。"
            )
        };
        return Some((
            msg,
            json!({"aborted": true, "pre_hit_mismatch": true, "expected": exp, "hit": hit}),
        ));
    }
    if act["userTookOver"] == true && act["aborted"] == true {
        return Some((
            "⏸️ 检测到你移动了物理鼠标，已立即暂停电脑操控并交还控制权。".to_owned(),
            json!({"aborted": true, "user_took_over": true}),
        ));
    }
    if let Some(err) = act["error"].as_str().filter(|s| !s.is_empty()) {
        return Some((
            format!("⚠️ 桌面操作失败：{err}"),
            json!({"aborted": true, "error": err, "dispatched": act["dispatched"] == true}),
        ));
    }
    if act.get("clicked").is_some_and(|v| v == false) && act["fallbackKeysSent"] != true {
        return Some((
            format!(
                "⚠️ 点击 ({px},{py}) 未生效（内核返回 clicked=false），已中止后续动作，请重新观察确认。"
            ),
            json!({"aborted": true, "clicked": false, "dispatched": act["dispatched"] == true}),
        ));
    }
    if let Some(kerr) = act["keysError"].as_str().filter(|s| !s.is_empty()) {
        return Some((
            format!("⚠️ 后续按键发送失败：{kerr}"),
            json!({"aborted": true, "keys_error": kerr, "dispatched": true}),
        ));
    }
    if act["aborted"] == true
        || act["timedOut"] == true
        || act["dragged"] == false
        || act["scrolled"] == false
        || act["sent"] == false
        || act["focused"] == false
        || act["cancelled"] == true
        || act["actionState"] == "dispatched_failed"
    {
        return Some((
            act["reason"]
                .as_str()
                .unwrap_or("动作未完成，请重新观察")
                .to_owned(),
            json!({"aborted":true,"dispatched":act["dispatched"]==true,"cancelled":act["cancelled"]==true}),
        ));
    }
    None
}

fn attach_locked_handle(req: &mut V, sid: i64, explicit_handle: u64, has_title: bool) {
    let (lh, lpid, lticks) = locked_identity(sid);
    let lock_h = if explicit_handle > 0 {
        explicit_handle
    } else if !has_title {
        lh
    } else {
        0
    };
    if lock_h > 0 {
        req["lockedHandle"] = json!(lock_h);
        // 仅在目标 handle 与缓存锁定窗口一致时附带进程身份三元组，防止误伤其他显式指定窗口
        if lock_h == lh && lpid > 0 {
            req["expectedPid"] = json!(lpid);
            if lticks > 0 {
                req["expectedStartTicks"] = json!(lticks);
            }
        }
    }
}

/// plan-r0108-9 / plan-r0108-14：构造单管道融合 op="act" 请求（含 idBase 单调递增、expectName 与 lockedHandle 硬护栏）。
#[allow(clippy::too_many_arguments)]
pub(super) fn build_fused_act_req(
    sid: i64,
    short: &str,
    args: &V,
    want_obs: bool,
    bx: i64,
    by: i64,
    bw: i64,
    bh: i64,
) -> std::result::Result<Option<(V, String, String, i64, i64)>, String> {
    let require_fg = crate::global::limits().desktop_foreground;
    let since = last_frame_seq(sid);
    let id_base = alloc_id_base(sid);
    let action_id = new_action_id(short);
    let mut req = json!({
        "op": "act",
        "actionId": action_id,
        "kind": short,
        "sinceFrame": since,
        "gx": bx, "gy": by, "gw": bw, "gh": bh,
        "settle": false,
        "streamSettle": true,
        "minMs": 15, "timeoutMs": 550, "stillMs": 55, "noChangeMs": 150,
        "thenObserve": want_obs,
        "observeFg": true,
        "maxDim": 1280, "quality": 66,
        "includeElements": true, "marks": true,
        "filmstrip": false, "roi": true,
        "budget": 85, "timeBudgetMs": 650,
        "idBase": id_base,
    });
    if args.get("coord_space").is_some_and(|v| {
        !matches!(
            v.as_str(),
            Some("physical" | "image" | "norm1000" | "zoom" | "auto")
        )
    }) {
        return Err("坐标空间无效".into());
    }
    if let Some(v) = args.get("handle")
        && v.as_u64().is_none_or(|h| h == 0 || h > i64::MAX as u64)
    {
        return Err("目标窗口句柄无效".into());
    }
    let parsed: std::result::Result<_, String> = match short {
        "click" => {
            let (mut x, mut y, mut handle) = (
                args["x"].as_i64(),
                args["y"].as_i64(),
                args["handle"].as_u64().unwrap_or(0),
            );
            let mut label = String::new();
            let mut intended = String::new();
            if let Some(el) = pick_str(args, &["element"]) {
                let found = resolve_element(sid, el)
                    .map_err(|e| e.1["message"].as_str().unwrap_or("元素未找到").to_owned())?;
                if !found.enabled {
                    return Err("该控件已禁用，请重新观察".into());
                }
                if handle > 0 && handle != found.handle {
                    return Err("控件不属于指定窗口".into());
                }
                x = Some(found.cx);
                y = Some(found.cy);
                if handle == 0 {
                    handle = found.handle;
                }
                intended = if !found.name.is_empty() {
                    found.name.clone()
                } else {
                    found.near.clone()
                };
                label = format!("{}「{}」", found.id, intended);
            }
            let (Some(rx), Some(ry)) = (x, y) else {
                return Err("desktop_click 需要提供 element 或 (x, y) 坐标".into());
            };
            let cs = if label.is_empty() {
                args["coord_space"].as_str().unwrap_or("auto")
            } else {
                "physical"
            };
            let (px, py, _) = try_map_to_physical(sid, rx, ry, cs)
                .map_err(|e| e.1["message"].as_str().unwrap_or("坐标转换失败").to_owned())?;
            let expect_name = pick_str(args, &["expect"])
                .map(str::to_owned)
                .unwrap_or_else(|| intended.clone());
            let title_opt = pick_str(args, &["title"]);
            req["x"] = json!(px);
            req["y"] = json!(py);
            req["button"] = json!(args["button"].as_str().unwrap_or("left"));
            req["count"] = json!(args["count"].as_i64().unwrap_or(1).clamp(1, 3));
            req["focusFirst"] = json!(args["focus_first"].as_bool().unwrap_or(true));
            req["requireForeground"] = json!(require_fg && (handle > 0 || title_opt.is_some()));
            req["verifyHit"] = json!(true);
            attach_locked_handle(&mut req, sid, handle, title_opt.is_some());
            if !expect_name.is_empty() {
                req["expectName"] = json!(expect_name);
            }
            if handle > 0 {
                req["handle"] = json!(handle);
            }
            if let Some(t) = title_opt {
                req["title"] = json!(t);
            }
            if let Some(text) = pick_str(args, &["text"]) {
                req["text"] = json!(text);
            }
            if args["clear_first"].as_bool() == Some(true) {
                req["clearFirst"] = json!(true);
            }
            if args["trigger_search"].as_bool() == Some(true) {
                req["triggerSearch"] = json!(true);
            }
            if let Some(keys) = pick_str(args, &["keys"]) {
                req["keys"] = json!(keys);
            }
            Ok(Some((req, label, intended, px, py)))
        }
        "type" => {
            let text = args["text"].as_str().unwrap_or("");
            if text.is_empty() {
                return Err("desktop_type 缺少 text".into());
            }
            let handle = args["handle"].as_u64().unwrap_or(0);
            let title_opt = pick_str(args, &["title"]);
            req["text"] = json!(text);
            req["clearFirst"] = json!(args["clear_first"].as_bool().unwrap_or(false));
            req["focusFirst"] = json!(args["focus_first"].as_bool().unwrap_or(true));
            req["requireForeground"] = json!(require_fg && (handle > 0 || title_opt.is_some()));
            attach_locked_handle(&mut req, sid, handle, title_opt.is_some());
            if handle > 0 {
                req["handle"] = json!(handle);
            }
            if let Some(t) = title_opt {
                req["title"] = json!(t);
            }
            if args["trigger_search"].as_bool() == Some(true) {
                req["triggerSearch"] = json!(true);
            }
            if let Some(keys) = pick_str(args, &["keys"]) {
                req["keys"] = json!(keys);
            }
            Ok(Some((
                req,
                format!("输入 {} 字符", text.chars().count()),
                String::new(),
                0,
                0,
            )))
        }
        "keys" => {
            let Some(keys) = pick_str(args, &["keys"]) else {
                return Err("desktop_keys 缺少 keys".into());
            };
            let handle = args["handle"].as_u64().unwrap_or(0);
            let title_opt = pick_str(args, &["title"]);
            req["keys"] = json!(keys);
            req["repeat"] = json!(args["repeat"].as_i64().unwrap_or(1).clamp(1, 20));
            req["focusFirst"] = json!(args["focus_first"].as_bool().unwrap_or(true));
            req["requireForeground"] = json!(require_fg && (handle > 0 || title_opt.is_some()));
            attach_locked_handle(&mut req, sid, handle, title_opt.is_some());
            if handle > 0 {
                req["handle"] = json!(handle);
            }
            if let Some(t) = title_opt {
                req["title"] = json!(t);
            }
            Ok(Some((req, format!("发送按键 {keys}"), String::new(), 0, 0)))
        }
        "scroll" => {
            let clicks = args["clicks"]
                .as_i64()
                .filter(|n| (-30..=30).contains(n) && *n != 0)
                .ok_or("滚动格数必须为 ±1–30")?;
            if args.get("x").is_some() != args.get("y").is_some()
                || args.get("x").is_some() && (!args["x"].is_i64() || !args["y"].is_i64())
            {
                return Err("滚动位置须为一对坐标".into());
            }
            req["clicks"] = json!(clicks);
            req["horizontal"] = json!(args["horizontal"].as_bool().unwrap_or(false));
            req["requireForeground"] = json!(false);
            if let (Some(rx), Some(ry)) = (args["x"].as_i64(), args["y"].as_i64()) {
                let (px, py, _) = try_map_to_physical(
                    sid,
                    rx,
                    ry,
                    args["coord_space"].as_str().unwrap_or("auto"),
                )
                .map_err(|e| e.1["message"].as_str().unwrap_or("坐标转换失败").to_owned())?;
                req["x"] = json!(px);
                req["y"] = json!(py);
                req["hasPoint"] = json!(true);
            }
            if let Some(h) = args["handle"].as_u64().filter(|&v| v > 0) {
                req["handle"] = json!(h);
            }
            if let Some(t) = pick_str(args, &["title"]) {
                req["title"] = json!(t);
            }
            Ok(Some((
                req,
                format!("滚动 {clicks} 格"),
                String::new(),
                0,
                0,
            )))
        }
        "drag" => {
            let (Some(rx1), Some(ry1), Some(rx2), Some(ry2)) = (
                args["x1"].as_i64(),
                args["y1"].as_i64(),
                args["x2"].as_i64(),
                args["y2"].as_i64(),
            ) else {
                return Err("desktop_drag 需要 x1/y1/x2/y2".into());
            };
            let cs = args["coord_space"].as_str().unwrap_or("auto");
            let (x1, y1, _) = try_map_to_physical(sid, rx1, ry1, cs)
                .map_err(|e| e.1["message"].as_str().unwrap_or("坐标转换失败").to_owned())?;
            let (x2, y2, _) = try_map_to_physical(sid, rx2, ry2, cs)
                .map_err(|e| e.1["message"].as_str().unwrap_or("坐标转换失败").to_owned())?;
            req["x1"] = json!(x1);
            req["y1"] = json!(y1);
            req["x2"] = json!(x2);
            req["y2"] = json!(y2);
            req["duration"] = json!(args["duration"].as_i64().unwrap_or(260).clamp(50, 2000));
            req["requireForeground"] = json!(false);
            Ok(Some((
                req,
                format!("拖拽 ({x1},{y1}) → ({x2},{y2})"),
                String::new(),
                x2,
                y2,
            )))
        }
        _ => Ok(None),
    };
    let mut result = parsed?;
    if let Some((wire, ..)) = result.as_mut() {
        if matches!(short, "drag" | "scroll") {
            if let Some(h) = args["handle"].as_u64() {
                wire["handle"] = json!(h);
            }
            attach_locked_handle(
                wire,
                sid,
                args["handle"].as_u64().unwrap_or(0),
                args["title"].is_string(),
            );
        }
        super::batch::attach_frame(sid, wire);
    }
    Ok(result)
}
