//! plan-ui08-1 浏览器工具纯文本与参数格式化辅助模块。
use crate::store::*;

pub(super) fn clip(s: &str, max: usize) -> String {
    let mut out: String = s.chars().take(max).collect();
    if s.chars().count() > max {
        out.push('…');
    }
    out
}

pub(super) fn normalize_url(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() {
        return String::new();
    }
    if t.contains("://") || t.starts_with("about:") {
        return t.to_owned();
    }
    // plan-r0108-3：兼容 Windows 本地绝对路径（如 D:\foo\bar.html），自动转为 file:/// URL 供内置浏览器打开。
    let bytes = t.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/') {
        return format!("file:///{}", t.replace('\\', "/"));
    }
    if t.starts_with("localhost") || t.starts_with("127.0.0.1") || t.starts_with("[::1]") {
        format!("http://{t}")
    } else {
        format!("https://{t}")
    }
}

pub(super) fn flag(v: &V) -> bool {
    match v {
        V::Bool(b) => *b,
        V::Number(n) => n.as_i64().unwrap_or(0) != 0,
        V::String(s) => matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"),
        _ => false,
    }
}

pub(super) fn target_args(args: &V) -> V {
    let mut out = json!({});
    for k in ["ref", "selector", "text"] {
        if let Some(s) = args[k].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            out[k] = json!(s);
        }
    }
    out
}

pub(super) fn events_lines(resp: &V) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(arr) = resp["events"].as_array() {
        for ev in arr {
            match ev["type"].as_str().unwrap_or("") {
                "popup" => lines.push(format!(
                    "（新窗口已转成标签 {}：{}）",
                    ev["tab"].as_str().unwrap_or(""),
                    clip(ev["url"].as_str().unwrap_or(""), 80)
                )),
                "download" => {
                    let state = ev["state"].as_str().unwrap_or("");
                    let name = ev["filename"].as_str().unwrap_or("");
                    let path = ev["path"].as_str().unwrap_or("");
                    let zh = match state {
                        "started" => "开始下载",
                        "completed" => "下载完成",
                        "cancelled" => "下载已取消",
                        "interrupted" => "下载中断",
                        _ => state,
                    };
                    lines.push(if path.is_empty() {
                        format!("（{zh}：{name}）")
                    } else {
                        format!("（{zh}：{path}）")
                    });
                }
                _ => {}
            }
        }
    }
    lines
}

pub(super) fn click_no_change_hint(resp: &V, is_mid: bool) -> Option<String> {
    let s = &resp["settle"];
    if !is_mid
        && s["navigated"] != true
        && s["visual_frames"].as_i64() == Some(0)
        && s["mutations"].as_i64().unwrap_or(0) == 0
        && s["notices"].as_array().is_none_or(|a| a.is_empty())
        && s["added"].as_array().is_none_or(|a| a.is_empty())
        && s["text_changes"].as_array().is_none_or(|a| a.is_empty())
        && s["closed_dialog"].as_str().unwrap_or("").is_empty()
        && s["focus_changed"] != true
    {
        Some("提示：本次点击后画面与 DOM 均未检测到明显变化，请核对目标是否已命中或控件是否禁用。".into())
    } else {
        None
    }
}

pub(super) fn type_result_line(text: &str, submit: bool, do_blur: bool, resp: &V) -> String {
    let actual_note = resp["actual_value"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|v| {
            if resp["healed"] == true {
                format!("（已自动补写，当前值=\"{}\"）", clip(v, 40))
            } else {
                format!("（当前值=\"{}\"）", clip(v, 40))
            }
        })
        .unwrap_or_default();
    if submit {
        format!("已输入「{}」并回车提交{actual_note}", clip(text, 40))
    } else if do_blur {
        format!("已输入「{}」并失焦触发重算{actual_note}", clip(text, 40))
    } else {
        format!("已输入「{}」{actual_note}", clip(text, 40))
    }
}

pub(super) fn settle_lines(resp: &V) -> Vec<String> {
    let mut out = Vec::new();
    let s = &resp["settle"];
    if !s.is_object() {
        return out;
    }
    if s["navigated"] == true {
        out.push(format!(
            "页面已跳转：{} — {}",
            clip(resp["title"].as_str().unwrap_or(""), 60),
            resp["url"].as_str().unwrap_or("")
        ));
    }
    if let Some(notices) = s["notices"].as_array() {
        for n in notices.iter().take(5) {
            if let Some(t) = n["text"].as_str().filter(|x| !x.is_empty()) {
                out.push(format!("页面提示：{}", clip(t, 200)));
            }
        }
    }
    if let Some(errs) = s["net_errors"].as_array().filter(|a| !a.is_empty()) {
        for e in errs.iter().take(5) {
            out.push(format!(
                "接口错误：{} {} ({})",
                e["method"].as_str().unwrap_or("GET"),
                clip(e["url"].as_str().unwrap_or(""), 120),
                e["status"]
            ));
        }
    }
    if let Some(cerrs) = s["console_errors"].as_array().filter(|a| !a.is_empty()) {
        for c in cerrs.iter().take(3) {
            if let Some(t) = c.as_str() {
                out.push(format!("控制台报错：{}", clip(t, 200)));
            }
        }
    }
    if let Some(dlg) = s["new_dialog"].as_str().filter(|x| !x.is_empty()) {
        out.push(format!("触发弹窗：{}", clip(dlg, 200)));
    }
    if let Some(closed) = s["closed_dialog"].as_str().filter(|x| !x.is_empty()) {
        out.push(format!("弹窗已关闭：{}", clip(closed, 120)));
    }
    if let Some(tcs) = s["text_changes"].as_array().filter(|a| !a.is_empty()) {
        let items: Vec<String> = tcs.iter().take(5).filter_map(V::as_str).map(|x| clip(x, 80)).collect();
        if !items.is_empty() {
            out.push(format!("文本变化：{}", items.join("；")));
        }
    }
    if let Some(added) = s["added"].as_array().filter(|a| !a.is_empty()) {
        out.push("新出现的元素：".into());
        for row in added.iter().take(12) {
            if let Some(line) = row.as_str() {
                out.push(format!("  {line}"));
            }
        }
    }
    out
}
