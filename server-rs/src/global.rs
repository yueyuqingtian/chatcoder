//! 全局偏好的兼容视图。只接受基准输入模型公开的字段；未知顶层键绝不透传给界面。
use crate::{
    input::{Input, invalid},
    store::*,
};
use std::{
    collections::HashSet,
    env,
    sync::{LazyLock, RwLock},
};
static SCHEMA: LazyLock<V> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../assets/settings-schema.json")).expect("全局偏好模型有误")
});
static RG: LazyLock<&'static str> = LazyLock::new(|| {
    let exe = if cfg!(windows) { "rg.exe" } else { "rg" };
    if env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("ripgrep").join(exe)))
        .is_some_and(|p| p.is_file())
    {
        "bundled"
    } else if env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .any(|d| d.is_absolute() && d.join(exe).is_file())
    {
        "path"
    } else {
        "none"
    }
});
#[derive(Clone, Copy)]
pub struct Runtime {
    pub cap: i64,
    pub isolated: bool,
    pub budget: i64,
    pub resume_network: bool,
    pub memory_enabled: bool,
    pub compact_ratio: f64,
    pub browser_enabled: bool,
    pub desktop_recipe_enabled: bool,
    pub desktop_controls: bool,
    pub desktop_foreground: bool,
    pub desktop_coord_mode: u8,
    pub desktop_actor_model_id: i64,
    pub global: i64,
    pub per_session: i64,
    pub per_flow: i64,
    pub temperature: f64,
    pub tool_temperature: f64,
    pub suggestions: bool,
    pub workflows: bool,
    pub subagents: bool,
    pub explore: bool,
    pub execute: bool,
    pub output: i64,
    pub sanitize_enabled: bool,
    pub approval_explain_model_id: i64,
    pub workflow_confirm_before_start: bool,
    pub workflow_require_checks: bool,
    pub workflow_auto_merge: bool,
    pub workflow_rework_confirm: bool,
    pub browser_headless: bool,
}
impl Runtime {
    fn load(data: &V) -> Self {
        let value = |key: &str, lo: i64, hi: i64| {
            data[key]
                .as_i64()
                .or_else(|| env::var(key.to_uppercase()).ok()?.parse().ok())
                .or_else(|| SCHEMA["defaults"][key].as_i64())
                .unwrap_or(lo)
                .clamp(lo, hi)
        };
        Self {
            cap: value("max_concurrent_subagents", 1, 30),
            tool_temperature:data["agent_tool_temperature"].as_f64().unwrap_or(0.3).clamp(0.,2.),
            suggestions:data["suggestion_enabled"].as_bool().unwrap_or(false),
            workflows:data["workflow_enabled"].as_bool().unwrap_or(true),
            subagents:data["subagent_enabled"].as_bool().unwrap_or(true),
            explore:data["subagent_explore_enabled"].as_bool().unwrap_or(true),
            execute:data["subagent_execute_enabled"].as_bool().unwrap_or(true),
            isolated: data["workflow_isolation_default"] == "worktree",
            resume_network: data["workflow_auto_resume_on_network"]==true,
            compact_ratio: data["auto_compact_threshold_ratio"].as_f64().filter(|v|(0.50..=0.95).contains(v)).unwrap_or(0.90),
            memory_enabled: data["memory_enabled"].as_bool().unwrap_or(true),
            browser_enabled: data["browser_enabled"].as_bool().unwrap_or(true),
            desktop_controls: data["desktop_enabled"].as_bool().unwrap_or(true)
                && data["desktop_plain_ops_enabled"].as_bool().unwrap_or(true),
            desktop_foreground: data["desktop_require_foreground"].as_bool().unwrap_or(true),
            desktop_recipe_enabled: data["desktop_recipe_enabled"].as_bool().unwrap_or(true),
            desktop_coord_mode: match data["desktop_coord_mode"].as_str().unwrap_or("auto").to_ascii_lowercase().as_str() {
                "pixel" => 1,
                "norm1000" => 2,
                _ => 0,
            },
            desktop_actor_model_id: data["desktop_actor_model_id"].as_i64().unwrap_or(0).max(0),
            budget: value("workflow_token_budget_per_run", 0, 100_000_000),
            global: value("workflow_max_concurrent_global", 0, 16),
            per_session: value("workflow_max_concurrent_per_session", 0, 16),
            per_flow: value("workflow_max_parallel_nodes_per_flow", 1, 4),
            temperature: data["agent_text_temperature"]
                .as_f64()
                .unwrap_or(0.7)
                .clamp(0., 2.),
            output: value("agent_max_output_tokens", 0, 128_000),
            sanitize_enabled: data["context_sanitize_enabled"].as_bool().unwrap_or(false),
            approval_explain_model_id: data["approval_explain_model_id"].as_i64().unwrap_or(0).max(0),
            workflow_confirm_before_start: data["workflow_confirm_before_start"].as_bool().unwrap_or(true),
            workflow_require_checks: data["workflow_require_checks"].as_bool().unwrap_or(true),
            workflow_auto_merge: data["workflow_auto_merge"].as_bool().unwrap_or(false),
            workflow_rework_confirm: data["workflow_rework_confirm"].as_bool().unwrap_or(false),
            browser_headless: data["browser_headless"].as_bool().unwrap_or(false),
        }
    }
}
// 每个独立后端进程只打开一个配置。落盘成功再发布同一代数值快照。
#[derive(Clone)]
pub struct CollabRuntime {
    pub codex_path: String,
    pub agy_path: String,
    pub agy_mode: String,
    pub agy_sandbox: bool,
    pub agy_skip_permissions: bool,
    pub member_timeout_sec: u64,
}
impl CollabRuntime {
    fn load(data: &V) -> Self {
        let mode = data["collab_agy_mode"]
            .as_str()
            .filter(|s| matches!(*s, "auto" | "accept-edits" | "plan"))
            .unwrap_or("auto")
            .to_owned();
        let timeout = data["collab_member_timeout_sec"]
            .as_u64()
            .or_else(|| SCHEMA["defaults"]["collab_member_timeout_sec"].as_u64())
            .unwrap_or(900)
            .min(7200);
        Self {
            codex_path: data["collab_codex_path"].as_str().unwrap_or("").trim().to_owned(),
            agy_path: data["collab_agy_path"].as_str().unwrap_or("").trim().to_owned(),
            agy_mode: mode,
            agy_sandbox: data["collab_agy_sandbox"] == true,
            agy_skip_permissions: data["collab_agy_skip_permissions"] == true,
            member_timeout_sec: timeout,
        }
    }
}
static LIMITS: LazyLock<RwLock<Runtime>> = LazyLock::new(|| RwLock::new(Runtime::load(&V::Null)));
static COLLAB: LazyLock<RwLock<CollabRuntime>> =
    LazyLock::new(|| RwLock::new(CollabRuntime::load(&V::Null)));
// plan-fix21-1 宿主不会继承任意进程环境，供应商和市场需读取用户已经保存的全局代理。
static HTTP_PROXY: LazyLock<RwLock<String>> = LazyLock::new(|| RwLock::new(String::new()));
// plan-r0108-2：默认 5 次渐进退避重试（5s → 10s → 20s → 30s → 60s），保障无人值守长任务稳定性。
static RETRY_INTERVALS: LazyLock<RwLock<Vec<f64>>> = LazyLock::new(|| RwLock::new(vec![5.0, 10.0, 20.0, 30.0, 60.0]));
fn parse_retry_intervals(raw: &str) -> Vec<f64> {
    raw.split([',', '，', '、', '；', ';', '\t', '\n', ' ', '\u{3000}'])
        .filter_map(|s| s.trim().parse::<f64>().ok())
        .filter(|n| (0.0..=3600.0).contains(n))
        .take(20)
        .collect()
}
// plan-tr23-1 兼容旧配置按次数截取或复用最后一个等待值，读配置时不写回用户文件。
// plan-retry-ui-23：agent_retry_count 为 null 时忽略旧字段，回退读取 agent_retry_intervals。
fn configured_retries(data: &V) -> Vec<f64> {
    let mut plan = parse_retry_intervals(data["agent_retry_intervals"].as_str().unwrap_or("5,10,20,30,60"));
    if let Some(count) = data.get("agent_retry_count").filter(|v| !v.is_null()) {
        let count = count.as_i64().or_else(|| count.as_str()?.trim().parse().ok())
            .unwrap_or(3).clamp(0, 20) as usize;
        plan.resize(count, plan.last().copied().unwrap_or(10.));
    }
    plan
}
fn retry_text(plan: Vec<f64>) -> V {
    json!(plan.into_iter().map(|n|n.to_string()).collect::<Vec<_>>().join(","))
}
pub(crate) fn retry_intervals() -> Vec<f64> {
    RETRY_INTERVALS.read().unwrap().clone()
}
pub(crate) fn http_proxy() -> Option<String> {
    let value = HTTP_PROXY.read().unwrap().clone();
    if !value.is_empty() {
        return Some(value);
    }
    ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
        .iter().filter_map(|key| env::var(key).ok()).find(|v| !v.trim().is_empty())
}
// plan-align23-1 热更新只复制用户明确使用的规则字段，避免把凭据或扩展配置带进请求。
static RULES: LazyLock<RwLock<std::collections::HashMap<String,String>>> = LazyLock::new(Default::default);
static SANITIZE_KEYWORDS: LazyLock<RwLock<Vec<String>>> = LazyLock::new(Default::default);
#[derive(Clone)]
pub(crate) struct PermissionProfile {
    pub kind: String,
    pub tools: Vec<String>,
}
static PERM_PROFILES: LazyLock<RwLock<std::collections::HashMap<String, PermissionProfile>>> = LazyLock::new(Default::default);
pub(crate) fn permission_profile(name: &str) -> Option<PermissionProfile> {
    PERM_PROFILES.read().unwrap_or_else(|e| e.into_inner()).get(name).cloned()
}
static EXPLAIN_EFFORT: LazyLock<RwLock<String>> = LazyLock::new(Default::default);
pub(crate) fn approval_explain_effort() -> String {
    EXPLAIN_EFFORT.read().unwrap_or_else(|e| e.into_inner()).clone()
}
// plan-align23-2：D05 出站内容脱敏（仅在用户开启 context_sanitize_enabled 时生效，不影响历史库正文）。
pub(crate) fn sanitize_text(input: &str) -> String {
    if !limits().sanitize_enabled {
        return input.to_owned();
    }
    let kws = SANITIZE_KEYWORDS.read().unwrap_or_else(|e| e.into_inner());
    if kws.is_empty() {
        return input.to_owned();
    }
    let mut out = input.to_owned();
    for kw in kws.iter() {
        if !kw.is_empty() {
            out = out.replace(kw.as_str(), "[已脱敏]");
        }
    }
    out
}
pub(crate) fn user_rules(root:&std::path::Path)->Vec<String>{
    let rules=RULES.read().unwrap_or_else(|e|e.into_inner());
    let key=format!("rules_workdir_{}",crate::files::plain(root));
    [("global_rules","全局规则"),(key.as_str(),"工作目录规则")].into_iter()
        .filter_map(|(k,label)|rules.get(k).map(|s|format!("# {label}\n{s}"))).collect()
}
pub fn publish(data: &V) {
    let mut rules=std::collections::HashMap::new();
    for (key,value) in data.as_object().into_iter().flatten(){
        let text=if key=="global_rules"{value.as_str()}else if key.starts_with("rules_workdir_"){value.as_str().or_else(||value["rules"].as_str())}else{None};
        if let Some(s)=text.map(str::trim).filter(|s|!s.is_empty()){
            rules.insert(key.clone(),s.chars().take(24_000).collect());
        }
    }
    *RULES.write().unwrap_or_else(|e|e.into_inner())=rules;
    let kw_list = keywords(&data["context_sanitize_keywords"])
        .as_array()
        .map(|arr| arr.iter().filter_map(V::as_str).map(str::to_owned).collect::<Vec<_>>())
        .unwrap_or_default();
    *SANITIZE_KEYWORDS.write().unwrap_or_else(|e| e.into_inner()) = kw_list;
    *EXPLAIN_EFFORT.write().unwrap_or_else(|e| e.into_inner()) =
        data["approval_explain_reasoning_effort"].as_str().unwrap_or("").trim().to_owned();
    let mut profs = std::collections::HashMap::new();
    for item in data["permission_profiles"].as_array().into_iter().flatten() {
        let name = item["name"].as_str().unwrap_or("").trim();
        let kind = item["kind"].as_str().unwrap_or("readonly").trim();
        if !name.is_empty() && matches!(kind, "readonly" | "plan" | "full") {
            let tools = item["tools"]
                .as_array()
                .map(|a| a.iter().filter_map(V::as_str).map(str::to_owned).collect())
                .unwrap_or_default();
            profs.insert(name.to_owned(), PermissionProfile { kind: kind.to_owned(), tools });
        }
    }
    *PERM_PROFILES.write().unwrap_or_else(|e| e.into_inner()) = profs;
    *HTTP_PROXY.write().unwrap() = data["http_proxy"].as_str().unwrap_or_default().trim().to_owned();
    *RETRY_INTERVALS.write().unwrap() = configured_retries(data);
    crate::rooms::configure(data);
    *LIMITS.write().unwrap() = Runtime::load(data);
    *COLLAB.write().unwrap() = CollabRuntime::load(data);
}
pub fn limits() -> Runtime {
    *LIMITS.read().unwrap()
}
pub fn browser_enabled() -> bool {
    LIMITS.read().unwrap().browser_enabled
}
pub fn desktop_recipe_enabled() -> bool {
    LIMITS.read().unwrap().desktop_recipe_enabled
}
pub fn collab_limits() -> CollabRuntime {
    COLLAB.read().unwrap().clone()
}
fn choices(k: &str) -> Option<(&'static [&'static str], bool)> {
    Some(match k {
        "terminal_shell" => (&["auto", "pwsh", "powershell", "cmd", "git-bash"], true),
        "task_notify_mode" => (&["unfocused", "always", "off"], true),
        "queue_message_mode" => (&["queue", "immediate"], true),
        "desktop_coord_mode" => (&["auto", "pixel", "norm1000"], true),
        "tool_card_default_form" => (&["capsule", "expanded"], true),
        "workflow_composition_mode" => (&["runtime", "presets_only"], false),
        "workflow_conflict_policy" => (&["queue", "ask"], false),
        "workflow_isolation_default" => (&["shared", "worktree"], false),
        "collab_default_strategy" => (&["auto","discuss","parallel","relay","orchestrated"],false),
        "collab_default_recipient" => (&["all","lead"],false),
        "collab_message_view" => (&["key","all","summary"],false),
        "collab_default_mode" => (&["relay", "parallel", "orchestrated"], false),
        "collab_codex_sandbox" => (
            &["workspace-write", "read-only", "danger-full-access"],
            false,
        ),
        "collab_codex_approval" => (&["on-request", "untrusted", "never"], false),
        "collab_agy_mode" => (&["auto", "accept-edits", "plan"], false),
        "collab_chatcoder_approval" => (&["ask", "auto", "plan"], false),
        _ => return None,
    })
}
fn string(k: &str, s: &str) -> Option<V> {
    if let Some((values, lower)) = choices(k) {
        let candidate = if lower {
            s.trim().to_lowercase()
        } else {
            s.trim().to_owned()
        };
        return Some(json!(if values.contains(&candidate.as_str()) {
            candidate.as_str()
        } else {
            values[0]
        }));
    }
    let cut = |s: &str, n: usize| V::from(s.chars().take(n).collect::<String>());
    Some(match k {
        "sandbox_mode" if !matches!(s, "workspace-write" | "read-only" | "danger-full-access") => {
            return None;
        }
        "terminal_font" => cut(s.trim(), 80),
        "agent_retry_intervals" => retry_text(parse_retry_intervals(s)),
        "community_repo" => cut(s.trim(), 120),
        "approval_explain_reasoning_effort" => V::from(s.trim()),
        "subagent_reasoning_effort" => cut(s, 20),
        "operator_subagent_effort" => cut(if s.is_empty() { "lowest" } else { s }, 20),
        "workflow_hot_files" => cut(s, 2000),
        "collab_system_prompt" => cut(s.trim(), 4000),
        "collab_codex_path" | "collab_agy_path" => V::from(s.trim()),
        _ => V::from(s),
    })
}
fn integer(k: &str, v: i64) -> V {
    let bounds = &SCHEMA["bounds"][k];
    let (lo, hi) = if let (Some(lo), Some(hi)) = (bounds[0].as_i64(), bounds[1].as_i64()) {
        (lo, hi)
    } else {
        match k {
            "agent_max_output_tokens" => (0, 128000),
            "desktop_screenshot_quality" => (10, 100),
            "desktop_screenshot_max_dim" | "subagent_model_id" => (0, i64::MAX),
            "max_concurrent_subagents" => (1, 30),
            _ => (i64::MIN, i64::MAX),
        }
    };
    json!(v.clamp(lo, hi))
}
fn keywords(v: &V) -> V {
    let mut seen = HashSet::new();
    let out = v
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(V::as_str)
        .filter_map(|s| {
            let text = s.replace('\u{200b}', "");
            let text = text
                .split([' ', '\t'])
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let text = text.trim().chars().take(80).collect::<String>();
            let text = text.trim();
            (!text.is_empty() && seen.insert(text.to_lowercase())).then(|| text.to_owned())
        })
        .take(200)
        .collect::<Vec<_>>();
    json!(out)
}
fn boolean(v: &V) -> Option<bool> {
    if let Some(b) = v.as_bool() {
        return Some(b);
    }
    if let Some(n) = v.as_i64() {
        return match n {
            1 => Some(true),
            0 => Some(false),
            _ => None,
        };
    }
    match v.as_str()?.to_lowercase().as_str() {
        "true" | "1" | "yes" | "y" | "on" | "t" => Some(true),
        "false" | "0" | "no" | "n" | "off" | "f" => Some(false),
        _ => None,
    }
}
fn normalize(k: &str, v: &V, kind: &str) -> Result<Option<V>> {
    let bad = |why| invalid("body", k, why, v.clone());
    let value = match kind {
        "str" => return Ok(string(k, v.as_str().ok_or_else(|| bad("string_type"))?)),
        "int" => integer(
            k,
            v.as_i64()
                .or_else(|| v.as_str()?.parse().ok())
                .ok_or_else(|| bad("int_parsing"))?,
        ),
        "float" => {
            let n = v
                .as_f64()
                .or_else(|| v.as_str()?.parse().ok())
                .filter(|x| x.is_finite())
                .ok_or_else(|| bad("float_parsing"))?;
            if k == "auto_compact_threshold_ratio" {
                if !(0.50..=0.95).contains(&n) {
                    return Ok(None);
                }
                V::from(format!("{n:.2}").parse::<f64>().unwrap())
            } else {
                V::from(n.clamp(0., 2.))
            }
        }
        "bool" => V::from(boolean(v).ok_or_else(|| bad("bool_parsing"))?),
        "list[str]" => {
            if !v.as_array().is_some_and(|a| a.iter().all(V::is_string)) {
                return Err(bad("list_type"));
            }
            keywords(v)
        }
        "dict[str, bool]" => {
            if !v.is_object() {
                return Err(bad("dict_type"));
            }
            let mut map = json!({});
            for key in SCHEMA["sections"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(V::as_str)
            {
                if let Some(raw) = v.get(key) {
                    map[key] = V::from(boolean(raw).ok_or_else(|| bad("bool_parsing"))?)
                }
            }
            map
        }
        _ => return Err(fail(500, "全局设置字段类型未定义")),
    };
    Ok(Some(value))
}
#[path = "collab_settings.rs"]
pub(crate) mod collaboration;
pub fn handle(data: &mut V, i: &Input) -> Result {
    let types = SCHEMA["types"].as_object().unwrap();
    if i.method == "PUT" {
        let body = i
            .body
            .as_object()
            .ok_or_else(|| invalid("body", "", "missing", V::Null))?;
        collaboration::check(data,&i.body)?;
        for (key, v) in body {
            let Some(kind) = types.get(key).and_then(V::as_str) else {
                continue;
            };
            if v.is_null() {
                match key.as_str() {
                    "context_sanitize_keywords" => {
                        data.as_object_mut().unwrap().remove(key);
                    }
                    "approval_explain_model_id" | "desktop_actor_model_id" => data[key] = json!(0),
                    "approval_explain_reasoning_effort"
                    | "community_repo"
                    | "collab_system_prompt"
                    | "collab_codex_path"
                    | "collab_agy_path" => data[key] = json!(""),
                    _ => {}
                }
            } else if let Some(n) = normalize(key, v, kind)? {
                if key=="agent_retry_intervals" {
                    data.as_object_mut().unwrap().remove("agent_retry_count");
                }
                data[key] = n
            }
        }
    }
    let mut view = SCHEMA["defaults"].clone();
    collaboration::defaults(data,&mut view);
    view["ripgrep_source"] = json!(*RG);
    for (key, kind) in types {
        if let Some(v) = data.get(key)
            && !v.is_null()
            && let Ok(Some(value)) = normalize(key, v, kind.as_str().unwrap())
        {
            view[key] = value
        }
    }
    if data.get("agent_retry_count").is_some() {
        view["agent_retry_intervals"]=retry_text(configured_retries(data));
    }
    if i.route == "/api/settings/global"
        && i.method == "GET"
        && i.query.get("include_memory_runtime").map(String::as_str) == Some("1")
    {
        // plan-fix21-1 用能力标记区分智能体主动记忆与仅支持手工编辑的旧服务。
        view["memory_runtime"] = json!({"version":1,"automatic_generation":"agent_tools"});
    }
    Ok(view)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn memory_runtime_is_opt_in_read_metadata_not_a_preference() {
        let request = |route, method: &str, flag: Option<&str>, body| Input {
            route,
            method: method.to_owned(),
            ids: Default::default(),
            query: flag.map(|value| [("include_memory_runtime".to_owned(), value.to_owned())].into())
                .unwrap_or_default(),
            body,
        };
        const GLOBAL: &str = "/api/settings/global";
        let marker = json!({"version":1,"automatic_generation":"agent_tools"});
        for saved in [true, false] {
            // A stale extension's similarly named saved value is never published by this read.
            let mut config = json!({"memory_enabled":saved,"memory_runtime":{"version":9}});
            let prior = config.clone();
            let ordinary = handle(&mut config, &request(GLOBAL, "GET", None, V::Null)).unwrap();
            for flag in [Some("0"), Some("true"), Some("01"), Some(" 1"), Some("")] {
                assert_eq!(handle(&mut config, &request(GLOBAL, "GET", flag, V::Null)).unwrap(), ordinary);
            }
            assert!(ordinary.get("memory_runtime").is_none());
            let mut opted = handle(&mut config, &request(GLOBAL, "GET", Some("1"), V::Null)).unwrap();
            assert_eq!(opted.as_object_mut().unwrap().remove("memory_runtime"), Some(marker.clone()));
            assert_eq!(opted, ordinary);
            assert_eq!(config, prior);
        }
        let mut config = json!({"memory_enabled":true});
        let write = request(GLOBAL, "PUT", Some("1"),
            json!({"memory_enabled":false,"memory_runtime":{"version":8}}));
        let receipt = handle(&mut config, &write).unwrap();
        assert_eq!(config, json!({"memory_enabled":false}));
        assert_eq!(receipt["memory_enabled"], false);
        assert!(receipt.get("memory_runtime").is_none());

        let different = request("/api/settings/rules/workdir", "GET", Some("1"), V::Null);
        assert!(handle(&mut config, &different).unwrap().get("memory_runtime").is_none());
    }

    #[test]
    fn retry_schedule_respects_migration_and_explicit_empty() {
        assert_eq!(configured_retries(&json!({})),vec![5.,10.,20.,30.,60.]);
        assert!(configured_retries(&json!({"agent_retry_intervals":""})).is_empty());
        assert!(configured_retries(&json!({"agent_retry_count":0})).is_empty());
        assert_eq!(configured_retries(&json!({"agent_retry_count":4,"agent_retry_intervals":"1， 2.5"})),
                   vec![1.,2.5,2.5,2.5]);
        assert_eq!(configured_retries(&json!({"agent_retry_count":null,"agent_retry_intervals":"10,20,30"})),
                   vec![10.,20.,30.]);
        assert_eq!(configured_retries(&json!({"agent_retry_count":99})).len(),20);
    }
    #[test]
    fn compact_settings_reach_runtime_and_request_budget() {
        let mut data = json!({});
        assert_eq!(Runtime::load(&data).compact_ratio, 0.90);
        for percent in (50..=95).step_by(5) {
            let ratio = percent as f64 / 100.;
            let input = Input {
                route: "/api/settings/global", method: "PUT".into(),
                ids: Default::default(), query: Default::default(),
                body: json!({"auto_compact_threshold_ratio":ratio}),
            };
            let settings = handle(&mut data, &input).unwrap();
            assert_eq!(settings["auto_compact_threshold_ratio"], ratio);
            let runtime = Runtime::load(&data);
            assert_eq!(crate::agent_compact::budget::threshold(1000, runtime.compact_ratio), percent*10);
        }
    }

    #[test]
    fn global_rules_are_typed() {
        assert_eq!(SCHEMA["types"].as_object().unwrap().len(), 89);
        assert_eq!(SCHEMA["types"]["desktop_actor_model_id"], "int");
        assert_eq!(
            keywords(&json!([" a\t A ", "a A", "x\u{200b}", "X"])),
            json!(["a A", "x"])
        );
        assert_eq!(
            string("task_notify_mode", " NONSENSE "),
            Some(json!("unfocused"))
        );
        assert_eq!(integer("workflow_max_parallel_nodes_per_flow", -5), 1);
        assert_eq!(
            string("agent_retry_intervals", "1， 3、0.2；-1;4000"),
            Some(json!("1,3,0.2"))
        );
    }
}
