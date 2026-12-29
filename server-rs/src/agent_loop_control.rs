//! plan-core4-1228：只在已确认的单域操控段内暂时收窄工具。规划、验收和安全回退始终保留原请求。
use super::support::is_stream_visual_msg;
use crate::{agent_tools, store::*, wire::Reply};

const DESKTOP: &[&str] = &[
    "desktop_observe",
    "desktop_zoom",
    "desktop_click",
    "desktop_type",
    "desktop_keys",
    "desktop_scroll",
    "desktop_drag",
    "desktop_launch",
    "desktop_batch",
    "desktop_watch_click",
];
const BROWSER: &[&str] = &[
    "browser_tabs",
    "browser_navigate",
    "browser_snapshot",
    "browser_get_text",
    "browser_screenshot",
    "browser_click",
    "browser_type",
    "browser_press",
    "browser_scroll",
    "browser_fill",
    "browser_batch",
    "browser_recipe",
];

#[derive(Clone, Copy, PartialEq, Debug)]
pub(super) enum Domain {
    Desktop,
    Browser,
}
impl Domain {
    fn tools(self) -> &'static [&'static str] {
        match self {
            Self::Desktop => DESKTOP,
            Self::Browser => BROWSER,
        }
    }
    fn tool(name: &str) -> Option<Self> {
        let name = agent_tools::canonical_tool_name(name);
        [Self::Desktop, Self::Browser]
            .into_iter()
            .find(|d| d.tools().contains(&name))
    }
    fn explicit(req: &V) -> Option<Self> {
        let last = req["messages"]
            .as_array()?
            .iter()
            .rev()
            .find(|m| m["role"] == "user" && !is_stream_visual_msg(m))?;
        let content = &last["content"];
        let text = content
            .as_str()
            .or_else(|| content.as_array()?.iter().find_map(|v| v["text"].as_str()))?
            .trim();
        if text.chars().count() > 600
            || [
                "不要",
                "禁止",
                "不用",
                "分析",
                "代码",
                "实现",
                "开发",
                "重构",
                "测试用例",
                "验收",
                "为什么",
                "如何",
                "怎么",
                "解释",
                "修复",
                "?",
                "？",
            ]
            .iter()
            .any(|s| text.contains(s))
        {
            return None;
        }
        let desktop = [
            "操控电脑",
            "操作电脑",
            "控制电脑",
            "操作桌面",
            "桌面操控",
            "桌面点击",
            "点击桌面",
            "电脑上打开",
            "电脑上点击",
            "desktop_",
        ]
        .iter()
        .any(|k| text.contains(k));
        let browser = [
            "内置浏览器",
            "浏览器中打开",
            "浏览器打开",
            "浏览器里点击",
            "browser_",
        ]
        .iter()
        .any(|k| text.contains(k));
        if desktop == browser
            || ![
                "操控", "操作", "控制", "打开", "点击", "切换", "输入", "查找", "滚动", "访问",
                "填写", "查看", "desktop_", "browser_",
            ]
            .iter()
            .any(|k| text.contains(k))
        {
            return None;
        }
        Some(if desktop {
            Self::Desktop
        } else {
            Self::Browser
        })
    }
}

pub(super) fn fast_effort(c: &Connection, id: i64) -> Option<&'static str> {
    let raw: String = c
        .query_row(
            "SELECT reasoning_efforts FROM models WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .ok()?;
    let levels = serde_json::from_str::<Vec<String>>(&raw).ok()?;
    ["minimal", "low"]
        .into_iter()
        .find(|level| levels.iter().any(|s| s == level))
}

#[derive(Default)]
pub(super) struct State {
    active: Option<Domain>,
    still: u8,
}
impl State {
    pub(super) fn initial(req: &V) -> Self {
        Self {
            active: Domain::explicit(req),
            still: 0,
        }
    }
    pub(super) fn interrupt(&mut self) {
        *self = Self::default();
    }
    pub(super) fn prepare(&self, req: &mut V, effort: Option<&str>) -> bool {
        let Some(domain) = self.active else {
            return false;
        };
        if req["tool_choice"].is_object() || req["tool_choice"] == "none" {
            return false;
        }
        let Some(tools) = req["tools"].as_array_mut() else {
            return false;
        };
        let allowed = domain.tools();
        if !tools.iter().any(|t| {
            t["function"]["name"]
                == if domain == Domain::Desktop {
                    "desktop_observe"
                } else {
                    "browser_snapshot"
                }
        }) {
            return false;
        }
        // 保留原顺序和字段内容，按原始授权求交集，不给只读会话补写能力。
        tools.retain(|t| {
            t["function"]["name"]
                .as_str()
                .is_some_and(|n| allowed.contains(&n))
        });
        if let Some(level) = effort
            && !matches!(
                req["reasoning_effort"].as_str(),
                Some("none" | "off" | "minimal")
            )
        {
            req["reasoning_effort"] = json!(level);
        }
        true
    }
    pub(super) fn finish(&mut self, step: Step) {
        if step.blocked || step.domain.is_none() {
            self.interrupt();
            return;
        }
        self.still = if step.no_change {
            if self.active == step.domain {
                self.still.saturating_add(1)
            } else {
                1
            }
        } else {
            0
        };
        self.active = step.domain;
        if self.still >= 2 {
            self.interrupt();
        }
    }
}

#[derive(Default)]
pub(super) struct Step {
    domain: Option<Domain>,
    blocked: bool,
    no_change: bool,
}
impl Step {
    pub(super) fn record(&mut self, name: &str, ok: bool, data: &V, output: &str) {
        let domain = Domain::tool(name);
        self.blocked |= !ok
            || domain.is_none()
            || (self.domain.is_some() && self.domain != domain)
            || [
                "user_took_over",
                "mutated",
                "no_new_frame",
                "aborted",
                "popup",
                "blocked",
                "value_mismatch",
                "unknown",
                "needs_review",
            ]
            .iter()
            .any(|k| data[*k] == true)
            || [
                "检测到弹窗",
                "结果未知",
                "命中不符",
                "语义护栏拦截",
                "新窗口已转成标签",
                "需要人工确认",
            ]
            .iter()
            .any(|s| output.contains(s));
        self.no_change |= data["no_change"] == true;
        self.domain = domain;
    }
}

pub(super) fn offered(req: &V, name: &str) -> bool {
    req["tools"].as_array().is_some_and(|tools| {
        tools.iter().any(|t| {
            t["function"]["name"].as_str().is_some_and(|n| {
                agent_tools::canonical_tool_name(n) == agent_tools::canonical_tool_name(name)
            })
        })
    })
}
pub(super) fn actions_only(reply: &Reply, out: &V) -> bool {
    reply.batch.ready
        && !reply.batch.items.is_empty()
        && reply
            .batch
            .items
            .iter()
            .all(|call| Domain::tool(&call.name).is_some() && offered(out, &call.name))
}

// 只记录受控动作与时刻，不在用户角色中重复工具返回的网页内容、输入值或凭据。
pub(super) fn extract_visual(name: &str, ok: bool, data: &mut V) -> Option<V> {
    let obj = data.as_object_mut()?;
    let media = obj.remove("_media");
    let mut parts = Vec::new();
    let mime = match obj.get("mime_type").and_then(V::as_str) {
        Some("image/png") => "image/png",
        Some("image/webp") => "image/webp",
        _ => "image/jpeg",
    };
    let main = if name.starts_with("desktop_") {
        "[电脑操控实时屏幕画面]"
    } else {
        "[内置浏览器实时截图]"
    };
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let result = if !ok {
        "被拦截或未完成"
    } else if data_flag(obj, "no_change") {
        "未观察到变化"
    } else {
        "已返回"
    };
    for (key, tag, kind) in [
        ("base64", main, mime),
        (
            "filmstrip_base64",
            "[画面变化过程拼图（按时间顺序）]",
            "image/jpeg",
        ),
        ("roi_base64", "[局部变化高清图]", "image/jpeg"),
        ("point_preview_base64", "[点击已拦截，十字仅指示拟点击位置]", "image/jpeg"),
    ] {
        if let Some(V::String(b64)) = obj.remove(key)
            && !b64.is_empty()
        {
            parts.push(
                json!({"type":"text","text":format!("{tag} 时间 {millis} ms · {name} {result}")}),
            );
            parts.push(
                json!({"type":"image_url","image_url":{"url":format!("data:{kind};base64,{b64}")}}),
            );
        }
    }
    media.or_else(|| (!parts.is_empty()).then(|| json!({"role":"user","content":parts})))
}
fn data_flag(obj: &serde_json::Map<String, V>, key: &str) -> bool {
    obj.get(key).is_some_and(|v| v == true)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn request(text: &str) -> V {
        let mut tools = Vec::new();
        for k in BROWSER
            .iter()
            .chain(DESKTOP)
            .chain(["fs_write", "browser_evaluate", "run_shell"].iter())
        {
            tools.push(
                json!({"type":"function","function":{"name":k,"description":format!("说明 {k}")}}),
            );
        }
        json!({"messages":[{"role":"user","content":text}],"tools":tools,"reasoning_effort":"high"})
    }
    #[test]
    fn fast_offer_intersects_permissions_and_stays_byte_stable() {
        let req = request("请在内置浏览器打开本地报表");
        let mut state = State::initial(&req);
        let mut one = req.clone();
        assert!(state.prepare(&mut one, Some("minimal")));
        assert_eq!(one["reasoning_effort"], "minimal");
        assert_eq!(one["tools"].as_array().unwrap().len(), 12);
        assert!(
            offered(&one, "browser_click")
                && !offered(&one, "browser_evaluate")
                && !offered(&one, "desktop_keys")
        );
        let mut step = Step::default();
        step.record("browser_click", true, &json!({}), "");
        state.finish(step);
        let mut two = req.clone();
        assert!(state.prepare(&mut two, Some("low")));
        assert_eq!(one["tools"].to_string(), two["tools"].to_string());
        assert_eq!(two["reasoning_effort"], "low");
        assert_eq!(req["reasoning_effort"], "high");
        let mut readonly = req.clone();
        readonly["tools"]
            .as_array_mut()
            .unwrap()
            .retain(|t| t["function"]["name"] == "browser_snapshot");
        assert!(state.prepare(&mut readonly, None));
        assert!(!offered(&readonly, "browser_click"));
        assert_eq!(readonly["reasoning_effort"], "high");
        state.interrupt();
        assert!(!state.prepare(&mut two, None));
    }
    #[test]
    fn safe_planner_on_two_stalls_popup_interruption_or_mixed_work() {
        let req = request("请操控电脑点击桌面图标");
        for text in [
            "如何实现内置浏览器点击功能？",
            "不要操作电脑",
            "请用内置浏览器打开后修改代码",
            "最终验收桌面操控",
        ] {
            assert!(State::initial(&request(text)).active.is_none());
        }
        let mut state = State::initial(&req);
        for expected in [true, false] {
            let mut step = Step::default();
            step.record("desktop_click", true, &json!({"no_change":true}), "");
            state.finish(step);
            assert_eq!(state.active.is_some(), expected);
        }
        for (name, ok, data) in [
            ("desktop_click", true, json!({"popup":true})),
            ("desktop_click", false, json!({})),
            ("browser_click", true, json!({})),
            ("fs_write", true, json!({})),
            ("desktop_click", true, json!({"user_took_over":true})),
        ] {
            let mut step = Step::default();
            step.record("desktop_observe", true, &V::Null, "");
            step.record(name, ok, &data, "");
            state.finish(step);
            assert!(state.active.is_none());
        }
    }
    #[test]
    fn model_capabilities_drive_fast_effort() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE models(id INTEGER,reasoning_efforts TEXT);INSERT INTO models VALUES(1,'[\"low\",\"minimal\"]'),(2,'[\"high\",\"low\"]'),(3,'[]')").unwrap();
        assert_eq!(fast_effort(&db, 1), Some("minimal"));
        assert_eq!(fast_effort(&db, 2), Some("low"));
        assert_eq!(fast_effort(&db, 3), None);
        assert_eq!(fast_effort(&db, 4), None);
    }
    #[test]
    fn blocked_action_keeps_evidence_out_of_storage() {
        let mut data = json!({"base64":"AA","roi_base64":"BB","blocked":true});
        let v = extract_visual("desktop_click", false, &mut data).unwrap();
        assert!(is_stream_visual_msg(&v));
        assert!(v["content"][0]["text"].as_str().unwrap().contains("被拦截"));
        assert_eq!(data, json!({"blocked":true}));
    }
}
