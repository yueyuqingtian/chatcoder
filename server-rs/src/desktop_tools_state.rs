//! plan-r0108-13 / plan-r0108-14：电脑操控会话状态、单调元素解析、独立 zoom 坐标系反算与命中/突变辅助函数。
use crate::{App, agent_tools::ToolContext, agent_tools_fs::pick_str, store::*};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};

#[derive(Clone, Debug)]
pub(super) struct CachedElement {
    pub id: String,
    pub name: String,
    pub ctrl_type: String,
    pub automation_id: String,
    /// plan-r0108-14：相邻标签文案（输入框/下拉框左/上方 Text 节点零额外 COM 提取）。
    pub near: String,
    /// plan-r0108-14：控件当前值（来自 ValuePattern.ValueProperty；密码框恒为空）。
    pub val: String,
    pub is_pwd: bool,
    pub enabled: bool,
    pub handle: u64,
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
    pub cx: i64,
    pub cy: i64,
}

#[derive(Clone, Copy, Debug, Default)]
pub(super) struct ShotTransform {
    pub vx: i64,
    pub vy: i64,
    pub src_w: i64,
    pub src_h: i64,
    pub out_w: i64,
    pub out_h: i64,
}

#[derive(Clone, Debug)]
pub(super) struct SessionDesktopState {
    pub active_turn: Option<i64>,
    pub elems: Vec<CachedElement>,
    pub last_frame_seq: u64,
    pub frame_ts_ms: i64,
    pub target_pid: u32,
    pub target_start_ticks: i64,
    pub consecutive_no_change: u32,
    /// plan-r0108-14：仅由整屏 desktop_observe 更新，绝不被 desktop_zoom 污染。
    pub full_shot: ShotTransform,
    /// plan-r0108-14：仅由 desktop_zoom 更新，任何写操作或新一轮整屏 observe 后立即清零。
    pub zoom_shot: Option<ShotTransform>,
    /// 最近一次全屏/整显示器观察的物理边界；物理坐标限幅始终以此为准。
    pub screen_bounds: Option<(i64, i64, i64, i64)>,
    pub last_fg_title: String,
    pub target_win_h: u64,
    pub target_win_rect: [i64; 4],
    pub model_norm1000: bool,
    /// plan-core4-1228：不回卷，旧编号不能重新对应到其他控件。
    pub next_elem_id: u64,
    pub elem_range: (u64, u64),
    /// plan-r0108-14：自动记住最近一次外部业务窗口句柄，误触 ChatCoder 自身前可无感切回。
    pub locked_app_handle: u64,
    pub locked_app_pid: u32,
    pub locked_app_start_ticks: i64,
    pub locked_app_title: String,
    /// plan-r0108-14：最近一次点击物理坐标，供 wait_click 优先匹配搜索框正下方弹出的下拉项。
    pub last_click_pt: Option<(i64, i64)>,
}

impl Default for SessionDesktopState {
    fn default() -> Self {
        Self {
            active_turn: None,
            elems: Vec::new(),
            last_frame_seq: 0,
            frame_ts_ms: 0,
            target_pid: 0,
            target_start_ticks: 0,
            consecutive_no_change: 0,
            full_shot: ShotTransform::default(),
            zoom_shot: None,
            screen_bounds: None,
            last_fg_title: String::new(),
            target_win_h: 0,
            target_win_rect: [0; 4],
            model_norm1000: false,
            next_elem_id: 1,
            elem_range: (0, 0),
            locked_app_handle: 0,
            locked_app_pid: 0,
            locked_app_start_ticks: 0,
            locked_app_title: String::new(),
            last_click_pt: None,
        }
    }
}

pub(super) static DESKTOP_STATE: LazyLock<Mutex<HashMap<i64, SessionDesktopState>>> =
    LazyLock::new(Default::default);

/// plan-r0108-13：判断模型是否默认输出 0-1000 归一化视觉坐标（供 coord_space="auto" 反算）。
pub(super) fn is_norm1000_model(model_name: &str) -> bool {
    let low = model_name.to_ascii_lowercase();
    low.contains("gemini")
        || low.contains("kimi")
        || low.contains("minimax")
        || low.contains("step")
        || (low.contains("qwen") && low.contains("vl"))
        || low.contains("ui-tars")
        || low.contains("tars")
        || low.contains("doubao")
        || low.contains("seed-vl")
        || low.contains("glm-4v")
        || low.contains("glm-4.5v")
        || low.contains("glm-4.6v")
}

/// plan-r0108-12 / plan-r0108-13：记录当前步骤实际调用的模型名，供 coord_space="auto" 识别原生 0-1000 模型。
pub fn set_active_model(sid: i64, model_name: &str) {
    let is_norm = is_norm1000_model(model_name);
    if let Ok(mut guard) = DESKTOP_STATE.lock() {
        guard.entry(sid).or_default().model_norm1000 = is_norm;
    }
}

/// plan-r0108-14：判断窗口是否属于 ChatCoder 自身主窗（透明悬浮指示层 overlay 不算阻断窗）。
pub(super) fn is_chatcoder_window(proc_name: &str, title: &str) -> bool {
    let tl = title.to_ascii_lowercase();
    if tl.contains("overlay") {
        return false;
    }
    if proc_name.eq_ignore_ascii_case("chatcoder") {
        return true;
    }
    proc_name.eq_ignore_ascii_case("electron") && tl.contains("chatcoder")
}

/// plan-r0108-14：解析形如 e12 / E12 的元素编号。
pub(super) fn parse_en_id(q: &str) -> Option<u64> {
    let trimmed = q.trim();
    let rest = trimmed
        .strip_prefix('e')
        .or_else(|| trimmed.strip_prefix('E'))?;
    if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    rest.parse::<u64>().ok().filter(|&n| n > 0)
}

pub(super) fn clear_zoom(sid: i64) {
    if let Ok(mut guard) = DESKTOP_STATE.lock()
        && let Some(st) = guard.get_mut(&sid)
    {
        st.zoom_shot = None;
    }
}

pub(super) fn alloc_id_base(sid: i64) -> u64 {
    DESKTOP_STATE
        .lock()
        .ok()
        .and_then(|m| m.get(&sid).map(|s| s.next_elem_id.max(1)))
        .unwrap_or(1)
}

#[cfg(test)]
pub(super) fn locked_handle(sid: i64) -> u64 {
    DESKTOP_STATE
        .lock()
        .ok()
        .and_then(|m| m.get(&sid).map(|s| s.locked_app_handle))
        .unwrap_or(0)
}

pub(super) fn locked_identity(sid: i64) -> (u64, u32, i64) {
    DESKTOP_STATE
        .lock()
        .ok()
        .and_then(|m| {
            m.get(&sid)
                .map(|s| (s.locked_app_handle, s.locked_app_pid, s.locked_app_start_ticks))
        })
        .unwrap_or((0, 0, 0))
}

pub(super) fn record_target_identity(sid: i64, handle: u64, pid: u32, start_ticks: i64) {
    if handle == 0 {
        return;
    }
    if let Ok(mut guard) = DESKTOP_STATE.lock() {
        let st = guard.entry(sid).or_default();
        if st.locked_app_handle == handle || st.locked_app_handle == 0 {
            st.locked_app_pid = pid;
            st.locked_app_start_ticks = start_ticks;
        }
    }
}

pub(super) fn record_click_pt(sid: i64, px: i64, py: i64) {
    if let Ok(mut guard) = DESKTOP_STATE.lock() {
        guard.entry(sid).or_default().last_click_pt = Some((px, py));
    }
}

pub(super) fn last_click_pt(sid: i64) -> Option<(i64, i64)> {
    DESKTOP_STATE
        .lock()
        .ok()
        .and_then(|m| m.get(&sid).and_then(|s| s.last_click_pt))
}

/// plan-r0108-14 / plan-dkbw-1226：严格隔离 full_shot 与 zoom_shot；坐标缺失映射或越界时直接拒绝（禁止静默 clamp 到屏幕边缘）。
#[allow(clippy::too_many_arguments)]
pub(super) fn try_map_to_physical_with_bounds(
    full_shot: ShotTransform,
    zoom_shot: Option<ShotTransform>,
    screen_bounds: Option<(i64, i64, i64, i64)>,
    x: i64,
    y: i64,
    coord_space: &str,
    default_mode: u8,
    model_norm1000: bool,
) -> Result<(i64, i64, bool)> {
    let cs = coord_space.trim().to_ascii_lowercase();
    if cs == "zoom" {
        let Some(z) = zoom_shot.filter(|s| s.src_w > 0 && s.src_h > 0 && s.out_w > 0 && s.out_h > 0)
        else {
            return Err(fail(
                409,
                "局部放大视图已失效（已执行动作或尚未调用 desktop_zoom），请传 coord_space=\"image\"/\"physical\" 或重新调用 desktop_zoom",
            ));
        };
        if x < 0 || y < 0 || x > z.out_w || y > z.out_h {
            return Err(fail(
                422,
                format!("zoom 坐标 ({x},{y}) 超出放大图范围 0..{} × 0..{}，请重新观察后重试", z.out_w, z.out_h),
            ));
        }
        let px = (z.vx + ((x as f64) * (z.src_w as f64) / (z.out_w as f64)).round() as i64)
            .clamp(z.vx, z.vx + z.src_w - 1);
        let py = (z.vy + ((y as f64) * (z.src_h as f64) / (z.out_h as f64)).round() as i64)
            .clamp(z.vy, z.vy + z.src_h - 1);
        return Ok((px, py, true));
    }

    let shot = full_shot;
    let effective = match cs.as_str() {
        "image" => "image",
        "norm1000" => "norm1000",
        "physical" => "physical",
        _ => match default_mode {
            2 => "norm1000",
            1 => "physical",
            _ => {
                // plan-r0108-13 / plan-r0108-14：auto 始终按整屏 full_shot 判定，绝不落入 zoom_shot。
                if model_norm1000 && (0..=1000).contains(&x) && (0..=1000).contains(&y) {
                    "norm1000"
                } else if shot.out_w > 0
                    && shot.out_h > 0
                    && x >= 0
                    && y >= 0
                    && x <= shot.out_w
                    && y <= shot.out_h
                {
                    "image"
                } else {
                    "physical"
                }
            }
        },
    };
    let (px, py, mapped) = if effective == "image" {
        if shot.src_w <= 0 || shot.src_h <= 0 || shot.out_w <= 0 || shot.out_h <= 0 {
            return Err(fail(409, "缺少当前整屏截图坐标映射，请先调用 desktop_observe 刷新画面"));
        }
        if x < 0 || y < 0 || x > shot.out_w || y > shot.out_h {
            return Err(fail(
                422,
                format!("image 坐标 ({x},{y}) 超出截图尺寸 0..{} × 0..{}，请重新观察确认", shot.out_w, shot.out_h),
            ));
        }
        (
            (shot.vx + ((x as f64) * (shot.src_w as f64) / (shot.out_w as f64)).round() as i64)
                .clamp(shot.vx, shot.vx + shot.src_w - 1),
            (shot.vy + ((y as f64) * (shot.src_h as f64) / (shot.out_h as f64)).round() as i64)
                .clamp(shot.vy, shot.vy + shot.src_h - 1),
            true,
        )
    } else if effective == "norm1000" {
        if shot.src_w <= 0 || shot.src_h <= 0 {
            return Err(fail(409, "缺少当前整屏截图归一化映射，请先调用 desktop_observe 刷新画面"));
        }
        if !(0..=1000).contains(&x) || !(0..=1000).contains(&y) {
            return Err(fail(
                422,
                format!("norm1000 坐标 ({x},{y}) 越界（允许 0..1000），已拒绝盲点，请重新观察确认"),
            ));
        }
        (
            (shot.vx + ((x as f64) * (shot.src_w as f64) / 1000.0).round() as i64)
                .clamp(shot.vx, shot.vx + shot.src_w - 1),
            (shot.vy + ((y as f64) * (shot.src_h as f64) / 1000.0).round() as i64)
                .clamp(shot.vy, shot.vy + shot.src_h - 1),
            true,
        )
    } else {
        if let Some((bx, by, bw, bh)) = screen_bounds
            .filter(|&(_, _, w, h)| w > 4 && h > 4)
            .or_else(|| (shot.src_w > 4 && shot.src_h > 4).then_some((shot.vx, shot.vy, shot.src_w, shot.src_h)))
            && (x < bx || y < by || x >= bx + bw || y >= by + bh)
        {
            return Err(fail(
                422,
                format!("物理坐标 ({x},{y}) 超出屏幕边界 [{bx},{by},{bw},{bh}]，已拒绝夹取到边缘"),
            ));
        }
        (x, y, false)
    };
    Ok((px, py, mapped))
}

pub(super) fn try_map_to_physical(
    sid: i64,
    x: i64,
    y: i64,
    coord_space: &str,
) -> Result<(i64, i64, bool)> {
    let (full_shot, zoom_shot, bounds, is_norm) = DESKTOP_STATE
        .lock()
        .ok()
        .and_then(|m| {
            m.get(&sid)
                .map(|s| (s.full_shot, s.zoom_shot, s.screen_bounds, s.model_norm1000))
        })
        .unwrap_or_default();
    let mode = crate::global::limits().desktop_coord_mode;
    try_map_to_physical_with_bounds(
        full_shot, zoom_shot, bounds, x, y, coord_space, mode, is_norm,
    )
}

/// plan-r0108-13：兼容 desktop-core 精简字段 "n" 与旧字段 "name"，避免点击命中校验静默失效。
pub(super) fn extract_hit_name(hit: &V) -> &str {
    hit["n"]
        .as_str()
        .or_else(|| hit["name"].as_str())
        .unwrap_or("")
}

/// plan-r0108-13：兼容 desktop-core 精简字段 "pct" 与旧字段 "deltaPct"，避免突变拦截百分比恒显示 0.0%。
pub(super) fn extract_guard_pct(guard: &V) -> f64 {
    guard["pct"]
        .as_f64()
        .or_else(|| guard["deltaPct"].as_f64())
        .unwrap_or(0.0)
}

/// plan-dkbw-1226：收紧命中语义比对——去掉 2-gram 重合放行漏洞（防止「删除草稿」误放行「删除项目」）。
pub(super) fn is_hit_mismatch(intended: &str, actual: &str) -> bool {
    let a: String = intended
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let b: String = actual
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b {
        return false;
    }
    let min_chars = a.chars().count().min(b.chars().count());
    if min_chars >= 3 && (a.contains(&b) || b.contains(&a)) {
        return false;
    }
    true
}

/// plan-r0108-13：Skydive 风格悬浮层视觉遥测（向后兼容增量字段，供 overlay.html 按 DPI 缩放渲染虚拟光标与高亮框）。
#[derive(Clone, Debug, Default)]
pub(super) struct OverlayTelemetry {
    pub cursor: Option<(i64, i64, &'static str, bool)>,
    pub rect: Option<(i64, i64, i64, i64)>,
}

pub(super) fn screen_dims(sid: i64) -> Option<(i64, i64)> {
    let guard = DESKTOP_STATE.lock().ok()?;
    let st = guard.get(&sid)?;
    if let Some((_, _, w, h)) = st.screen_bounds
        && w > 0
        && h > 0
    {
        return Some((w, h));
    }
    if st.full_shot.src_w > 0 && st.full_shot.src_h > 0 {
        return Some((st.full_shot.src_w, st.full_shot.src_h));
    }
    None
}

pub(super) fn attach_overlay_telemetry(sid: i64, payload: &mut V, tel: Option<&OverlayTelemetry>) {
    if let Some((sw, sh)) = screen_dims(sid) {
        payload["screenW"] = json!(sw);
        payload["screenH"] = json!(sh);
    }
    if let Some(t) = tel {
        if let Some((cx, cy, label, is_click)) = t.cursor {
            payload["cursor"] = json!({"x": cx, "y": cy, "label": label, "click": is_click});
        }
        if let Some((rx, ry, rw, rh)) = t.rect
            && rw > 0
            && rh > 0
        {
            payload["rect"] = json!({"x": rx, "y": ry, "w": rw, "h": rh});
        }
    }
}

pub(super) fn action_telemetry(sid: i64, short: &str, args: &V) -> OverlayTelemetry {
    let label = match short {
        "click" => "AI · 点击",
        "wait_click" => "AI · 等待并点击",
        "type" => "AI · 输入",
        "keys" => "AI · 按键",
        "scroll" => "AI · 滚动",
        "drag" => "AI · 拖拽",
        "zoom" => "AI · 放大查看",
        _ => "AI · 操作",
    };
    let is_click = short == "click" || short == "wait_click";
    if let Some(el) = pick_str(args, &["element"])
        && let Some(found) = resolve_element_opt(sid, el)
    {
        return OverlayTelemetry {
            cursor: Some((found.cx, found.cy, label, is_click)),
            rect: Some((found.x, found.y, found.w, found.h)),
        };
    }
    if short == "drag"
        && let (Some(rx1), Some(ry1), Some(rx2), Some(ry2)) = (
            args["x1"].as_i64(),
            args["y1"].as_i64(),
            args["x2"].as_i64(),
            args["y2"].as_i64(),
        )
    {
        let cs = args["coord_space"].as_str().unwrap_or("auto");
        if let (Ok((x1, y1, _)), Ok((x2, y2, _))) = (
            try_map_to_physical(sid, rx1, ry1, cs),
            try_map_to_physical(sid, rx2, ry2, cs),
        ) {
            let rx = x1.min(x2);
            let ry = y1.min(y2);
            let rw = (x1 - x2).abs().max(8);
            let rh = (y1 - y2).abs().max(8);
            return OverlayTelemetry {
                cursor: Some((x2, y2, label, false)),
                rect: Some((rx, ry, rw, rh)),
            };
        }
    }
    if let (Some(rx), Some(ry)) = (args["x"].as_i64(), args["y"].as_i64()) {
        let cs = args["coord_space"].as_str().unwrap_or("auto");
        if let Ok((px, py, _)) = try_map_to_physical(sid, rx, ry, cs) {
            return OverlayTelemetry {
                cursor: Some((px, py, label, is_click)),
                rect: None,
            };
        }
    }
    OverlayTelemetry::default()
}

pub(super) fn emit_overlay(
    app: &App,
    ctx: &ToolContext,
    phase: &str,
    detail: &str,
    step: usize,
    total: usize,
) {
    emit_overlay_with(app, ctx, phase, detail, step, total, None);
}

pub(super) fn emit_overlay_with(
    app: &App,
    ctx: &ToolContext,
    phase: &str,
    detail: &str,
    step: usize,
    total: usize,
    tel: Option<&OverlayTelemetry>,
) {
    let mut payload = json!({
        "session_id": ctx.sid,
        "turn_id": ctx.tid,
        "phase": phase,
        "detail": detail,
        "step": step,
        "total": total,
        "actionLock": phase == "acting",
    });
    attach_overlay_telemetry(ctx.sid, &mut payload, tel);
    app.hub.publish(ctx.sid, "desktop.overlay", payload);
}

pub(super) fn emit_takeover_reply(app: &App, ctx: &ToolContext) {
    app.hub.publish(
        ctx.sid,
        "desktop.overlay",
        json!({
            "session_id": ctx.sid,
            "turn_id": ctx.tid,
            "phase": "reply",
            "text": "检测到你移动了鼠标，我已暂停电脑操控，需要继续时告诉我。",
            "actionLock": false,
        }),
    );
}

pub(super) struct ActionLockGuard {
    hub: crate::ws::Hub,
    sid: i64,
    tid: i64,
    active: bool,
}

impl ActionLockGuard {
    pub(super) fn lock(
        app: &App,
        ctx: &ToolContext,
        detail: &str,
        target_y: Option<i64>,
        step: usize,
        total: usize,
        tel: Option<&OverlayTelemetry>,
    ) -> Self {
        let mut payload = json!({
            "session_id": ctx.sid,
            "turn_id": ctx.tid,
            "phase": "acting",
            "detail": detail,
            "step": step,
            "total": total,
            "actionLock": true,
        });
        if let Some(y) = target_y {
            payload["targetY"] = json!(y);
        }
        attach_overlay_telemetry(ctx.sid, &mut payload, tel);
        app.hub.publish(ctx.sid, "desktop.overlay", payload);
        Self {
            hub: app.hub.clone(),
            sid: ctx.sid,
            tid: ctx.tid,
            active: true,
        }
    }
}

impl Drop for ActionLockGuard {
    fn drop(&mut self) {
        if self.active {
            self.hub.publish(
                self.sid,
                "desktop.overlay",
                json!({
                    "session_id": self.sid,
                    "turn_id": self.tid,
                    "phase": "working",
                    "actionLock": false,
                }),
            );
        }
    }
}

/// plan-r0108-14：解析元素编号/名称/相邻标签；过期 eN 明确返回 409 并提示最新区间，杜绝错点旧编号。
pub(super) fn resolve_element(sid: i64, query: &str) -> Result<CachedElement> {
    let q = query.trim();
    if q.is_empty() {
        return Err(fail(422, "元素查询不能为空"));
    }
    let cache = DESKTOP_STATE
        .lock()
        .map_err(|_| fail(500, "桌面元素状态锁不可用"))?;
    let Some(st) = cache.get(&sid) else {
        return Err(fail(
            409,
            format!("未在最近元素表找到「{q}」，请先调用 desktop_observe 刷新"),
        ));
    };
    let ql = q.to_ascii_lowercase();
    if let Some(hit) = st.elems.iter().find(|e| e.id.eq_ignore_ascii_case(&ql)) {
        return Ok(hit.clone());
    }
    if let Some(num) = parse_en_id(q) {
        if st.elem_range.0 > 0 && num < st.elem_range.0 {
            return Err(fail(
                409,
                format!(
                    "元素 {q} 已过期（当前最新编号区间为 e{}..e{}），请按最新画面重新选择",
                    st.elem_range.0, st.elem_range.1
                ),
            ));
        }
        if st.elem_range.0 > 0 {
            return Err(fail(
                409,
                format!(
                    "未在当前元素表找到「{q}」（当前编号区间 e{}..e{}），请重新观察",
                    st.elem_range.0, st.elem_range.1
                ),
            ));
        }
        return Err(fail(
            409,
            format!("未在最近元素表找到「{q}」，请先调用 desktop_observe 刷新"),
        ));
    }
    let exact_hits: Vec<&CachedElement> = st
        .elems
        .iter()
        .filter(|e| {
            e.name.eq_ignore_ascii_case(q)
                || (!e.near.is_empty() && e.near.eq_ignore_ascii_case(q))
                || (!e.automation_id.is_empty() && e.automation_id.eq_ignore_ascii_case(q))
        })
        .collect();
    if exact_hits.len() == 1 {
        return Ok(exact_hits[0].clone());
    }
    if exact_hits.len() > 1 {
        let opts: Vec<String> = exact_hits
            .iter()
            .take(5)
            .map(|e| format!("{}[{}]({},{})", e.id, e.ctrl_type, e.cx, e.cy))
            .collect();
        return Err(fail(
            409,
            format!(
                "名称「{q}」存在 {} 个同名候选（{}），已拒绝盲选，请传明确元素编号 element=\"eN\"",
                exact_hits.len(),
                opts.join(" / ")
            ),
        ));
    }
    let sub_hits: Vec<&CachedElement> = st
        .elems
        .iter()
        .filter(|e| {
            e.name.to_ascii_lowercase().contains(&ql)
                || (!e.near.is_empty() && e.near.to_ascii_lowercase().contains(&ql))
        })
        .collect();
    if sub_hits.len() == 1 {
        return Ok(sub_hits[0].clone());
    }
    if sub_hits.len() > 1 {
        let opts: Vec<String> = sub_hits
            .iter()
            .take(5)
            .map(|e| {
                let lbl = if !e.name.is_empty() { &e.name } else { &e.near };
                format!("{}[{}]「{}」({},{})", e.id, e.ctrl_type, lbl, e.cx, e.cy)
            })
            .collect();
        return Err(fail(
            409,
            format!(
                "查询「{q}」匹配到 {} 个歧义候选（{}），已拒绝盲选，请传明确元素编号 element=\"eN\"",
                sub_hits.len(),
                opts.join(" / ")
            ),
        ));
    }
    if st.elem_range.0 > 0 {
        Err(fail(
            409,
            format!(
                "未在当前元素表找到「{q}」（当前编号区间 e{}..e{}），请重新观察",
                st.elem_range.0, st.elem_range.1
            ),
        ))
    } else {
        Err(fail(
            409,
            format!("未在最近元素表找到「{q}」，请先调用 desktop_observe 刷新"),
        ))
    }
}

pub(super) fn resolve_element_opt(sid: i64, query: &str) -> Option<CachedElement> {
    resolve_element(sid, query).ok()
}

pub(super) fn last_frame_seq(sid: i64) -> u64 {
    DESKTOP_STATE
        .lock()
        .ok()
        .and_then(|m| m.get(&sid).map(|s| s.last_frame_seq))
        .unwrap_or(0)
}

pub(super) fn update_no_change(sid: i64, saw_change: bool, delta_pct: f64) -> Option<String> {
    let mut map = DESKTOP_STATE.lock().ok()?;
    let st = map.entry(sid).or_default();
    if saw_change || delta_pct >= 0.25 {
        st.consecutive_no_change = 0;
        None
    } else {
        st.consecutive_no_change = st.consecutive_no_change.saturating_add(1);
        Some(format!(
            "⚠️ 操作后画面几乎无变化（差异 {delta_pct:.1}%，连续第 {} 次）：可能未点中、控件禁用或需改用元素编号/快捷键。",
            st.consecutive_no_change
        ))
    }
}

pub(super) fn target_box_for(sid: i64, args: &V) -> (i64, i64, i64, i64, Option<i64>) {
    if let Some(el) = pick_str(args, &["element"])
        && let Some(found) = resolve_element_opt(sid, el)
    {
        return (found.x, found.y, found.w, found.h, Some(found.cy));
    }
    if let (Some(rx), Some(ry)) = (args["x"].as_i64(), args["y"].as_i64()) {
        let cs = args["coord_space"].as_str().unwrap_or("auto");
        if let Ok((x, y, _)) = try_map_to_physical(sid, rx, ry, cs) {
            return (x - 16, y - 16, 32, 32, Some(y));
        }
    }
    (0, 0, 0, 0, args["y1"].as_i64())
}
