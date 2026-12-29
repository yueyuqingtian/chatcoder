//! plan-ui08-1 / plan-fix24-11：工作流节点多步工具循环。
//! 探索（explore）与评估（review）节点获得工作区只读工具；执行（execute/implement）节点在只读工具基础上
//! 获得受 write_scope 约束的写入工具及受会话策略门控的命令执行能力。
use crate::{
    agent_tools::{self, PolicyVerdict, ToolContext},
    agent_tools_fs::{self, ToolOutcome},
    agent_tools_sys,
    store::*,
    wire::{Feed, Reply, SendEnd},
    workflow_checks::{command_allowed, path_in_scope},
};
use std::path::{Component, Path, PathBuf};
use tokio::sync::watch;

pub(super) enum StepEnd {
    Done(Reply, Vec<String>),
    HostStopping,
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn run_step(
    app: &crate::App,
    trace: &super::exec_trace::Scope,
    closing: &mut watch::Receiver<bool>,
    request: &mut V,
    messages: &[V],
    model_format: crate::protocol::Format,
    ta3: Option<(crate::ta3::SendBinding, i64)>,
    binding: Option<(crate::provider_transport::Binding, i64)>,
    external: Option<crate::external_dispatch::ExternalBinding>,
    feed: &Feed,
    allow_tools: bool,
    can_write: bool,
    workdir: Option<&Path>,
    write_scope: &[String],
) -> Result<StepEnd> {
    if allow_tools {
        request["tools"] = V::Array(schemas(can_write && !write_scope.is_empty()));
    }
    let is_deepseek = request["model"]
        .as_str()
        .is_some_and(|s| s.to_ascii_lowercase().contains("deepseek"));
    let mut answer = Reply::start(model_format);
    answer.ta3 = ta3.map(|(b, id)| (b, app.db.clone(), id));
    answer.binding = binding.map(|(b, id)| (b, app.db.clone(), id));
    answer.external = external;
    if allow_tools {
        answer.set_agent_tools(true);
    }
    let mut tool_written: Vec<String> = Vec::new();
    let mut tool_rounds = 0usize;
    let mut step_messages = messages.to_vec();
    loop {
        // plan-flow22-1：多轮节点不设人工步数上限，按存活状态与上下文预算自然推进。
        if tool_rounds != 0 && !trace.live(app) {
            return Ok(StepEnd::HostStopping);
        }
        compact_step_tools(&mut step_messages, trace.window);
        request["messages"] = V::Array(step_messages.clone());
        crate::agent_compact::budget::check_outbound(request, trace.window)?;
        let mut outbound = request.clone();
        if answer.ta3.is_some() {
            crate::ta3_compat::outbound(&mut outbound);
        }
        let before_text = answer.text.len();
        let before_thinking = answer.thinking.len();
        let closing_check = closing.clone();
        let response = tokio::select! {
            biased;
            _ = closing.wait_for(|closed| *closed) => None,
            result = async {
                if app.supervisor.is_closing() {
                    None
                } else {
                    Some(
                        app.engine
                            .wire
                            .send_with_admission(&outbound, &mut answer, feed, || {
                                app.supervisor.is_closing() || *closing_check.borrow() || !trace.live(app)
                            })
                            .await,
                    )
                }
            } => result,
        };
        let Some(response) = response else {
            return Ok(StepEnd::HostStopping);
        };
        if matches!(response?, SendEnd::HostClosing) {
            return Ok(StepEnd::HostStopping);
        }
        let step_text = answer.text[before_text..].to_owned();
        let step_thinking = answer.thinking[before_thinking..].to_owned();
        if !allow_tools || !answer.batch.pending() {
            // plan-subagent-flow-1：终步思考先按序落库，answer.text 仅保留最终步答复（避免拼接中间说明）。
            let _ = trace.record_text(app, "thinking", &step_thinking).await;
            if !step_text.trim().is_empty() {
                answer.text = step_text;
            }
            break;
        }
        // plan-subagent-flow-1：工具调用前先按时序落库本步思考与中间文字说明。
        let _ = trace.record_text(app, "thinking", &step_thinking).await;
        let _ = trace.record_text(app, "text", &step_text).await;
        tool_rounds += 1;
        let mut calls = std::mem::take(&mut answer.batch.items);
        calls.sort_by_key(|c| c.index);
        let mut assistant_calls = Vec::with_capacity(calls.len());
        let mut tool_results = Vec::with_capacity(calls.len());
        let dir = workdir.ok_or_else(|| fail(409, "工作流节点缺少可用工作目录"))?;
        for mut tc in calls {
            if answer.ta3.is_some() {
                crate::ta3_compat::restore_call(&mut tc.name, &mut tc.args);
            }
            let cid = if tc.id.is_empty() {
                format!("wf_call_{}_{}", tool_rounds, tc.index)
            } else {
                tc.id.clone()
            };
            let raw_args = if tc.args.trim().is_empty() { "{}" } else { tc.args.as_str() };
            let mut call_obj = json!({
                "id": cid, "type": "function",
                "function": {"name": tc.name, "arguments": raw_args}
            });
            if let Some(sig) = &tc.thought_signature {
                call_obj["thought_signature"] = json!(sig);
            }
            assistant_calls.push(call_obj);
            let parsed: V = crate::agent_loop::repair_tool_args(raw_args);
            let evidence = trace.key_for(
                &tc.name,
                (!tc.id.is_empty()).then_some(tc.id.as_str()),
                tool_rounds,
                tc.index,
                &parsed,
            );
            trace.record(app, &evidence, None).await?;
            if !trace.live(app) || *closing.borrow() {
                return Ok(StepEnd::HostStopping);
            }
            let (out, written) = execute_one(
                app,
                trace,
                dir,
                can_write,
                write_scope,
                &tc.name,
                &parsed,
            )
            .await;
            // A lost result receipt is not proof the filesystem operation did not occur. Never rerun it here.
            trace.record(app, &evidence, Some(out.ok)).await?;
            for p in written {
                if !tool_written.contains(&p) {
                    tool_written.push(p);
                }
            }
            let text = if out.ok {
                out.output
            } else if !out.error.is_empty() {
                out.error
            } else {
                "工具执行失败".into()
            };
            tool_results.push(json!({"role": "tool", "tool_call_id": cid, "name": tc.name, "content": text}));
        }
        let mut assistant_msg = json!({"role": "assistant", "content": step_text, "tool_calls": assistant_calls});
        if is_deepseek && !step_thinking.is_empty() {
            assistant_msg["reasoning_content"] = json!(step_thinking);
        }
        step_messages.push(assistant_msg);
        step_messages.extend(tool_results);
        answer.next_step();
    }
    Ok(StepEnd::Done(answer, tool_written))
}

/// plan-fix24-11：工作流节点多步读取时自动压缩较早工具输出，防止上下文超限中断长流程。
fn compact_step_tools(messages: &mut [V], window: usize) {
    let soft_bytes = (window.saturating_mul(2)).clamp(120 * 1024, 900 * 1024);
    let target_bytes = (soft_bytes * 2) / 3;
    let mut cur_len = serde_json::to_string(messages).map(|s| s.len()).unwrap_or(0);
    if cur_len <= soft_bytes {
        return;
    }
    let Some(last_assistant) = messages
        .iter()
        .rposition(|m| m["role"] == "assistant" && m["tool_calls"].is_array())
    else {
        return;
    };
    for m in messages.iter_mut().take(last_assistant).skip(2) {
        if cur_len <= target_bytes {
            break;
        }
        if m["role"] != "tool" {
            continue;
        }
        let Some(body) = m["content"].as_str() else {
            continue;
        };
        if body.len() <= 1200 || body.contains("[历史工具输出已压缩") {
            continue;
        }
        let short: String = body.chars().take(400).collect();
        let old_len = body.len();
        let compact = format!("{short}\n...[历史工具输出已压缩，原长 {old_len} 字节]");
        cur_len = cur_len.saturating_sub(old_len.saturating_sub(compact.len()));
        m["content"] = json!(compact);
    }
}

pub(super) fn schemas(writable: bool) -> Vec<V> {
    let mut out = vec![
        json!({"type":"function","function":{
            "name":"fs_list","description":"列出工作区目录及子目录条目（含文件大小，自动忽略常见构建目录）。",
            "parameters":{"type":"object","properties":{"path":{"type":"string"},"recursive":{"type":"boolean"},"max_depth":{"type":"integer"}}}
        }}),
        json!({"type":"function","function":{
            "name":"fs_read","description":"带行号读取工作区文本文件（支持 UTF-8 与 GB18030）。",
            "parameters":{"type":"object","required":["path"],"properties":{"path":{"type":"string"},"offset":{"type":"integer"},"limit":{"type":"integer"}}}
        }}),
        json!({"type":"function","function":{
            "name":"grep","description":"在工作区内按正则或纯文本搜索文件内容。",
            "parameters":{"type":"object","required":["pattern"],"properties":{"pattern":{"type":"string"},"path":{"type":"string"},"include":{"type":"string"},"case_sensitive":{"type":"boolean"},"max_matches":{"type":"integer"}}}
        }}),
        json!({"type":"function","function":{
            "name":"glob_files","description":"按通配模式查找工作区文件（返回相对路径与大小）。",
            "parameters":{"type":"object","required":["pattern"],"properties":{"pattern":{"type":"string"},"path":{"type":"string"},"max_results":{"type":"integer"}}}
        }}),
        json!({"type":"function","function":{
            "name":"codebase_search","description":"结合文件名与内容正则快速定位工作区相关代码。",
            "parameters":{"type":"object","required":["query"],"properties":{"query":{"type":"string"},"path":{"type":"string"}}}
        }}),
        json!({"type":"function","function":{
            "name":"symbol_search","description":"在项目符号索引中搜索函数、类、接口或变量。",
            "parameters":{"type":"object","required":["query"],"properties":{"query":{"type":"string"},"limit":{"type":"integer"}}}
        }}),
        json!({"type":"function","function":{
            "name":"outline","description":"获取工作区指定源码文件的结构大纲。",
            "parameters":{"type":"object","required":["path"],"properties":{"path":{"type":"string"}}}
        }}),
        json!({"type":"function","function":{
            "name":"git_status","description":"查看当前工作区 Git 状态。",
            "parameters":{"type":"object","properties":{}}
        }}),
        json!({"type":"function","function":{
            "name":"git_diff","description":"查看当前工作区 Git 差异。",
            "parameters":{"type":"object","properties":{"staged":{"type":"boolean"},"path":{"type":"string"}}}
        }}),
    ];
    if writable {
        out.extend([
            json!({"type":"function","function":{
                "name":"fs_write","description":"创建或写入授权 write_scope 范围内的文本文件。",
                "parameters":{"type":"object","required":["path","content"],"properties":{"path":{"type":"string"},"content":{"type":"string"},"mode":{"type":"string","enum":["overwrite","append"]}}}
            }}),
            json!({"type":"function","function":{
                "name":"editor_apply_diff","description":"在授权 write_scope 范围内的文件中精确替换 old_text。",
                "parameters":{"type":"object","required":["path","old_text","new_text"],"properties":{"path":{"type":"string"},"old_text":{"type":"string"},"new_text":{"type":"string"},"replace_all":{"type":"boolean"}}}
            }}),
            json!({"type":"function","function":{
                "name":"multi_edit","description":"对授权 write_scope 范围内的单文件或多文件执行原子批量替换。",
                "parameters":{"type":"object","properties":{"path":{"type":"string"},"files":{"type":"array"},"edits":{"type":"array"}}}
            }}),
            json!({"type":"function","function":{
                "name":"terminal_exec","description":"在工作区内执行命令（受会话操作授权策略与超时保护）。",
                "parameters":{"type":"object","required":["command"],"properties":{"command":{"type":"string"},"cwd":{"type":"string"},"timeout":{"type":"integer"}}}
            }}),
        ]);
    }
    out
}

fn collect_multi_edit_paths(args: &V) -> Vec<String> {
    let mut paths = Vec::new();
    let mut push = |raw: Option<&str>| {
        if let Some(p) = raw.map(str::trim).filter(|s| !s.is_empty()) {
            paths.push(p.to_owned());
        }
    };
    push(args["path"].as_str().or(args["file_path"].as_str()));
    if let Some(files) = args["files"].as_array() {
        for f in files {
            push(f["path"].as_str().or(f["file_path"].as_str()));
        }
    }
    if let Some(edits) = args["edits"].as_array() {
        for e in edits {
            push(e["path"].as_str().or(e["file_path"].as_str()));
        }
    }
    paths
}

async fn execute_one(
    app: &crate::App,
    trace: &super::exec_trace::Scope,
    workspace: &Path,
    can_write: bool,
    write_scope: &[String],
    raw_name: &str,
    args: &V,
) -> (ToolOutcome, Vec<String>) {
    let name = agent_tools::canonical_tool_name(raw_name);
    let ws = workspace.to_path_buf();
    let payload = args.clone();
    match name {
        "fs_list" | "fs_read" | "grep" | "glob_files" | "codebase_search" | "symbol_search" | "outline" => {
            let app = app.clone();
            let trace = trace.clone();
            let kind = name.to_owned();
            let out = tokio::task::spawn_blocking(move || scoped_read(&ws, &kind, &payload, &|| trace.live(&app)))
                .await
                .unwrap_or_else(|_| ToolOutcome::err("工作流只读工具线程中断"));
            (out, Vec::new())
        }
        "git_status" | "git_diff" => {
            let out = agent_tools_sys::git_readonly(workspace, name, args).await;
            (out, Vec::new())
        }
        "fs_write" | "editor_apply_diff" if can_write && !write_scope.is_empty() => {
            let raw = args["path"].as_str().or(args["file_path"].as_str()).unwrap_or("").trim();
            if raw.is_empty() {
                return (ToolOutcome::err("缺少 path 参数"), Vec::new());
            }
            let Ok(resolved) = agent_tools_fs::resolve_path(workspace, raw) else {
                return (ToolOutcome::err("目标路径非法"), Vec::new());
            };
            if resolved.outside_workspace {
                return (ToolOutcome::err("禁止写入工作区外路径"), Vec::new());
            }
            let rel = resolved.display.replace('\\', "/");
            if !path_in_scope(&rel, write_scope) {
                return (ToolOutcome::err(format!("路径「{rel}」超出本节点 write_scope 授权范围")), Vec::new());
            }
            let is_write = name == "fs_write";
            let out = tokio::task::spawn_blocking(move || {
                if is_write {
                    agent_tools_fs::fs_write(&ws, &payload)
                } else {
                    agent_tools_fs::editor_apply_diff(&ws, &payload)
                }
            })
            .await
            .unwrap_or_else(|_| ToolOutcome::err("文件写入线程异常"));
            let written = if out.ok { vec![rel] } else { Vec::new() };
            (out, written)
        }
        "multi_edit" if can_write && !write_scope.is_empty() => {
            let raw_paths = collect_multi_edit_paths(args);
            if raw_paths.is_empty() {
                return (ToolOutcome::err("缺少目标文件路径"), Vec::new());
            }
            let mut rels = Vec::with_capacity(raw_paths.len());
            for raw in raw_paths {
                let Ok(resolved) = agent_tools_fs::resolve_path(workspace, &raw) else {
                    return (ToolOutcome::err(format!("目标路径非法：{raw}")), Vec::new());
                };
                if resolved.outside_workspace {
                    return (ToolOutcome::err(format!("禁止写入工作区外路径：{raw}")), Vec::new());
                }
                let rel = resolved.display.replace('\\', "/");
                if !path_in_scope(&rel, write_scope) {
                    return (ToolOutcome::err(format!("路径「{rel}」超出本节点 write_scope 授权范围")), Vec::new());
                }
                if !rels.contains(&rel) {
                    rels.push(rel);
                }
            }
            let out = tokio::task::spawn_blocking(move || agent_tools_fs::multi_edit(&ws, &payload))
                .await
                .unwrap_or_else(|_| ToolOutcome::err("批量编辑线程异常"));
            let written = if out.ok { rels } else { Vec::new() };
            (out, written)
        }
        "terminal_exec" if can_write && !write_scope.is_empty() => {
            let Some(cmd) = args["command"].as_str().or(args["cmd"].as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
                return (ToolOutcome::err("缺少 command 参数"), Vec::new());
            };
            if let Some(raw_cwd) = args["cwd"].as_str().or(args["workdir"].as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                match agent_tools_fs::resolve_path(workspace, raw_cwd) {
                    Ok(r) if !r.outside_workspace => {}
                    _ => return (ToolOutcome::err("禁止在工作区外执行命令"), Vec::new()),
                }
            }
            let verdict = if command_allowed(cmd) {
                Ok(PolicyVerdict::Allow)
            } else {
                let ctx = ToolContext {
                    sid: trace.key.sid,
                    tid: trace.owner.turn.unwrap_or(0),
                    project_id: trace.project.unwrap_or(0),
                    workspace: workspace.to_path_buf(),
                    mode: "agent".into(),
                };
                let args_copy = args.clone();
                app.db.run(false, move |c| agent_tools::evaluate_policy(c, &ctx, "terminal_exec", &args_copy)).await
            };
            match verdict {
                Ok(PolicyVerdict::Allow) => (agent_tools_sys::terminal_exec(workspace, args).await, Vec::new()),
                Ok(PolicyVerdict::Ask) => {
                    let summary = format!("[工作流节点] {}", agent_tools::tool_summary("terminal_exec", args));
                    match app.approvals.ask_tool_call(&app.hub, trace.key.sid, "terminal_exec", args, &summary, "high").await {
                        Ok(dec) if dec.approved => (agent_tools_sys::terminal_exec(workspace, args).await, Vec::new()),
                        Ok(_) => (ToolOutcome::err("用户拒绝了工作流节点的命令执行"), Vec::new()),
                        Err(e) => (ToolOutcome::err(e.1["message"].as_str().unwrap_or("审批已关闭")), Vec::new()),
                    }
                }
                _ => (ToolOutcome::err("当前会话安全策略不允许工作流节点执行该命令"), Vec::new()),
            }
        }
        _ => (ToolOutcome::err(format!("当前工作流节点不允许调用工具：{raw_name}")), Vec::new()),
    }
}

fn is_sensitive_file(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    if n == ".env" || (n.starts_with(".env.") && !matches!(n.as_str(), ".env.example" | ".env.sample" | ".env.template")) {
        return true;
    }
    [".pem", ".key", ".pfx", ".p12", ".kdbx"].iter().any(|s| n.ends_with(s))
        || matches!(n.as_str(), "id_rsa" | "id_ed25519" | "id_ecdsa" | "id_dsa")
}

fn resolve_workspace_rel(root: &Path, raw: &str) -> std::result::Result<(PathBuf, String), String> {
    let mut s = raw.trim().replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_owned();
    }
    let s = s.trim_end_matches('/');
    if s.is_empty() || s == "." {
        return Ok((agent_tools_fs::canonical_best_effort(root), ".".into()));
    }
    let resolved = agent_tools_fs::resolve_path(root, s)?;
    if resolved.outside_workspace {
        return Err("只允许访问当前工作区内的路径".into());
    }
    let rel_path = Path::new(&resolved.display);
    if rel_path.components().any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_))) {
        return Err("只允许访问当前工作区内的相对路径".into());
    }
    let mut cur = root.to_path_buf();
    for comp in rel_path.components() {
        cur.push(comp);
        if let Ok(meta) = std::fs::symlink_metadata(&cur) {
            if is_reparse_or_symlink(&meta) {
                return Err("禁止访问符号链接或脱机挂载项".into());
            }
        }
    }
    Ok((resolved.path, resolved.display.replace('\\', "/")))
}

fn is_reparse_or_symlink(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_ATTRIBUTE_OFFLINE, FILE_ATTRIBUTE_REPARSE_POINT};
        if meta.file_attributes() & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_OFFLINE) != 0 {
            return true;
        }
    }
    false
}

// plan-fix24-11：工作区只读扫描统一支持普通文件、图片/二进制条目（带文件大小）、UTF-8/GB18030 解码及常见路径形态。
fn scoped_read(root: &Path, tool: &str, args: &V, live: &dyn Fn() -> bool) -> ToolOutcome {
    const READ_FILE_MAX: u64 = 2 * 1024 * 1024;
    let stop = || ToolOutcome::err("当前执行租约已停止");
    if !live() {
        return stop();
    }
    let raw_path = args["path"]
        .as_str()
        .or_else(|| args["file_path"].as_str())
        .or_else(|| args["dirPath"].as_str())
        .unwrap_or(".");
    if tool == "symbol_search" {
        let Some(q) = args["query"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return ToolOutcome::err("缺少 query 参数");
        };
        let limit = args["limit"].as_u64().unwrap_or(20).clamp(1, 50) as usize;
        let found: Vec<V> = crate::symbols::search_workspace(root, q, limit).unwrap_or_default();
        if found.is_empty() {
            return scoped_read(root, "grep", &json!({"pattern": q, "max_matches": 40}), live);
        }
        let lines: Vec<String> = found
            .iter()
            .map(|s| {
                format!(
                    "- [{}] {} ({}:{})",
                    s["kind"].as_str().unwrap_or("sym"),
                    s["name"].as_str().unwrap_or(""),
                    s["file_path"].as_str().unwrap_or(""),
                    s["line_start"].as_i64().unwrap_or(0)
                )
            })
            .collect();
        return ToolOutcome::ok(lines.join("\n"), json!({"count": lines.len()}));
    }
    if tool == "codebase_search" {
        let Some(q) = args["query"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return ToolOutcome::err("缺少 query 参数");
        };
        let g = scoped_read(root, "grep", &json!({"pattern": q, "path": raw_path, "max_matches": 50}), live);
        let f = scoped_read(root, "glob_files", &json!({"pattern": format!("*{q}*"), "path": raw_path, "max_results": 30}), live);
        let f_txt = if f.ok { f.output } else { f.error };
        let g_txt = if g.ok { g.output } else { g.error };
        return ToolOutcome::ok(format!("## 文件名匹配\n{f_txt}\n\n## 内容匹配\n{g_txt}"), json!({}));
    }
    let (selected, display) = match resolve_workspace_rel(root, raw_path) {
        Ok(v) => v,
        Err(msg) => return ToolOutcome::err(msg),
    };
    let Ok(meta) = std::fs::symlink_metadata(&selected) else {
        return ToolOutcome::err(format!("路径不存在：{display}"));
    };
    if is_reparse_or_symlink(&meta) {
        return ToolOutcome::err("禁止访问符号链接或脱机项");
    }
    if tool == "outline" {
        if !meta.is_file() || meta.len() > READ_FILE_MAX {
            return ToolOutcome::err("目标不是可读的普通文本文件");
        }
        if selected.file_name().and_then(|n| n.to_str()).is_some_and(is_sensitive_file) {
            return ToolOutcome::err("禁止读取私密凭据文件");
        }
        let text = match agent_tools_fs::read_text_decoded(&selected) {
            Ok(d) => d.text,
            Err(e) => return ToolOutcome::err(e),
        };
        let Ok(re) = regex::Regex::new(r"^\s*(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|class|interface|type|function|export\s+function|export\s+const|def)\s+([A-Za-z0-9_]+)") else {
            return ToolOutcome::err("大纲解析器初始化失败");
        };
        let rows: Vec<String> = text
            .lines()
            .enumerate()
            .filter_map(|(i, l)| re.captures(l).map(|c| format!("{:>4}: {} ({})", i + 1, l.trim(), &c[1])))
            .take(200)
            .collect();
        return ToolOutcome::ok(
            if rows.is_empty() { format!("{display} 未提取到结构符号") } else { rows.join("\n") },
            json!({"count": rows.len()}),
        );
    }
    if tool == "fs_read" {
        if !meta.is_file() {
            return ToolOutcome::err(format!("目标不是文件：{display}"));
        }
        if meta.len() > READ_FILE_MAX {
            return ToolOutcome::err(format!("文件过大（{} 字节），超出工作流读取上限", meta.len()));
        }
        if selected.file_name().and_then(|n| n.to_str()).is_some_and(is_sensitive_file) {
            return ToolOutcome::err("禁止读取私密凭据文件");
        }
        if agent_tools_fs::is_binary_path(&selected) {
            return ToolOutcome::err(format!("二进制文件（{} 字节），请勿按文本读取：{display}", meta.len()));
        }
        let body = match agent_tools_fs::read_text_decoded(&selected) {
            Ok(d) => crate::agent_compact::budget::safe_lines(&d.text),
            Err(e) => return ToolOutcome::err(e),
        };
        let offset = args["offset"].as_u64().unwrap_or(1).clamp(1, 1_000_000) as usize;
        let limit = args["limit"].as_u64().unwrap_or(300).clamp(1, 1000) as usize;
        let mut out = String::new();
        let mut n = 0usize;
        for (i, l) in body.lines().enumerate().skip(offset - 1).take(limit) {
            if !live() {
                return stop();
            }
            let line: String = l.chars().take(1000).collect();
            if out.len() + line.len() > 24 * 1024 {
                out.push_str("[已到输出上限]");
                break;
            }
            out.push_str(&format!("{}: {line}\n", i + 1));
            n += 1;
        }
        if out.is_empty() {
            out.push_str("（所选行范围为空）");
        }
        return ToolOutcome::ok(out, json!({"lines": n, "offset": offset, "bytes": meta.len()}));
    }
    if tool == "fs_list" && !meta.is_dir() {
        return ToolOutcome::err(format!("目标不是目录：{display}"));
    }
    let pattern = if tool == "fs_list" {
        ""
    } else {
        match args["pattern"].as_str().map(str::trim).filter(|s| !s.is_empty() && s.len() <= 500) {
            Some(p) => p,
            None => return ToolOutcome::err("缺少 pattern 参数"),
        }
    };
    let mut regex = None;
    let mut glob_pat = None;
    let mut include = None;
    if tool == "grep" {
        let cs = args["case_sensitive"].as_bool().unwrap_or(false);
        regex = regex::RegexBuilder::new(pattern)
            .case_insensitive(!cs)
            .size_limit(512 * 1024)
            .build()
            .or_else(|_| regex::RegexBuilder::new(&regex::escape(pattern)).case_insensitive(!cs).size_limit(512 * 1024).build())
            .ok();
        if regex.is_none() {
            return ToolOutcome::err("无效的搜索模式");
        }
        if let Some(inc) = args["include"].as_str().map(str::trim).filter(|s| !s.is_empty() && s.len() <= 256) {
            include = glob::Pattern::new(inc).ok();
        }
    }
    if tool == "glob_files" {
        glob_pat = glob::Pattern::new(pattern).ok();
        if glob_pat.is_none() {
            return ToolOutcome::err("无效的通配模式");
        }
    }
    let max = match tool {
        "grep" => args["max_matches"].as_u64().unwrap_or(80).clamp(1, 300) as usize,
        "glob_files" => args["max_results"].as_u64().unwrap_or(300).clamp(1, 2000) as usize,
        _ => 500usize,
    };
    let depth = args["max_depth"].as_u64().unwrap_or(if tool == "fs_list" { 4 } else { 8 }).clamp(1, 10) as usize;
    let recursive = tool != "fs_list" || args["recursive"].as_bool().unwrap_or(false);
    let mut dirq = Vec::new();
    let mut fileq = Vec::new();
    if meta.is_dir() {
        dirq.push((selected.clone(), 0usize));
    } else {
        fileq.push((selected.clone(), meta.len()));
    }
    let canon_root = agent_tools_fs::canonical_best_effort(root);
    let mut rows = Vec::<String>::new();
    let mut visits = 0usize;
    let mut clipped = false;
    let rel_of = |p: &Path| {
        let r = agent_tools_fs::relative_display(p, &canon_root);
        (!r.is_empty()).then_some(r)
    };
    while let Some((dir, level)) = dirq.pop() {
        if !live() {
            return stop();
        }
        let Ok(iter) = std::fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = iter.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for ent in entries {
            visits += 1;
            if visits > 10_000 {
                clipped = true;
                break;
            }
            let name = ent.file_name().to_string_lossy().into_owned();
            let p = ent.path();
            let Ok(m) = std::fs::symlink_metadata(&p) else { continue };
            if is_reparse_or_symlink(&m) {
                continue;
            }
            if m.is_dir() {
                if agent_tools_fs::is_ignored_dir(&name) {
                    continue;
                }
                if tool == "fs_list"
                    && let Some(r) = rel_of(&p)
                {
                    rows.push(format!("[dir] {r}"));
                }
                if recursive && level + 1 < depth {
                    dirq.push((p, level + 1));
                } else if recursive {
                    clipped = true;
                }
            } else if m.is_file() {
                fileq.push((p, m.len()));
            }
            if rows.len() >= max || fileq.len() >= 4000 {
                clipped = true;
                break;
            }
        }
        if visits > 10_000 || fileq.len() >= 4000 || rows.len() >= max {
            break;
        }
    }
    fileq.sort_by(|a, b| a.0.cmp(&b.0));
    let mut output_bytes = rows.iter().map(|r| r.len() + 1).sum::<usize>();
    let mut scanned_bytes = 0u64;
    for (p, size) in fileq {
        if !live() {
            return stop();
        }
        if rows.len() >= max || output_bytes >= 28 * 1024 {
            clipped = true;
            break;
        }
        let Some(r) = rel_of(&p) else { continue };
        let basename = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if glob_pat.as_ref().is_some_and(|g| !g.matches(&r) && !g.matches(basename))
            || include.as_ref().is_some_and(|g| !g.matches(&r) && !g.matches(basename))
        {
            continue;
        }
        if let Some(re) = &regex {
            if is_sensitive_file(basename) || agent_tools_fs::is_binary_path(&p) || size > READ_FILE_MAX {
                continue;
            }
            scanned_bytes += size;
            if scanned_bytes > 16 * 1024 * 1024 {
                clipped = true;
                break;
            }
            let Ok(decoded) = agent_tools_fs::read_text_decoded(&p) else { continue };
            for (i, line) in decoded.text.lines().enumerate() {
                if re.is_match(line) {
                    let shown: String = line.chars().take(300).collect();
                    let hit = format!("{r}:{}: {shown}", i + 1);
                    output_bytes += hit.len() + 1;
                    rows.push(hit);
                    if rows.len() >= max || output_bytes >= 28 * 1024 {
                        clipped = true;
                        break;
                    }
                }
            }
        } else {
            // plan-fix24-11：fs_list 与 glob_files 保留所有普通文件（含图片/二进制）并附带字节大小，满足目录盘点任务需求。
            let row = if tool == "fs_list" {
                format!("[file] {r} ({size} B)")
            } else {
                format!("{r} ({size} B)")
            };
            output_bytes += row.len() + 1;
            rows.push(row);
        }
    }
    let n = rows.len();
    let mut out = String::new();
    for row in &rows {
        if out.len() + row.len() > 28 * 1024 {
            clipped = true;
            break;
        }
        out.push_str(row);
        out.push('\n');
    }
    if out.is_empty() {
        out.push_str("（已扫描范围内没有匹配项）");
    }
    if clipped {
        out.push_str("\n[已到扫描或输出上限；可指定更具体子目录继续查看]");
    }
    ToolOutcome::ok(out, json!({"count": n, "truncated": clipped}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_read_lists_binary_images_with_sizes_and_handles_trailing_slashes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("pikachu")).unwrap();
        std::fs::create_dir_all(dir.path().join("ai")).unwrap();
        std::fs::write(dir.path().join("pikachu/sprite.png"), vec![0x89u8; 512]).unwrap();
        std::fs::write(dir.path().join("ai/notes.md"), "你好世界\n第二行").unwrap();
        std::fs::write(dir.path().join(".env"), "SECRET=1").unwrap();

        let listed = scoped_read(dir.path(), "fs_list", &json!({"path": "./", "recursive": true}), &|| true);
        assert!(listed.ok, "{}", listed.error);
        assert!(listed.output.contains("[file] pikachu/sprite.png (512 B)"), "{}", listed.output);
        assert!(listed.output.contains("[file] ai/notes.md"), "{}", listed.output);

        let sub = scoped_read(dir.path(), "fs_list", &json!({"path": "pikachu/", "recursive": true}), &|| true);
        assert!(sub.ok, "{}", sub.error);
        assert!(sub.output.contains("pikachu/sprite.png (512 B)"));

        let read_md = scoped_read(dir.path(), "fs_read", &json!({"path": "ai/notes.md"}), &|| true);
        assert!(read_md.ok, "{}", read_md.error);
        assert!(read_md.output.contains("1: 你好世界"));

        let read_env = scoped_read(dir.path(), "fs_read", &json!({"path": ".env"}), &|| true);
        assert!(!read_env.ok);

        let escape = scoped_read(dir.path(), "fs_list", &json!({"path": "../"}), &|| true);
        assert!(!escape.ok);
    }
}

