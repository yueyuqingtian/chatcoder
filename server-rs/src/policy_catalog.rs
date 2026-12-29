//! 执行策略的候选元数据。不注册可执行工具；展示用风险标签不能代替运行时审批。
use crate::store::*;
use std::{collections::HashSet, sync::LazyLock};
static CATALOG: LazyLock<V> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../assets/policy-tools.json")).expect("候选格式无效")
});

fn risk(name: &str, description: &str, level: &str) -> &'static str {
    let reported = level.trim().to_ascii_lowercase();
    match reported.as_str() {
        "high" => "high",
        "medium" => "medium",
        "low" => "low",
        _ => {
            let text = format!("{name} {description}").to_lowercase();
            if CATALOG["keywords"]
                .as_array()
                .expect("无候选标签")
                .iter()
                .filter_map(V::as_str)
                .any(|w| text.contains(w))
            {
                "low"
            } else {
                "medium"
            }
        }
    }
}
fn large() -> Fault {
    fail(413, "工具候选清单超过读取上限")
}
pub fn catalog(c: &Connection) -> Result {
    let mut output = CATALOG["tools"].as_array().expect("无内置候选").clone();
    let mut seen: HashSet<String> = output
        .iter()
        .filter_map(|v| v["name"].as_str().map(str::to_owned))
        .collect();
    // 避免读取命令、环境、URL、输入 schema 和无关配置；先限制总字节，避免稀有损坏行拖垮请求。
    let (n,bytes):(i64,i64)=c.query_row(&format!("SELECT count(*),coalesce(sum(coalesce(octet_length(tools),0)
        +octet_length(name)+coalesce(octet_length(display_name),0)),0) FROM mcp_servers WHERE is_active=1 AND {}",crate::extensions::AVAILABLE_MCP_ROW),[],|r|Ok((r.get(0)?,r.get(1)?)))?;
    if n > 1024 || bytes > 16 * 1024 * 1024 {
        return Err(large());
    }
    let mut query = c.prepare_cached(
        &format!("SELECT name,coalesce(nullif(display_name,''),name),transport,
        CASE WHEN json_valid(tools) THEN json_array_length(tools) END,id
        FROM mcp_servers WHERE is_active=1 AND {} ORDER BY name",crate::extensions::AVAILABLE_MCP_ROW),
    )?;
    let mut members=c.prepare_cached("SELECT json_extract(value,'$.name'),json_extract(value,'$.description'),json_extract(value,'$.annotations.riskLevel')
         FROM json_each((SELECT tools FROM mcp_servers WHERE id=?)) WHERE type='object'")?;
    let mut servers = query.query([])?;
    let mut count = 0;
    while let Some(s) = servers.next()? {
        let server = s.get_ref(0)?.as_str().unwrap_or("");
        let display = s.get_ref(1)?.as_str().unwrap_or(server);
        let kind = s.get_ref(2)?.as_str().unwrap_or("");
        let total = s.get::<_, Option<i64>>(3)?.unwrap_or(0);
        count += total;
        if count > 4096 || server.len() > 512 {
            return Err(large());
        }
        let key = server.replace(['.', '-'], "_");
        let mut append = |raw: &str, description: &str, level: &str| {
            let name = format!("mcp_{key}_{}", raw.replace(['.', '-'], "_"));
            if seen.insert(name.clone()) {
                let text: String = description
                    .trim()
                    .lines()
                    .next()
                    .unwrap_or("")
                    .chars()
                    .take(80)
                    .collect();
                output
                    .push(json!({"group":"mcp","name":name,"description":text,"risk_level":level}));
            }
        };
        if total == 0 {
            if !kind.trim().eq_ignore_ascii_case("stdio") {
                append("call", &format!("调用 {display} 的 MCP 工具"), "medium")
            }
            continue;
        }
        let mut tools = members.query([s.get::<_, i64>(4)?])?;
        while let Some(t) = tools.next()? {
            let name = t.get_ref(0)?.as_str().unwrap_or("");
            if name.is_empty() {
                continue;
            }
            if name.len() > 512 {
                return Err(large());
            }
            let raw = t.get_ref(1)?.as_str().unwrap_or("");
            let desc = if raw.is_empty() {
                format!("MCP 工具: {name} (来自 {server})")
            } else {
                raw.to_owned()
            };
            let level = t.get_ref(2)?.as_str().unwrap_or("");
            append(name, &desc, risk(name, raw, level));
        }
    }
    Ok(V::Array(output))
}
