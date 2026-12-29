//! plan-r0108-13：内置浏览器会话状态、跨域 iframe cf_N 坐标/矩形缓存与宿主通信辅助函数。
use super::fmt_helper::target_args;
use crate::{agent_tools_fs::ToolOutcome, browser_bridge, store::*};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::Duration,
};

pub(super) const T_NAV: Duration = Duration::from_secs(40);
pub(super) const T_INPUT: Duration = Duration::from_secs(30);
pub(super) const T_KIT: Duration = Duration::from_secs(25);
pub(super) const T_CAPTURE: Duration = Duration::from_secs(30);
pub(super) const T_DEFAULT: Duration = Duration::from_secs(20);

#[derive(Clone, Default)]
pub(super) struct ShotMeta {
    pub scale: f64,
    pub kind: String, // "viewport" | "full" | "element"
    pub sx: Option<f64>,
    pub sy: Option<f64>,
    pub vw: Option<f64>,
    pub vh: Option<f64>,
    pub url: String,
}

/// plan-r0108-13 / plan-dkbw-1226：跨域 iframe 引用五层身份绑定（tab / nav_seq / frame_id / url / rect），防止导航/切标签/重排后误点旧坐标。
#[derive(Clone, Debug)]
pub(super) struct CfRef {
    pub tab: String,
    pub nav_seq: u64,
    pub frame_id: String,
    pub frame_url:String,
    pub url: String,
    pub x: f64,
    pub y: f64,
    pub label: String,
    pub frame: String,
    pub rect: Option<V>,
}

#[derive(Default)]
pub(super) struct SessionBrowserState {
    pub tab: Option<String>,
    pub shots: HashMap<String, ShotMeta>,
    pub urls: HashMap<String, String>,
    pub nav_seqs: HashMap<String, u64>,
    pub cf_refs: HashMap<String, CfRef>,
}

static BROWSER_ACTION_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub(super) fn new_browser_action_id(op: &str) -> String {
    let n = BROWSER_ACTION_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("bact_{op}_{n}")
}

pub(super) static STATES: LazyLock<Mutex<HashMap<i64, SessionBrowserState>>> =
    LazyLock::new(Default::default);

pub(crate) fn current_url(sid: i64) -> String {
    let map = STATES.lock().unwrap();
    let Some(st) = map.get(&sid) else {
        return String::new();
    };
    let Some(tab) = st.tab.as_deref() else {
        return String::new();
    };
    st.urls.get(tab).cloned().unwrap_or_default()
}

pub(super) fn current_tab_identity(sid: i64) -> (Option<String>, u64, String) {
    STATES
        .lock()
        .ok()
        .and_then(|m| {
            m.get(&sid).map(|s| {
                let t = s.tab.clone();
                let nav = t.as_deref().and_then(|id| s.nav_seqs.get(id).copied()).unwrap_or(0);
                let url = t.as_deref().and_then(|id| s.urls.get(id).cloned()).unwrap_or_default();
                (t, nav, url)
            })
        })
        .unwrap_or((None, 0, String::new()))
}

pub(super) fn lookup_cf(sid: i64, r: &str) -> Option<CfRef> {
    let guard = STATES.lock().ok()?;
    let st = guard.get(&sid)?;
    let hit = st.cf_refs.get(r)?;
    // 五层代际核验：当前 tab、nav_seq 或页面 URL 发生变化即视作失效
    if !hit.tab.is_empty() && st.tab.as_deref() != Some(hit.tab.as_str()) {
        return None;
    }
    if hit.nav_seq > 0 && st.nav_seqs.get(&hit.tab).copied().unwrap_or(0) != hit.nav_seq {
        return None;
    }
    if !hit.url.is_empty()
        && let Some(cur_u) = st.urls.get(&hit.tab)
        && !cur_u.is_empty()
        && cur_u != &hit.url
    {
        return None;
    }
    Some(hit.clone())
}

pub(super) fn extract_cf_rect(it: &V) -> Option<V> {
    if it["rect"].is_object() {
        return Some(it["rect"].clone());
    }
    let (Some(x), Some(y), Some(w), Some(h)) = (
        it["rx"].as_f64(),
        it["ry"].as_f64(),
        it["w"].as_f64().or_else(|| it["width"].as_f64()),
        it["h"].as_f64().or_else(|| it["height"].as_f64()),
    ) else {
        return None;
    };
    if w > 0.0 && h > 0.0 {
        Some(json!({"x": x, "y": y, "w": w, "h": h, "width": w, "height": h}))
    } else {
        None
    }
}

pub(super) fn attach_shot(sid: i64, resp: &V, mut outcome: ToolOutcome) -> ToolOutcome {
    let shot = &resp["settle"]["shot"];
    let w = shot["width"].as_i64().unwrap_or(0);
    let h = shot["height"].as_i64().unwrap_or(0);
    // plan-r0108-14：丢弃 0 高或极小残缺截图，杜绝回传「截图 1262×0」。
    if w >= 16
        && h >= 16
        && let Some(b64) = shot["base64"].as_str().filter(|s| !s.is_empty())
    {
        let mime = shot["mime"].as_str().unwrap_or("image/jpeg");
        remember_shot(sid, resp["tab"].as_str().unwrap_or(""), shot, "viewport");
        outcome.data["base64"] = json!(b64);
        outcome.data["mime_type"] = json!(mime);
        outcome.data["filename"] = json!(if mime.contains("png") {
            "browser-shot.png"
        } else {
            "browser-shot.jpg"
        });
        outcome.output.push_str(&format!("\n截图 {w}×{h}（视口截图）"));
    }
    outcome
}

pub(super) fn remember_shot(sid: i64, tab: &str, resp: &V, kind: &str) {
    let w = resp["width"].as_f64().unwrap_or(0.0);
    let css_w = resp["css_width"].as_f64().unwrap_or(w).max(1.0);
    let scale = if w > 0.0 { w / css_w } else { 1.0 };
    let mut map = STATES.lock().unwrap();
    let st = map.entry(sid).or_default();
    let key = if tab.is_empty() {
        st.tab.clone().unwrap_or_default()
    } else {
        tab.to_owned()
    };
    st.shots.insert(
        key,
        ShotMeta {
            scale,
            kind: kind.to_owned(),
            sx: resp["scroll"]["x"].as_f64(),
            sy: resp["scroll"]["y"].as_f64(),
            vw: resp["viewport"]["width"].as_f64(),
            vh: resp["viewport"]["height"].as_f64(),
            url: resp["page_url"]
                .as_str()
                .or(resp["url"].as_str())
                .unwrap_or("")
                .to_owned(),
        },
    );
}

pub(super) fn to_css(sid: i64, x: f64, y: f64) -> std::result::Result<(f64, f64, Option<V>), String> {
    let map = STATES.lock().unwrap();
    let Some(st) = map.get(&sid) else {
        return Ok((x, y, None));
    };
    let tab = st.tab.as_deref().unwrap_or("");
    let Some(shot) = st.shots.get(tab) else {
        return Ok((x, y, None));
    };
    if shot.kind == "element" {
        return Err("最近一次截图是单个元素的截图，图上坐标不能用于点击：请先截视口截图".into());
    }
    let scale = if shot.scale > 0.0 { shot.scale } else { 1.0 };
    let guard = json!({
        "kind": shot.kind, "sx": shot.sx, "sy": shot.sy, "vw": shot.vw, "vh": shot.vh, "url": shot.url
    });
    Ok((
        ((x / scale) * 10.0).round() / 10.0,
        ((y / scale) * 10.0).round() / 10.0,
        Some(guard),
    ))
}

pub(super) async fn call_host(
    sid: i64,
    op: &str,
    mut args: V,
    timeout_dur: Duration,
) -> std::result::Result<V, String> {
    if !browser_bridge::global().has_host() {
        return Err("没有已连接的桌面端内置浏览器宿主（请在桌面端打开并等待工作台连接就绪）".into());
    }
    if !args.is_object() {
        args = json!({});
    }
    if args.get("tab").is_none() && !op.starts_with("tabs.") {
        let prefer = STATES.lock().unwrap().get(&sid).and_then(|s| s.tab.clone());
        if let Some(p) = prefer {
            args["prefer_tab"] = json!(p);
        }
    }
    let resp = browser_bridge::global()
        .request(sid, op, args, timeout_dur)
        .await
        .map_err(|f| f.1["message"].as_str().unwrap_or("浏览器操作失败").to_owned())?;
    if !op.starts_with("tabs.list")
        && let Some(tab) = resp["tab"].as_str().filter(|s| !s.is_empty())
    {
        let mut map = STATES.lock().unwrap();
        let st = map.entry(sid).or_default();
        let tab_changed = st.tab.as_deref().is_some_and(|prev| prev != tab);
        st.tab = Some(tab.to_owned());
        let prev_nav = st.nav_seqs.get(tab).copied().unwrap_or(0);
        let new_nav = resp["nav_seq"].as_u64().unwrap_or(prev_nav);
        let nav_changed = new_nav > 0 && prev_nav > 0 && new_nav != prev_nav;
        if new_nav > 0 {
            st.nav_seqs.insert(tab.to_owned(), new_nav);
        }
        let mut url_changed = false;
        if let Some(u) = resp["url"].as_str().filter(|s| !s.is_empty()) {
            url_changed = st.urls.get(tab).is_some_and(|prev| prev != u);
            st.urls.insert(tab.to_owned(), u.to_owned());
        }
        // plan-dkbw-1226：切换标签、发生导航或 URL 变更后立即失效旧 cf_N 引用
        if tab_changed || nav_changed || url_changed {
            st.cf_refs.clear();
            st.shots.clear();
        }
    }
    Ok(resp)
}

pub(super) async fn kit(
    sid: i64,
    fn_name: &str,
    args: V,
    label: &str,
) -> std::result::Result<V, String> {
    let mut payload = json!({"fn": fn_name, "args": args});
    if !label.is_empty() {
        payload["label"] = json!(label);
    }
    let resp = call_host(sid, "kit", payload, T_KIT).await?;
    Ok(resp["value"].clone())
}

pub(super) async fn resolve_target(
    sid: i64,
    args: &V,
    prefix: &str,
) -> std::result::Result<V, String> {
    let target = target_args(args);
    if let Some(r) = target["ref"].as_str().filter(|s| s.starts_with("cf_")) {
        if let Some(hit) = lookup_cf(sid, r) {
            let mut info = json!({
                "ref": r, "x": hit.x, "y": hit.y, "is_cf": true,
                "expected_tab": hit.tab,
                "expected_nav_seq": hit.nav_seq,
                "frame_id": hit.frame_id,
                "label": format!("{}（iframe: {}）", hit.label, hit.frame),
            });
            if let Some(rect) = hit.rect {
                info["rect"] = rect;
            }
            return Ok(info);
        }
        return Err(format!("{r} 已失效（页面已导航/切换标签或过期），请重新执行 browser_snapshot 刷新跨域框架元素"));
    }
    if !target.as_object().is_some_and(|m| m.is_empty()) {
        let info = kit(sid, "resolve", target, &format!("定位{prefix}目标")).await?;
        if info["offscreen"] == true {
            return Err(format!(
                "{} 不在可视区域内且无法滚入，请先滚动或换目标",
                info["label"].as_str().unwrap_or("目标")
            ));
        }
        return Ok(info);
    }
    if let (Some(x), Some(y)) = (args["x"].as_f64(), args["y"].as_f64()) {
        let (cx, cy, guard) = to_css(sid, x, y)?;
        let mut a = json!({"x": cx, "y": cy});
        if let Some(g) = guard {
            a["shot"] = g;
        }
        let mut info =
            kit(sid, "resolve", a, &format!("{prefix}坐标 ({}, {})", cx as i64, cy as i64)).await?;
        if info["offscreen"] == true || info["x"].is_null() {
            info["x"] = json!(cx);
            info["y"] = json!(cy);
        }
        return Ok(info);
    }
    Err("需要指定目标：ref（来自 browser_snapshot）、selector、text 或 x/y 坐标".into())
}

pub(super) fn normalize_keys(raw: &str) -> Vec<String> {
    raw.split_whitespace()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

/// plan-r0108-13 / plan-dkbw-1226：解析并缓存带五层代际身份的跨域 iframe 快照元素，保留 rect 包围盒。
pub(super) fn store_cf_items_bound(
    sid: i64,
    tab: &str,
    nav_seq: u64,
    url: &str,
    items: &[V],
    text_out: &mut String,
) {
    let mut cf_map = HashMap::new();
    text_out.push_str("\n\n## 跨域 iframe 内可交互元素（可直接用 ref=\"cf_N\" 点击或输入）：");
    for (idx, it) in items.iter().enumerate() {
        let cid = format!("cf_{}", idx + 1);
        let role = it["role"].as_str().unwrap_or("element");
        let name = it["name"].as_str().unwrap_or("");
        let frame = it["frame"].as_str().unwrap_or("iframe");
        let frame_id = it["frame_id"]
            .as_str()
            .or_else(|| it["frameId"].as_str())
            .unwrap_or("")
            .to_owned();
        let cx = it["x"].as_f64().unwrap_or(0.0);
        let cy = it["y"].as_f64().unwrap_or(0.0);
        let dis = if it["disabled"] == true { " [disabled]" } else { "" };
        text_out.push_str(&format!(
            "\n- {role} \"{name}\" [{cid}]{dis}（iframe: {frame} @ {},{}）",
            cx.round() as i64,
            cy.round() as i64
        ));
        cf_map.insert(
            cid,
            CfRef {
                tab: tab.to_owned(),
                nav_seq,
                frame_id,
                frame_url:it["frame_url"].as_str().unwrap_or_default().to_owned(),
                url: url.to_owned(),
                x: cx,
                y: cy,
                label: name.to_owned(),
                frame: frame.to_owned(),
                rect: extract_cf_rect(it),
            },
        );
    }
    if let Ok(mut guard) = STATES.lock() {
        let st = guard.entry(sid).or_default();
        if !tab.is_empty() {
            st.tab = Some(tab.to_owned());
            if nav_seq > 0 {
                st.nav_seqs.insert(tab.to_owned(), nav_seq);
            }
            if !url.is_empty() {
                st.urls.insert(tab.to_owned(), url.to_owned());
            }
        }
        st.cf_refs = cf_map;
    }
}

#[allow(dead_code)]
pub(super) fn store_cf_items(sid: i64, items: &[V], text_out: &mut String) {
    let (tab, nav_seq, url) = current_tab_identity(sid);
    store_cf_items_bound(sid, tab.as_deref().unwrap_or(""), nav_seq, &url, items, text_out);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cf_ref_preserves_and_forwards_iframe_rect() {
        let items = vec![json!({
            "role": "button",
            "name": "登录",
            "frame": "auth-frame",
            "x": 240.0,
            "y": 160.0,
            "rect": {"x": 200, "y": 140, "w": 80, "h": 40}
        })];
        let mut text = String::new();
        store_cf_items(9099, &items, &mut text);
        assert!(text.contains("[cf_1]"));
        let resolved = resolve_target(9099, &json!({"ref": "cf_1"}), "点击")
            .await
            .unwrap();
        assert_eq!(resolved["is_cf"], true);
        assert_eq!(resolved["x"], 240.0);
        assert_eq!(resolved["y"], 160.0);
        assert_eq!(resolved["rect"], json!({"x": 200, "y": 140, "w": 80, "h": 40}));
        STATES.lock().unwrap().remove(&9099);
    }

    #[tokio::test]
    async fn cf_ref_invalidates_on_tab_navigation_or_url_change() {
        let sid = 9098;
        STATES.lock().unwrap().remove(&sid);
        let items = vec![json!({
            "role": "button",
            "name": "提交订单",
            "frame": "checkout",
            "frame_id": "f_42_7",
            "x": 120.0,
            "y": 80.0
        })];
        let mut text = String::new();
        store_cf_items_bound(sid, "t1", 3, "https://shop.example/pay", &items, &mut text);
        let ok = lookup_cf(sid, "cf_1").expect("匹配代际应有效");
        assert_eq!(ok.frame_id, "f_42_7");
        assert_eq!(ok.nav_seq, 3);

        // 模拟导航代数变化：旧引用必须失效
        STATES.lock().unwrap().entry(sid).or_default().nav_seqs.insert("t1".into(), 4);
        assert!(lookup_cf(sid, "cf_1").is_none(), "nav_seq 变更后 cf_1 必须失效");

        // 恢复 nav_seq 但切换 tab：必须失效
        STATES.lock().unwrap().entry(sid).or_default().nav_seqs.insert("t1".into(), 3);
        STATES.lock().unwrap().entry(sid).or_default().tab = Some("t2".into());
        assert!(lookup_cf(sid, "cf_1").is_none(), "tab 变更后 cf_1 必须失效");

        // 恢复 tab 但 URL 变更：必须失效
        STATES.lock().unwrap().entry(sid).or_default().tab = Some("t1".into());
        STATES.lock().unwrap().entry(sid).or_default().urls.insert("t1".into(), "https://shop.example/done".into());
        assert!(lookup_cf(sid, "cf_1").is_none(), "url 变更后 cf_1 必须失效");

        STATES.lock().unwrap().remove(&sid);
    }
}
