//! plan-r0108-13 / plan-r0108-14：电脑操控视觉感知、帧流守卫、局部放大 zoom（独立坐标系）与观察结果格式化。
use super::state::*;
use crate::{
    agent_tools_fs::pick_str,
    desktop_info::pipe,
    store::*,
};
use base64::Engine;
use std::time::Duration;

fn extract_dialog_banner(snap: &V) -> Option<String> {
    let dialogs = snap["dialogs"].as_array()?;
    let mut blocks = Vec::new();
    for dlg in dialogs {
        let Some(arr) = dlg["texts"].as_array() else {
            continue;
        };
        let parts: Vec<&str> = arr
            .iter()
            .filter_map(V::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if !parts.is_empty() {
            blocks.push(format!("弹窗正文：「{}」", parts.join(" / ")));
        }
    }
    if blocks.is_empty() {
        return None;
    }
    Some(format!(
        "⚠️ 检测到弹窗/校验提示（严禁盲点确定，请先完整阅读后再决定）：\n{}",
        blocks.join("\n")
    ))
}

/// plan-r0108-14：统一格式化元素清单行（含相邻标签、当前值与密码脱敏标记）。
pub(super) fn format_element_line(e: &CachedElement) -> String {
    let is_field = matches!(e.ctrl_type.as_str(), "Edit" | "ComboBox");
    let label = if !e.near.is_empty() && e.name.is_empty() {
        format!("标签=\"{}\"", e.near)
    } else if !e.near.is_empty() && !e.near.eq_ignore_ascii_case(&e.name) {
        format!("标签=\"{}\" 名称=\"{}\"", e.near, e.name)
    } else if !e.name.is_empty() {
        if is_field || !e.val.is_empty() || e.is_pwd {
            format!("名称=\"{}\"", e.name)
        } else {
            e.name.clone()
        }
    } else {
        e.automation_id.clone()
    };
    let val_note = if e.is_pwd {
        " [密码]".to_owned()
    } else if !e.val.is_empty() {
        format!(" 当前值=\"{}\"", e.val)
    } else if is_field {
        " 当前值=\"\"".to_owned()
    } else {
        String::new()
    };
    let unavailable=if e.enabled {""} else {" [已禁用]"};
    format!("- {}: [{}] {}{}{}", e.id, e.ctrl_type, label, val_note, unavailable)
}

pub(super) fn format_observe_payload(
    sid: i64,
    fused: &V,
    include_elems: bool,
    full_win_list: bool,
) -> (String, V) {
    let sw = fused["outW"].as_i64().unwrap_or(0);
    let sh = fused["outH"].as_i64().unwrap_or(0);
    let src_x = fused["srcX"].as_i64().unwrap_or(0);
    let src_y = fused["srcY"].as_i64().unwrap_or(0);
    let src_w = fused["srcW"].as_i64().unwrap_or(0);
    let src_h = fused["srcH"].as_i64().unwrap_or(0);
    let b64 = fused["base64"].as_str().map(str::to_owned);
    let roi_b64 = fused["roiBase64"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let film_b64 = fused["filmstripBase64"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let items = fused["windows"]["items"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let target_h = fused["targetH"].as_u64().unwrap_or(0);
    let target_rect = fused["targetRect"]
        .as_array()
        .map(|a| {
            [
                a.first().and_then(V::as_i64).unwrap_or(0),
                a.get(1).and_then(V::as_i64).unwrap_or(0),
                a.get(2).and_then(V::as_i64).unwrap_or(0),
                a.get(3).and_then(V::as_i64).unwrap_or(0),
            ]
        })
        .unwrap_or([0, 0, 0, 0]);
    let snap_opt = if include_elems {
        Some(fused["snap"].clone())
    } else {
        None
    };
    let delta_pct = fused["deltaPct"].as_f64();
    let dirty_rect = fused["dirtyRect"].as_array().cloned();
    let frame_seq = fused["frameSeq"].as_u64().unwrap_or(0);
    let took_over = fused["userTookOver"] == true;
    let target_pid = fused["targetPid"].as_u64().unwrap_or(0) as u32;
    let target_start_ticks = fused["targetStartTicks"].as_i64().unwrap_or(0);
    let out = format_observe_fields(
        sid,
        sw,
        sh,
        src_x,
        src_y,
        src_w,
        src_h,
        b64,
        roi_b64,
        film_b64,
        items,
        target_h,
        target_rect,
        (target_pid, target_start_ticks, fused["frameTsMs"].as_i64().unwrap_or(0)),
        snap_opt,
        delta_pct,
        dirty_rect,
        frame_seq,
        took_over,
        full_win_list,
    );
    if target_h > 0 && target_pid > 0 {
        record_target_identity(sid, target_h, target_pid, target_start_ticks);
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn format_observe_fields(
    sid: i64,
    sw: i64,
    sh: i64,
    src_x: i64,
    src_y: i64,
    src_w: i64,
    src_h: i64,
    b64: Option<String>,
    roi_b64: Option<String>,
    film_b64: Option<String>,
    items: Vec<V>,
    target_h: u64,
    target_rect: [i64; 4],
    identity: (u32, i64, i64),
    snap_opt: Option<V>,
    delta_pct: Option<f64>,
    dirty_rect: Option<Vec<V>>,
    frame_seq: u64,
    took_over: bool,
    full_win_list: bool,
) -> (String, V) {
    let mut lines = Vec::new();
    // plan-r0108-14：若检测到模态弹窗/校验提示，将告警横幅强置顶于最首行，防止模型盲点确定。
    let dialog_banner = snap_opt.as_ref().and_then(extract_dialog_banner);
    if let Some(banner) = &dialog_banner {
        lines.push(banner.clone());
    }
    let delta_note = match delta_pct {
        Some(pct) if pct < 0.25 => format!("｜画面几乎无变化（差异 {pct:.1}%）"),
        Some(pct) => format!("｜画面变化 {pct:.1}%"),
        None => String::new(),
    };
    let roi_note = dirty_rect
        .as_ref()
        .and_then(|r| {
            if r.len() >= 4 && r[2].as_i64().unwrap_or(0) > 0 {
                Some(format!(
                    "｜变化区({},{},{}×{})",
                    r[0].as_i64().unwrap_or(0),
                    r[1].as_i64().unwrap_or(0),
                    r[2].as_i64().unwrap_or(0),
                    r[3].as_i64().unwrap_or(0)
                ))
            } else {
                None
            }
        })
        .unwrap_or_default();
    lines.push(format!(
        "屏幕观察完成：截图尺寸 {sw}×{sh} px（物理范围 {src_w}×{src_h}，原点 {src_x},{src_y}{delta_note}{roi_note}）。点击务必优先传 element=\"eN\"（编号单调递增，勿复用旧编号）；无编号时请显式指定 coord_space（按本整屏截图 {sw}×{sh} 像素传 \"image\"，0-1000 归一化传 \"norm1000\"，物理像素传 \"physical\"）；极小按钮/图标可先调用 desktop_zoom 局部放大。"
    ));
    if took_over {
        lines.push("⚠️ 检测到用户刚移动了物理鼠标，请立即暂停操作并简短询问用户是否继续。".into());
    }
    let fg_win = items.iter().find(|w| w["fg"] == true);
    let fg_title = fg_win
        .and_then(|w| w["title"].as_str())
        .unwrap_or("")
        .to_owned();
    let fg_proc = fg_win
        .and_then(|w| w["proc"].as_str())
        .unwrap_or("")
        .to_owned();
    let fg_h = fg_win.and_then(|w| w["h"].as_u64()).unwrap_or(0);
    let prev_fg = DESKTOP_STATE
        .lock()
        .ok()
        .and_then(|m| m.get(&sid).map(|s| s.last_fg_title.clone()))
        .unwrap_or_default();
    let fg_changed = prev_fg.is_empty() || prev_fg != fg_title;
    if !items.is_empty() {
        if full_win_list || fg_changed {
            let win_list: Vec<String> = items
                .iter()
                .take(10)
                .map(|w| {
                    let fg = if w["fg"] == true { " [前台]" } else { "" };
                    format!(
                        "h={}「{}」({}){}",
                        w["h"].as_u64().unwrap_or(0),
                        w["title"].as_str().unwrap_or(""),
                        w["proc"].as_str().unwrap_or(""),
                        fg
                    )
                })
                .collect();
            lines.push(format!("可见窗口：{}", win_list.join("；")));
        } else {
            lines.push(format!(
                "前台窗口：「{fg_title}」（共 {} 个可见窗口未变化）",
                items.len()
            ));
        }
    }

    let bounds = if src_w > 4 && src_h > 4 {
        Some((src_x, src_y, src_w, src_h))
    } else {
        None
    };
    let dialogs_json = snap_opt
        .as_ref()
        .and_then(|s| s["dialogs"].as_array())
        .filter(|a| !a.is_empty())
        .cloned();
    // plan-core4-1228：仅相同 HWND、PID、进程启动时间和窗口边界才可继承上帧的元素身份。
    let elems=snap_opt.as_ref().filter(|_| target_h>0)
        .map(|snap|super::uia::parse_elements_clamped(target_h,snap,bounds)).unwrap_or_default();
    if let Ok(mut guard) = DESKTOP_STATE.lock() {
        let st = guard.entry(sid).or_default();
        let same=identity.0>0 && identity.1>0 && st.target_win_h==target_h && st.target_win_rect==target_rect
            && (st.target_pid,st.target_start_ticks)==(identity.0,identity.1);
        lines.extend(super::uia::describe(if same {&st.elems} else {&[]}, &elems));
        let ids=elems.iter().filter_map(|e|parse_en_id(&e.id));
        let max=ids.clone().max().unwrap_or(0);
        st.elem_range=(ids.min().unwrap_or(0),max);
        st.next_elem_id=st.next_elem_id.max(max.saturating_add(1));
        st.elems=elems;
        st.last_frame_seq=frame_seq;
        st.frame_ts_ms=identity.2;
        st.target_pid=identity.0;
        st.target_start_ticks=identity.1;
        st.target_win_h=target_h;
        st.target_win_rect=target_rect;
        if src_w > 0 && src_h > 0 && sw > 0 && sh > 0 {
            // plan-r0108-14：整屏观察只更新 full_shot，并自动清空旧 zoom_shot。
            st.full_shot = ShotTransform {
                vx: src_x,
                vy: src_y,
                src_w,
                src_h,
                out_w: sw,
                out_h: sh,
            };
            st.zoom_shot = None;
            st.screen_bounds = Some((src_x, src_y, src_w, src_h));
        }
        if !fg_title.is_empty() {
            st.last_fg_title = fg_title.clone();
        }
        // plan-r0108-14：自动锁定最近的非 ChatCoder 外部业务窗口句柄，供误触自身窗口前自动拉回。
        if fg_h > 0 && !is_chatcoder_window(&fg_proc, &fg_title) {
            if st.locked_app_handle!=fg_h {
                st.locked_app_pid=0;
                st.locked_app_start_ticks=0;
            }
            st.locked_app_handle = fg_h;
            st.locked_app_title = fg_title;
        }
    }

    let mut data = json!({
        "width": sw, "height": sh,
        "src_x": src_x, "src_y": src_y,
        "src_width": src_w, "src_height": src_h,
    });
    if identity.2>0 {data["frame_ts_ms"]=json!(identity.2);}
    if let Some(dlgs) = dialogs_json {
        data["dialogs"] = V::Array(dlgs);
    }
    if let Some(pct) = delta_pct {
        data["delta_pct"] = json!(pct);
    }
    if frame_seq > 0 {
        data["frame_seq"] = json!(frame_seq);
    }
    if took_over {
        data["user_took_over"] = json!(true);
    }
    if let Some(img) = b64 {
        data["base64"] = json!(img);
        data["mime_type"] = json!("image/jpeg");
    }
    if let Some(roi) = roi_b64 {
        data["roi_base64"] = json!(roi);
    }
    if let Some(film) = film_b64 {
        data["filmstrip_base64"] = json!(film);
    }
    (lines.join("\n"), data)
}

pub(super) async fn observe_rich(
    sid: i64,
    args: &V,
    since_frame: u64,
    want_filmstrip: bool,
    want_roi: bool,
    full_win_list: bool,
) -> Result<(String, V)> {
    let detail = args["detail"].as_bool().unwrap_or(false);
    let default_dim = if detail { 1600 } else { 1280 };
    let default_q = if detail { 78 } else { 68 };
    let max_dim = args["max_dim"].as_i64().unwrap_or(default_dim).clamp(640, 2560);
    let include_elems = args["include_elements"].as_bool().unwrap_or(true);
    let want_marks = include_elems && args["marks"].as_bool().unwrap_or(true);
    let id_base = alloc_id_base(sid);
    let mut fused_req = json!({
        "op": "observe",
        "maxDim": max_dim,
        "quality": default_q,
        "includeElements": include_elems,
        "marks": want_marks,
        "filmstrip": want_filmstrip && since_frame > 0,
        "roi": want_roi || detail,
        "sinceFrame": since_frame,
        "budget": 85,
        "timeBudgetMs": 650,
        "idBase": id_base,
    });
    if detail {
        fused_req["forceFresh"] = json!(true);
    }
    if let Some(h) = args["handle"].as_u64().filter(|&v| v > 0) {
        fused_req["handle"] = json!(h);
    }
    if let Some(t) = pick_str(args, &["title"]) {
        fused_req["title"] = json!(t);
    }

    // plan-dkbw-1226：优先依据启动握手缓存判断是否支持融合 op=observe，避免每步试错回退磁盘临时 JPEG
    let caps = crate::desktop_info::caps().await;
    let has_fused_observe = caps
        .as_ref()
        .and_then(|c| c["ops"].as_array())
        .is_none_or(|ops| ops.iter().any(|v| v == "observe"));
    if has_fused_observe
        && let Ok(fused) = pipe(&fused_req, Duration::from_secs(10)).await
        && fused["base64"].as_str().is_some_and(|s| !s.is_empty())
    {
        return Ok(format_observe_payload(sid, &fused, include_elems, full_win_list));
    }

    let tmp = std::env::temp_dir().join(format!(
        "cc_desk_{}_{}.jpg",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    ));
    let shot = pipe(
        &json!({"op":"shot","path":tmp.to_string_lossy(),"maxDim":max_dim,"format":"jpg","quality":default_q,"fit":false}),
        Duration::from_secs(10),
    )
    .await?;
    let bytes = std::fs::read(&tmp).ok();
    let _ = std::fs::remove_file(&tmp);
    let b64 = bytes
        .filter(|b| !b.is_empty())
        .map(|b| base64::engine::general_purpose::STANDARD.encode(b));
    let wins = pipe(
        &json!({"op":"windows","limit":24,"visibleOnly":true}),
        Duration::from_secs(6),
    )
    .await
    .unwrap_or_else(|_| json!({"items":[]}));
    let items = wins["items"].as_array().cloned().unwrap_or_default();
    let mut th = args["handle"].as_u64().unwrap_or(0);
    if th == 0 {
        if let Some(title) = pick_str(args, &["title"]) {
            let tl = title.to_ascii_lowercase();
            th = items
                .iter()
                .find(|w| {
                    w["title"]
                        .as_str()
                        .is_some_and(|s| s.to_ascii_lowercase().contains(&tl))
                })
                .and_then(|w| w["h"].as_u64())
                .unwrap_or(0);
        }
        if th == 0 {
            th = items
                .iter()
                .find(|w| w["fg"] == true)
                .and_then(|w| w["h"].as_u64())
                .unwrap_or(0);
        }
    }
    let snap_opt = if include_elems && th > 0 {
        pipe(
            &json!({"op":"snapshot","handle":th,"interactiveOnly":true,"budget":85,"timeBudgetMs":450,"warmupMs":20,"idBase":id_base}),
            Duration::from_secs(4),
        )
        .await
        .ok()
    } else {
        None
    };
    let ow = shot["outW"].as_i64().or_else(|| shot["w"].as_i64()).unwrap_or(0);
    let oh = shot["outH"].as_i64().or_else(|| shot["h"].as_i64()).unwrap_or(0);
    Ok(format_observe_fields(
        sid,
        ow,
        oh,
        shot["srcX"].as_i64().unwrap_or(0),
        shot["srcY"].as_i64().unwrap_or(0),
        shot["srcW"].as_i64().unwrap_or(ow),
        shot["srcH"].as_i64().unwrap_or(oh),
        b64,
        None,
        None,
        items,
        th,
        [0, 0, 0, 0],
        (0, 0, 0),
        snap_opt,
        None,
        None,
        0,
        false,
        full_win_list,
    ))
}

/// plan-r0108-13 / plan-r0108-14：对接 desktop-core op="zoom"，叠加物理像素坐标标尺并隔离写入 zoom_shot。
pub(super) async fn zoom_region(sid: i64, args: &V) -> Result<(String, V)> {
    let (px, py) = if let Some(el) = pick_str(args, &["element"]) {
        let found = resolve_element(sid, el)?;
        (found.cx, found.cy)
    } else {
        let (Some(rx), Some(ry)) = (args["x"].as_i64(), args["y"].as_i64()) else {
            return Err(fail(422, "desktop_zoom 需要提供 element 或 (x, y) 中心坐标"));
        };
        let cs = args["coord_space"].as_str().unwrap_or("auto");
        let (mx, my, _) = try_map_to_physical(sid, rx, ry, cs)?;
        (mx, my)
    };
    let radius = args["radius"].as_i64().unwrap_or(180).clamp(40, 1000);
    let max_dim = args["max_dim"].as_i64().unwrap_or(960).clamp(320, 1600);
    let tmp = std::env::temp_dir().join(format!(
        "cc_zoom_{}_{}.jpg",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let res = pipe(
        &json!({
            "op": "zoom",
            "x": px, "y": py,
            "radius": radius,
            "maxDim": max_dim,
            "fit": true,
            "grid": true,
            "format": "jpg",
            "quality": 82,
            "path": tmp.to_string_lossy(),
        }),
        Duration::from_secs(10),
    )
    .await?;
    let bytes = std::fs::read(&tmp).map_err(|e| fail(500, format!("读取局部放大截图失败：{e}")))?;
    let _ = std::fs::remove_file(&tmp);
    if bytes.is_empty() {
        return Err(fail(500, "局部放大截图为空"));
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    let crop_x = res["srcX"].as_i64().unwrap_or((px - radius).max(0));
    let crop_y = res["srcY"].as_i64().unwrap_or((py - radius).max(0));
    let crop_w = res["srcW"].as_i64().unwrap_or(radius * 2).max(1);
    let crop_h = res["srcH"].as_i64().unwrap_or(radius * 2).max(1);
    let ow = res["width"].as_i64().unwrap_or(crop_w).max(1);
    let oh = res["height"].as_i64().unwrap_or(crop_h).max(1);
    let scale = res["scale"]
        .as_f64()
        .unwrap_or_else(|| (ow as f64) / (crop_w as f64));

    // plan-r0108-14：仅写入隔离字段 zoom_shot，绝不覆盖整屏 full_shot。
    if let Ok(mut guard) = DESKTOP_STATE.lock() {
        let st = guard.entry(sid).or_default();
        st.zoom_shot = Some(ShotTransform {
            vx: crop_x,
            vy: crop_y,
            src_w: crop_w,
            src_h: crop_h,
            out_w: ow,
            out_h: oh,
        });
    }

    let text = format!(
        "局部高清放大完成：放大图尺寸 {ow}×{oh} px（缩放 {scale:.2}x，已叠加物理像素坐标标尺），物理裁剪区域 cropX={crop_x}, cropY={crop_y}, cropW={crop_w}, cropH={crop_h}（中心 ({px},{py})，半径 {radius}px）。按本放大图 {ow}×{oh} 像素点击必须传 coord_space=\"zoom\"；按整屏截图点击仍用 coord_space=\"image\"；按图中标尺物理像素点击传 coord_space=\"physical\"。"
    );
    let data = json!({
        "width": ow,
        "height": oh,
        "cropX": crop_x,
        "cropY": crop_y,
        "cropW": crop_w,
        "cropH": crop_h,
        "src_width": crop_w,
        "src_height": crop_h,
        "scale": scale,
        "base64": b64,
        "mime_type": "image/jpeg",
    });
    Ok((text, data))
}

