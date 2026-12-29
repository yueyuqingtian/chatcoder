//! plan-20261219-full-parity：动态 MCP 工具运行时（stdio JSON-RPC 与 Streamable HTTP/SSE）。
//! 从数据库读取已启用的 `mcp_servers`，向 agent_loop 暴露 `mcp_<server>_<tool>` 工具并真实调用外部 MCP 服务。
use crate::{agent_tools_fs::ToolOutcome, store::*};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
    process::Stdio,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
};

#[derive(Clone, PartialEq, Eq)]
struct McpServerCfg {
    id: i64,
    name: String,
    transport: String,
    command: String,
    args: Vec<String>,
    env: HashMap<String, String>,
    url: String,
}

#[derive(Clone)]
struct McpToolEntry {
    server: McpServerCfg,
    raw_name: String,
    namespaced: String,
    description: String,
    schema: V,
}

// Each turn retains its own immutable name -> endpoint snapshot, even after a later turn refreshes.
#[derive(Default)]
pub(crate) struct Catalog {
    profile: PathBuf,
    configs: Vec<McpServerCfg>,
    entries: BTreeMap<String, McpToolEntry>,
}

static CACHE: LazyLock<Mutex<Option<(Instant, Arc<Catalog>)>>> =
    LazyLock::new(|| Mutex::new(None));

fn sanitize_ident(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub(crate) fn is_mcp_tool(name: &str) -> bool {
    name.starts_with("mcp_")
}

fn decode_optional_config<T: serde::de::DeserializeOwned + Default>(v: &V) -> serde_json::Result<Option<T>> {
    if v.is_null() { return Ok(Some(T::default())); }
    let Some(s) = v.as_str() else { return Ok(None) };
    Ok(Some(serde_json::from_str::<Option<T>>(s)?.unwrap_or_default()))
}

async fn load_configs(db: &Db) -> Result<Vec<McpServerCfg>> {
    db.run(false, |c| {
        let list = rows(
            c,
            &format!("SELECT id,name,coalesce(transport,'stdio') AS transport,coalesce(command,'') AS command,args,env,coalesce(url,'') AS url
             FROM mcp_servers WHERE is_active=1 AND transport IS NOT 'builtin' AND {} ORDER BY name,id", crate::extensions::AVAILABLE_MCP_ROW),
            [],
        )?;
        let mut out = Vec::new();
        for r in list {
            let name = r["name"].as_str().unwrap_or("").trim().to_owned();
            if name.is_empty() {
                continue;
            }
            // A damaged/imported record must not silently change the launch arguments/environment.
            let Some(id) = r["id"].as_i64() else { continue };
            let Ok(Some(args)) = decode_optional_config::<Vec<String>>(&r["args"]) else { continue };
            let Ok(Some(env)) = decode_optional_config::<HashMap<String, String>>(&r["env"]) else { continue };
            out.push(McpServerCfg {
                id, name,
                transport: r["transport"].as_str().unwrap_or("stdio").to_ascii_lowercase(),
                command: r["command"].as_str().unwrap_or("").trim().to_owned(),
                args,
                env,
                url: r["url"].as_str().unwrap_or("").trim().to_owned(),
            });
        }
        Ok(out)
    })
    .await
}

async fn rpc_stdio(cfg: &McpServerCfg, method: &str, params: V) -> Result<V> {
    if cfg.command.is_empty() {
        return Err(fail(400, "MCP 服务未配置启动命令"));
    }
    let mut cmd = Command::new(&cfg.command);
    cmd.args(&cfg.args)
        .envs(&cfg.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let mut child = cmd
        .spawn()
        .map_err(|e| fail(502, format!("启动 MCP 服务 {} 失败: {e}", cfg.name)))?;
    let mut stdin = child.stdin.take().ok_or_else(|| fail(502, "MCP stdin 不可用"))?;
    let stdout = child.stdout.take().ok_or_else(|| fail(502, "MCP stdout 不可用"))?;
    let mut lines = BufReader::new(stdout).lines();

    let send = async |stdin: &mut tokio::process::ChildStdin, msg: V| -> Result<()> {
        let mut raw = serde_json::to_vec(&msg).unwrap_or_default();
        raw.push(b'\n');
        stdin
            .write_all(&raw)
            .await
            .map_err(|e| fail(502, format!("写入 MCP 消息失败: {e}")))?;
        stdin.flush().await.map_err(|e| fail(502, format!("刷新 MCP 消息失败: {e}")))
    };
    let recv_id = async |lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>, target_id: i64| -> Result<V> {
        let deadline = tokio::time::sleep(Duration::from_secs(15));
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = &mut deadline => return Err(fail(504, format!("MCP 服务 {} 响应超时", cfg.name))),
                line = lines.next_line() => {
                    let Some(txt) = line.map_err(|e| fail(502, e.to_string()))? else {
                        return Err(fail(502, format!("MCP 服务 {} 已提前退出", cfg.name)));
                    };
                    if let Ok(v) = serde_json::from_str::<V>(&txt)
                        && let Some(result) = matching_reply(v, target_id)?
                    {
                        return Ok(result);
                    }
                }
            }
        }
    };
    send(
        &mut stdin,
        json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "chatcoder", "version": "1.0.0"}}
        }),
    )
    .await?;
    let _ = recv_id(&mut lines, 1).await?;
    send(&mut stdin, json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).await?;
    send(
        &mut stdin,
        json!({"jsonrpc": "2.0", "id": 2, "method": method, "params": params}),
    )
    .await?;
    let result = recv_id(&mut lines, 2).await;
    let _ = child.kill().await;
    result
}

// Server-initiated requests/notifications may be interleaved with the reply, even with the same id.
fn matching_reply(mut frame: V, target_id: i64) -> Result<Option<V>> {
    if frame.get("method").is_some() || frame["id"].as_i64() != Some(target_id) {
        return Ok(None);
    }
    if frame["jsonrpc"].as_str() != Some("2.0")
        || frame.get("result").is_some() == frame.get("error").is_some()
    {
        return Err(fail(502, "MCP JSON-RPC 回执无效"));
    }
    if let Some(error) = frame.get("error") {
        return Err(fail(502, error["message"].as_str().unwrap_or("MCP 调用返回错误")));
    }
    Ok(Some(frame["result"].take()))
}

fn event_reply(data: &mut String) -> Result<Option<V>> {
    if data.is_empty() { return Ok(None); }
    let frame = serde_json::from_str::<V>(data.trim());
    data.clear();
    match frame {
        Ok(v) => matching_reply(v, 1),
        Err(_) => Ok(None),
    }
}

async fn rpc_http(cfg: &McpServerCfg, method: &str, params: V) -> Result<V> {
    if cfg.url.is_empty() {
        return Err(fail(400, "MCP HTTP 服务未配置 URL"));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| fail(500, e.to_string()))?;
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
    let resp = client
        .post(&cfg.url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .json(&body)
        .send()
        .await
        .map_err(|e| fail(502, format!("MCP HTTP 请求失败: {e}")))?;
    if !resp.status().is_success() {
        return Err(fail(502, format!("MCP HTTP 返回 {}", resp.status().as_u16())));
    }
    let sse = resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("text/event-stream"));
    if !sse {
        let frame: V = resp.json().await.map_err(|_| fail(502, "MCP HTTP 响应无法解析"))?;
        return matching_reply(frame, 1)?.ok_or_else(|| fail(502, "MCP HTTP 未收到本次请求的回执"));
    }

    // A valid SSE stream need not close immediately after delivering our result.
    let mut resp = resp;
    let mut pending = Vec::<u8>::new();
    let mut data = String::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| fail(502, "MCP SSE 读取中断，本次结果未确认"))? {
        for byte in chunk {
            if byte != b'\n' {
                pending.push(byte);
                continue;
            }
            let line = std::str::from_utf8(&pending).map_err(|_| fail(502, "MCP SSE 编码无效"))?.trim_end_matches('\r');
            if line.is_empty() {
                if let Some(reply) = event_reply(&mut data)? { return Ok(reply); }
            } else if let Some(value) = line.strip_prefix("data:") {
                data.push_str(value.strip_prefix(' ').unwrap_or(value));
                data.push('\n');
            }
            pending.clear();
        }
    }
    Err(fail(502, "MCP SSE 结束，未收到本次请求的完整回执"))
}

async fn rpc(cfg: &McpServerCfg, method: &str, params: V) -> Result<V> {
    if cfg.transport == "stdio" {
        rpc_stdio(cfg, method, params).await
    } else {
        rpc_http(cfg, method, params).await
    }
}

// Quarantine ambiguous aliases instead of allowing last-write-wins dispatch.
fn register(entries: &mut BTreeMap<String, McpToolEntry>, ambiguous: &mut HashSet<String>, entry: McpToolEntry) {
    let key = &entry.namespaced;
    if crate::addon_builtins::is_db_tool(key) || ambiguous.contains(key) { return; }
    if entries.remove(key).is_some() {
        ambiguous.insert(key.clone());
        return;
    }
    entries.insert(key.clone(), entry);
}

pub(crate) struct IssuedCatalog {
    catalog: Arc<Catalog>,
    offered: HashSet<String>,
}

impl Catalog {
    pub(crate) fn offer(self: Arc<Self>, tools: &mut Vec<V>, limit: usize) -> IssuedCatalog {
        let mut offered = HashSet::new();
        for e in self.entries.values() {
            if offered.len() >= limit { break; }
            if tools.iter().any(|t| t["function"]["name"].as_str() == Some(e.namespaced.as_str())) { continue; }
            tools.push(json!({
                "type": "function",
                "function": {"name": e.namespaced, "description": e.description, "parameters": e.schema}
            }));
            offered.insert(e.namespaced.clone());
        }
        IssuedCatalog { catalog: self, offered }
    }

    fn is_current(&self, db: &Db, configs: &[McpServerCfg]) -> bool {
        self.profile == db.path && self.configs.as_slice() == configs
    }
}

pub(crate) async fn load_catalog(db: &Db) -> Arc<Catalog> {
    let Ok(configs) = load_configs(db).await else { return Arc::default() };
    if let Some((at, catalog)) = CACHE.lock().unwrap().as_ref()
        && at.elapsed() < Duration::from_secs(60) && catalog.is_current(db, &configs)
    {
        return Arc::clone(catalog);
    }
    let mut entries = BTreeMap::new();
    let mut ambiguous = HashSet::new();
    for cfg in &configs {
        if let Ok(res) = rpc(cfg, "tools/list", json!({})).await {
            for t in res["tools"].as_array().into_iter().flatten() {
                let raw_name = t["name"].as_str().unwrap_or("").trim();
                if raw_name.is_empty() { continue; }
                let ns = format!("mcp_{}_{}", sanitize_ident(&cfg.name), sanitize_ident(raw_name));
                register(&mut entries, &mut ambiguous, McpToolEntry {
                    server: cfg.clone(), raw_name: raw_name.to_owned(), namespaced: ns,
                    description: t["description"].as_str().unwrap_or("").to_owned(),
                    schema: if t["inputSchema"].is_object() {
                        t["inputSchema"].clone()
                    } else {
                        json!({"type": "object", "properties": {}})
                    },
                });
            }
        }
    }
    let catalog = Arc::new(Catalog { profile: db.path.clone(), configs, entries });
    *CACHE.lock().unwrap() = Some((Instant::now(), Arc::clone(&catalog)));
    catalog
}

pub(crate) async fn call_tool(db: &Db, issued: Option<&IssuedCatalog>, namespaced: &str, args: &V) -> ToolOutcome {
    let Some(issued) = issued.filter(|binding| binding.offered.contains(namespaced)) else {
        return ToolOutcome::err("当前回合未启用此 MCP 工具");
    };
    let catalog = &issued.catalog;
    // Never rediscover/remap an already-offered alias on a miss or after an external failure.
    let Some(entry) = catalog.entries.get(namespaced) else {
        return ToolOutcome::err("当前回合未绑定此 MCP 工具");
    };
    let Ok(configs) = load_configs(db).await else {
        return ToolOutcome::err("无法核实 MCP 配置，本次未调用");
    };
    if !catalog.is_current(db, &configs) {
        return ToolOutcome::err("MCP 连接器配置已变更，请在新回合重新选择工具；本次未调用");
    }
    match rpc(
        &entry.server,
        "tools/call",
        json!({"name": entry.raw_name, "arguments": args}),
    )
    .await
    {
        Ok(res) => {
            if !valid_tool_result(&res) {
                return ToolOutcome::err("MCP 工具回执结构无效，本次结果未确认");
            }
            let text = res["content"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|p| p["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| res.to_string());
            if res["isError"].as_bool() == Some(true) {
                ToolOutcome::err(text)
            } else {
                ToolOutcome::ok(text, json!({"mcp_server": entry.server.name, "tool": entry.raw_name}))
            }
        }
        Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("MCP 工具调用失败")),
    }
}

fn valid_tool_result(res: &V) -> bool {
    (res["content"].is_array() || (res.get("content").is_none() && res["structuredContent"].is_object()))
        && res.get("isError").is_none_or(V::is_boolean)
}

#[cfg(test)]
mod runtime_contract {
    use super::*;

    #[test]
    fn result_is_only_accepted_for_a_matching_response() {
        assert_eq!(matching_reply(json!({"jsonrpc":"2.0","id":1,"result":{}}),1).unwrap(), Some(json!({})));
        assert_eq!(matching_reply(json!({"jsonrpc":"2.0","id":2,"result":{}}),1).unwrap(), None);
        assert_eq!(matching_reply(json!({"jsonrpc":"2.0","id":1,"method":"ping"}),1).unwrap(), None);
        for frame in [json!({"id":1,"result":{}}), json!({"jsonrpc":"2.0","id":1}),
            json!({"jsonrpc":"2.0","id":1,"result":{},"error":{}})] {
            assert!(matching_reply(frame,1).is_err());
        }
        assert!(!valid_tool_result(&V::Null));
        assert!(!valid_tool_result(&json!({"content":[],"isError":"false"})));
        assert!(valid_tool_result(&json!({"content":[]})));
    }

    #[test]
    fn ambiguity_never_falls_back_to_the_last_endpoint() {
        let cfg = McpServerCfg { id: 1, name: "a".into(), transport: "stdio".into(), command: "a".into(),
            args: Vec::new(), env: HashMap::new(), url: String::new() };
        let mut entry = McpToolEntry { server: cfg, raw_name: "a b".into(), namespaced: "mcp_a_a_b".into(),
            description: String::new(), schema: json!({}) };
        let mut entries = BTreeMap::new(); let mut ambiguous = HashSet::new();
        register(&mut entries,&mut ambiguous,entry.clone());
        assert!(entries.contains_key("mcp_a_a_b"));
        entry.raw_name = "a_b".into();
        register(&mut entries,&mut ambiguous,entry.clone());
        register(&mut entries,&mut ambiguous,entry.clone());
        assert!(entries.is_empty());
        entry.namespaced = crate::addon_builtins::LIST.into();
        register(&mut entries,&mut ambiguous,entry);
        assert!(entries.is_empty());
    }
}

#[cfg(test)]
#[path = "mcp_loopback.rs"]
mod mcp_loopback;
