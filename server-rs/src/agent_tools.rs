//! plan-20261219-full-parity：Rust 本地智能体工具注册表、模式/权限策略裁决（exec_policy_rules）与快照记录。
use crate::{
    App,
    agent_tools_fs::{self, FileChange, ToolOutcome, resolve_path},
    agent_tools_sys,
    store::*,
};
use std::path::{Path, PathBuf};
#[path="agent_todos.rs"]
mod todos;

#[derive(Debug, Clone)]
pub struct ToolContext {
    pub sid: i64,
    pub tid: i64,
    pub project_id: i64,
    pub workspace: PathBuf,
    pub mode: String, // "agent" | "readonly" | "plan"
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PolicyVerdict {
    Allow,
    Ask,
    Deny,
}

pub fn canonical_tool_name(name: &str) -> &str {
    match name {
        "fs_grep" => "grep",
        "multi_file_edit" => "multi_edit",
        other => other,
    }
}

pub fn is_read_only(name: &str) -> bool {
    let n = canonical_tool_name(name);
    matches!(
        n,
        "fs_read"
            | "fs_list"
            | "grep"
            | "glob_files"
            | "git_status"
            | "git_diff"
            | "memory_search"
            | "skill_view"
            | "todo_write"
            | "ask_user_question"
            | "subagent_inspect"
            | "collect_results"
            | "report_to_leader"
    ) || crate::agent_tools_ext::is_ext_readonly(n)
        || crate::addon_builtins::is_db_readonly(n)
        || crate::workflow_model_tools::is_workflow_readonly(n)
        || { #[cfg(windows)] { crate::desktop_info::tools::is_desktop_readonly(n) } #[cfg(not(windows))] { false } }
}

pub fn is_supported(name: &str) -> bool {
    let n = canonical_tool_name(name);
    is_read_only(n)
        || matches!(
            n,
            "desktop_control" | "plan_workflow" | "fs_write" | "editor_apply_diff" | "multi_edit" | "terminal_exec" | "memory_write" | "web_fetch"
        )
        || crate::agent_tools_ext::is_ext_supported(n)
        || crate::subagent_runtime::is_subagent_tool(n)
        || crate::addon_builtins::is_db_tool(n)
        || crate::workflow_model_tools::is_workflow_tool(n)
        || crate::mcp_runtime::is_mcp_tool(n)
        || { #[cfg(windows)] { crate::desktop_info::tools::is_desktop_tool(n) } #[cfg(not(windows))] { false } }
}

pub fn schemas_for_mode(mode: &str, has_git: bool, allow_questions: bool) -> Vec<V> {
    // plan-fix24-11：工作流模式与智能体模式同属全量能力边界（对齐 permission-modes.json 与老版 approval_policy.py）。
    let readonly = matches!(mode, "readonly" | "plan");
    let mut out = vec![
        json!({"type":"function","function":{
            "name":"fs_list","description":"列出工作区目录内容，自动忽略常见构建目录。",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string","description":"相对工作区路径，默认根目录"},
                "recursive":{"type":"boolean"},
                "max_depth":{"type":"integer"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"fs_read","description":"带行号读取文本文件（默认 600 行，单次最多 2000 行 / 32KB）。",
            "parameters":{"type":"object","required":["path"],"properties":{
                "path":{"type":"string"},
                "offset":{"type":"integer","description":"1-based 起始行号"},
                "limit":{"type":"integer","description":"读取行数上限"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"grep","description":"在工作区内按正则或纯文本搜索文件内容。",
            "parameters":{"type":"object","required":["pattern"],"properties":{
                "pattern":{"type":"string"},
                "path":{"type":"string"},
                "include":{"type":"string","description":"文件名通配，如 *.rs 或 *.ts"},
                "case_sensitive":{"type":"boolean"},
                "context_lines":{"type":"integer"},
                "max_matches":{"type":"integer"},
                "offset":{"type":"integer"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"glob_files","description":"按通配模式查找工作区文件。",
            "parameters":{"type":"object","required":["pattern"],"properties":{
                "pattern":{"type":"string"},
                "path":{"type":"string"},
                "max_results":{"type":"integer"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"memory_search","description":"检索项目或全局历史记忆。",
            "parameters":{"type":"object","properties":{
                "query":{"type":"string"},
                "limit":{"type":"integer"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"skill_view","description":"读取已启用技能的完整说明。",
            "parameters":{"type":"object","required":["name"],"properties":{
                "name":{"type":"string"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"todo_write","description":"创建或更新当前任务步骤清单（每开始一步标记 in_progress，每完成一步立即标记 completed，结束前确保所有已完成项均为 completed）。",
            "parameters":{"type":"object","required":["todos"],"properties":{
                "todos":{"type":"array","items":{"type":"object","required":["content","status"],"properties":{
                    "owner":{"type":"integer"},"activeForm":{"type":"string"},
                    "content":{"type":"string"},
                    "status":{"type":"string","enum":["pending","in_progress","completed"]}
                }}}
            }}
        }}),
    ];
    if has_git {
        out.push(json!({"type":"function","function":{
            "name":"git_status","description":"查看工作区 Git 状态。",
            "parameters":{"type":"object","properties":{}}
        }}));
        out.push(json!({"type":"function","function":{
            "name":"git_diff","description":"查看工作区或暂存区 Git 差异。",
            "parameters":{"type":"object","properties":{
                "staged":{"type":"boolean"},
                "path":{"type":"string"}
            }}
        }}));
    }
    if !readonly {
        out.extend([
            json!({"type":"function","function":{
                "name":"fs_write","description":"创建或整体写入文本文件（会自动创建父目录）。",
                "parameters":{"type":"object","required":["path","content"],"properties":{
                    "path":{"type":"string"},
                    "content":{"type":"string"},
                    "mode":{"type":"string","enum":["overwrite","append"]}
                }}
            }}),
            json!({"type":"function","function":{
                "name":"editor_apply_diff","description":"以精确 old_text 校验局部替换文件内容。",
                "parameters":{"type":"object","required":["path","old_text","new_text"],"properties":{
                    "path":{"type":"string"},
                    "old_text":{"type":"string"},
                    "new_text":{"type":"string"},
                    "replace_all":{"type":"boolean"}
                }}
            }}),
            json!({"type":"function","function":{
                "name":"multi_edit","description":"对单个或多个文件原子执行多处文本替换：支持 { files: [{ path, edits: [{ old_text, new_text }] }] }、{ edits: [{ path, old_text, new_text }] } 或单文件 { path, edits: [...] }。全部预检通过后落盘，任一失败自动回滚已改文件。",
                "parameters":{"type":"object","properties":{
                    "path":{"type":"string"},
                    "files":{"type":"array","items":{"type":"object","required":["path"],"properties":{
                        "path":{"type":"string"},
                        "edits":{"type":"array","items":{"type":"object","required":["old_text","new_text"],"properties":{
                            "old_text":{"type":"string"},
                            "new_text":{"type":"string"},
                            "replace_all":{"type":"boolean"}
                        }}}
                    }}},
                    "edits":{"type":"array","items":{"type":"object","required":["old_text","new_text"],"properties":{
                        "path":{"type":"string"},
                        "old_text":{"type":"string"},
                        "new_text":{"type":"string"},
                        "replace_all":{"type":"boolean"}
                    }}}
                }}
            }}),
            json!({"type":"function","function":{
                "name":"terminal_exec","description":"在工作区内执行终端命令（受审批策略与超时保护）。",
                "parameters":{"type":"object","required":["command"],"properties":{
                    "command":{"type":"string"},
                    "cwd":{"type":"string"},
                    "timeout":{"type":"integer"},
                    "waitForCompletion":{"type":"boolean","description":"设为 false 时在后台启动并返回 shell_id"}
                }}
            }}),
            json!({"type":"function","function":{
                "name":"memory_write","description":"保存长期偏好或项目约定到记忆库。",
                "parameters":{"type":"object","required":["text"],"properties":{
                    "text":{"type":"string"},
                    "kind":{"type":"string"},
                    "candidate":{"type":"boolean","description":"默认 true，主动提取的记忆需用户确认。只有用户明确要求直接记住时才传 false"},
                    "scope":{"type":"string","enum":["project","global"]}
                }}
            }}),
            json!({"type":"function","function":{
                "name":"web_fetch","description":"抓取 HTTP/HTTPS 网页纯文本内容（拦截元数据地址）。",
                "parameters":{"type":"object","required":["url"],"properties":{
                    "url":{"type":"string"}
                }}
            }}),
        ]);
    }
    if allow_questions {
        out.push(crate::questions::schema());
    }
    out.extend(crate::agent_tools_ext::ext_schemas(readonly, has_git));
    out.extend(crate::subagent_runtime::subagent_schemas());
    if readonly {
        out.retain(|t| t["function"]["name"].as_str().is_some_and(is_read_only));
    }
    if matches!(mode,"agent"|"workflow") {
        out.push(json!({"type":"function","function":{
            "name":"plan_workflow","description":"按顺序提交工作流草稿，等待用户检查并启动。执行步骤必须指定可写相对路径列表，探索和复查步骤不写入文件。",
            "parameters":{"type":"object","required":["title","goal","steps"],"properties":{
                "title":{"type":"string","maxLength":40},"goal":{"type":"string","maxLength":2000},
                "steps":{"type":"array","minItems":1,"maxItems":8,"items":{"type":"object",
                    "required":["title","kind","task"],"properties":{
                        "title":{"type":"string","maxLength":40},"kind":{"type":"string","enum":["explore","execute","review","check"]},
                        "task":{"type":"string","maxLength":4000},"write_scope":{"type":"array","items":{"type":"string"}},
                        "commands":{"type":"array","items":{"type":"string"}},
                        "acceptance":{"type":"array","items":{"type":"string"}}
                    }}}
            }}
        }}));
        out.extend(crate::workflow_model_tools::schemas());
    }
    out
}

pub fn tool_summary(name: &str, args: &V) -> String {
    match name {
        "terminal_exec" => {
            let cmd = args["command"].as_str().unwrap_or("");
            let head: String = cmd.chars().take(120).collect();
            format!("执行命令：{head}")
        }
        "fs_write" | "editor_apply_diff" | "multi_edit" => {
            format!(
                "修改文件：{}",
                args["path"].as_str().or(args["file_path"].as_str()).unwrap_or("")
            )
        }
        "web_fetch" => format!("访问网页：{}", args["url"].as_str().unwrap_or("")),
        "browser_navigate" => format!("打开浏览器：{}", args["url"].as_str().or(args["action"].as_str()).unwrap_or("")),
        "browser_tabs" => format!("浏览器标签操作：{}", args["action"].as_str().unwrap_or("")),
        "browser_recipe" => format!("内置浏览器操作路线（会更新资料）：{}", args["action"].as_str().unwrap_or("")),
        "browser_screenshot" => "导航到指定页面并截图，或截取整页".into(),
        "browser_logs" => "清理内置浏览器日志".into(),
        "browser_evaluate" => "在内置浏览器页面执行脚本".into(),
        "desktop_control" => {
            let op = match args["action"].as_str() {
                Some("windows") => "读取可见窗口列表",
                Some("snapshot") => "读取可交互控件",
                Some("invoke") => "激活窗口并触发控件",
                Some("settext") => "激活窗口并填写控件",
                _ => "未知桌面操作",
            };
            format!("{} · 窗口 {} {}", op, args["handle"].as_u64().unwrap_or(0), args["automation_id"].as_str().unwrap_or(""))
        }
        #[cfg(windows)]
        n if crate::desktop_info::tools::is_desktop_tool(n) => crate::desktop_info::tools::tool_summary(n, args),
        "memory_write" => "写入长期记忆".into(),
        "start_workflow" => format!("启动工作流 #{}", args["run_id"].as_i64().or_else(|| args["program_id"].as_i64()).unwrap_or(0)),
        "resume_workflow" => format!("继续工作流 #{}", args["run_id"].as_i64().or_else(|| args["program_id"].as_i64()).unwrap_or(0)),
        "cancel_workflow" => format!("取消工作流 #{}", args["run_id"].as_i64().or_else(|| args["program_id"].as_i64()).unwrap_or(0)),
        "amend_workflow" => format!("修订工作流 #{} 步骤 {}", args["run_id"].as_i64().or_else(|| args["program_id"].as_i64()).unwrap_or(0), args["node_key"].as_str().unwrap_or("")),
        "decide_workflow" => format!("工作流 #{} 闸门裁决：{}", args["run_id"].as_i64().or_else(|| args["program_id"].as_i64()).unwrap_or(0), args["node_key"].as_str().unwrap_or("")),
        "request_write_scope" => format!("申请扩大工作流 #{} 写入范围", args["run_id"].as_i64().or_else(|| args["program_id"].as_i64()).unwrap_or(0)),
        _ => format!("调用工具：{name}"),
    }
}

pub fn target_pattern(name: &str, args: &V) -> String {
    match name {
        "terminal_exec" => args["command"]
            .as_str()
            .unwrap_or("")
            .trim()
            .chars()
            .take(180)
            .collect(),
        "fs_write" | "editor_apply_diff" | "multi_edit" | "fs_read" | "fs_list" => args["path"]
            .as_str()
            .or(args["file_path"].as_str())
            .unwrap_or("")
            .trim()
            .to_owned(),
        "desktop_control" => format!("{}:{}:{}", args["action"].as_str().unwrap_or(""),
            args["pid"].as_u64().unwrap_or(0),args["handle"].as_u64().unwrap_or(0)),
        "web_fetch" => args["url"].as_str().unwrap_or("").trim().to_owned(),
        "browser_tabs" | "browser_recipe" => format!("{name}:{}", args["action"].as_str().unwrap_or("").trim().to_ascii_lowercase()),
        _ => name.to_owned(),
    }
}

fn is_outside_target(workspace: &Path, name: &str, args: &V) -> bool {
    if !matches!(
        name,
        "fs_read" | "fs_list" | "fs_write" | "editor_apply_diff" | "multi_edit" | "grep" | "glob_files"
    ) {
        return false;
    }
    if name == "multi_edit" {
        let mut paths = Vec::new();
        if let Some(p) = args["path"].as_str().or(args["file_path"].as_str()).filter(|s| !s.trim().is_empty()) {
            paths.push(p);
        }
        if let Some(files) = args["files"].as_array() {
            for f in files {
                if let Some(p) = f["path"].as_str().or(f["file_path"].as_str()).filter(|s| !s.trim().is_empty()) {
                    paths.push(p);
                }
            }
        }
        if let Some(edits) = args["edits"].as_array() {
            for e in edits {
                if let Some(p) = e["path"].as_str().or(e["file_path"].as_str()).filter(|s| !s.trim().is_empty()) {
                    paths.push(p);
                }
            }
        }
        return paths.into_iter().any(|raw| resolve_path(workspace, raw).map(|r| r.outside_workspace).unwrap_or(false));
    }
    let raw = args["path"]
        .as_str()
        .or(args["file_path"].as_str())
        .unwrap_or("");
    if raw.trim().is_empty() {
        return false;
    }
    resolve_path(workspace, raw)
        .map(|r| r.outside_workspace)
        .unwrap_or(false)
}

fn pattern_matches(rule_pattern: &str, target: &str) -> bool {
    let p = rule_pattern.trim();
    if p.is_empty() || p == "*" {
        return true;
    }
    if let Ok(gp) = glob::Pattern::new(p)
        && gp.matches(target)
    {
        return true;
    }
    target.contains(p)
}

/// 综合模式与 `exec_policy_rules` 裁决当前工具调用是否免审、需人工确认或直接拒绝。
pub fn evaluate_policy(
    c: &Connection,
    ctx: &ToolContext,
    name: &str,
    args: &V,
) -> Result<PolicyVerdict> {
    // plan-20261229-at-mentions：引用不会扩大原有项目读取权限，显式放行规则也不能读取敏感路径。
    let project_read=matches!(canonical_tool_name(name),
        "fs_read"|"fs_list"|"outline"|"grep"|"glob_files"|"codebase_search");
    let protected=project_read && agent_tools_fs::pick_str(args,&["path","file_path","filepath"]).is_some_and(|raw|{
        crate::files::protected_path(raw) ||
            resolve_path(&ctx.workspace,raw).is_ok_and(|r|crate::files::protected_path(&r.display))
    });
    if !is_supported(name) || protected {
        return Ok(PolicyVerdict::Deny);
    }
    // plan-ui9fix23：D06 自定义权限模式严格继承基础 kind 边界与 tools 白名单，不得放大权限。
    let custom = crate::global::permission_profile(&ctx.mode);
    if let Some(ref profile) = custom
        && !profile.tools.is_empty()
        && !profile.tools.iter().any(|t| canonical_tool_name(t) == canonical_tool_name(name))
    {
        return Ok(PolicyVerdict::Deny);
    }
    let effective_kind = custom.as_ref().map(|p| p.kind.as_str()).unwrap_or(ctx.mode.as_str());
    // plan-fix24-11：工作流模式不视为只读，允许按会话授权启动、续跑、修订或取消工作流。
    let readonly = matches!(effective_kind, "readonly" | "plan");
    let observes = if crate::browser_tools::is_browser_tool(name) {
        use crate::browser_tools::BrowserAccess::{Interact, Invalid, Observe};
        match crate::browser_tools::access(name, args) {
            Observe => true,
            Interact => false,
            Invalid => return Ok(PolicyVerdict::Deny),
        }
    } else { is_read_only(name) };
    if readonly && !observes {
        return Ok(PolicyVerdict::Deny);
    }
    if name == "plan_workflow" || (name == "start_workflow" && !crate::global::limits().workflow_confirm_before_start) {
        return Ok(PolicyVerdict::Allow);
    }
    let outside = is_outside_target(&ctx.workspace, name, args);
    let target = target_pattern(name, args);
    // plan-ui02-1 执行模式控制工具集，审批模式单独决定是否询问。
    let session_mode: String = c
        .query_row(
            "SELECT coalesce(approval_mode,'ask') FROM sessions WHERE id=?1",
            [ctx.sid],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_else(|| "ask".into());
    // 优先匹配显式 exec_policy_rules（会话级 > 全局级）
    let mut stmt = c.prepare_cached(
        "SELECT session_id,tool_name,command_pattern,decision FROM exec_policy_rules
         WHERE (session_id IS NULL OR session_id=?1)
           AND (tool_name IS NULL OR tool_name='' OR tool_name=?2)
         ORDER BY CASE WHEN session_id IS NOT NULL THEN 0 ELSE 1 END, id DESC",
    )?;
    let mut rows = stmt.query(params![ctx.sid, name])?;
    while let Some(r) = rows.next()? {
        let pattern: String = r.get::<_, Option<String>>(2)?.unwrap_or_default();
        let decision: String = r.get::<_, Option<String>>(3)?.unwrap_or_default();
        if pattern_matches(&pattern, &target) {
            return Ok(match decision.as_str() {
                "allow" => PolicyVerdict::Allow,
                "deny" | "block" => PolicyVerdict::Deny,
                _ => PolicyVerdict::Ask,
            });
        }
    }
    if observes && !outside {
        return Ok(PolicyVerdict::Allow);
    }
    if name == crate::addon_builtins::EXECUTE && crate::addon_db_mcp::requires_approval(c, ctx.project_id) {
        return Ok(PolicyVerdict::Ask);
    }
    if matches!(session_mode.as_str(), "full" | "bypass" | "yolo" | "auto_all") {
        return Ok(PolicyVerdict::Allow);
    }
    if matches!(session_mode.as_str(), "auto_edit" | "auto")
        && matches!(name, "fs_write" | "editor_apply_diff" | "multi_edit" | "memory_write")
        && !outside
    {
        return Ok(PolicyVerdict::Allow);
    }
    Ok(PolicyVerdict::Ask)
}

pub fn remember_rule(
    c: &Connection,
    sid: i64,
    tool_name: &str,
    pattern: &str,
    decision: &str,
    global: bool,
) -> Result<()> {
    let scope_sid: Option<i64> = (!global).then_some(sid);
    let exists: bool = if global {
        c.query_row(
            "SELECT EXISTS(SELECT 1 FROM exec_policy_rules WHERE session_id IS NULL AND tool_name=?1 AND command_pattern=?2 AND decision=?3)",
            params![tool_name, pattern, decision],
            |r| r.get(0),
        )?
    } else {
        c.query_row(
            "SELECT EXISTS(SELECT 1 FROM exec_policy_rules WHERE session_id=?1 AND tool_name=?2 AND command_pattern=?3 AND decision=?4)",
            params![sid, tool_name, pattern, decision],
            |r| r.get(0),
        )?
    };
    if !exists {
        let added=c.execute(
            "INSERT INTO exec_policy_rules(session_id,command_pattern,decision,justification,tool_name) VALUES(?1,?2,?3,'用户批准时记住授权',?4)",
            params![scope_sid, pattern, decision, tool_name],
        )?;
        if added!=1 {return Err(fail(500,"未写入授权规则"));}
    }
    Ok(())
}

pub fn record_snapshot_change(
    c: &Connection,
    sid: i64,
    tid: i64,
    call_key: &str,
    tool: &str,
    change: &FileChange,
) -> Result<()> {
    let op = if change.is_new { "create" } else { "modify" };
    // Reserve the two formerly NULL diff-window fields only for exact
    // preimages of new native writes. Keep the established database schema
    // fingerprint and all text-review fields unchanged. All native review
    // projections filter this exact two-part marker, never legacy windows.
    let raw_before = change.before_bytes.as_ref().map(|s| format!("chatcoder:raw-preimage:v1:{s}"));
    let raw_marker = raw_before.as_ref().map(|_| "chatcoder:raw-preimage:v1");
    let inserted = c.execute(
        "INSERT INTO rollback_writes(session_id,turn_id,call_key,tool,path,op,binary,old_content,new_content,before_hash,after_hash,diff_before,diff_after)
         VALUES(?1,?2,?3,?4,?5,?6,0,?7,?8,?9,?10,?11,?12)",
        params![
            sid,
            tid,
            call_key,
            tool,
            change.rel_path,
            op,
            change.old_content,
            change.new_content,
            change.before_hash,
            change.after_hash,
            raw_before,
            raw_marker,
        ],
    )?;
    if inserted != 1 { return Err(fail(409, "文件变更记录未确认")); }
    let row = c
        .query_row(
            "SELECT file_list,new_files FROM turn_snapshots WHERE session_id=?1 AND turn_id=?2 LIMIT 1",
            params![sid, tid],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?.unwrap_or_else(|| "[]".into()),
                    r.get::<_, Option<String>>(1)?.unwrap_or_else(|| "[]".into()),
                ))
            },
        )
        .optional()?;
    let Some((fl_raw, nf_raw)) = row else {
        return Ok(());
    };
    let mut fl: Vec<V> = serde_json::from_str(&fl_raw).unwrap_or_default();
    let mut nf: Vec<V> = serde_json::from_str(&nf_raw).unwrap_or_default();
    if !fl.iter().any(|v| v.as_str() == Some(&change.rel_path)) {
        fl.push(json!(change.rel_path));
    }
    if change.is_new && !nf.iter().any(|v| v.as_str() == Some(&change.rel_path)) {
        nf.push(json!(change.rel_path));
    }
    c.execute(
        "UPDATE turn_snapshots SET file_list=?1,new_files=?2 WHERE session_id=?3 AND turn_id=?4",
        params![serde_json::to_string(&fl).unwrap_or_else(|_| "[]".into()), serde_json::to_string(&nf).unwrap_or_else(|_| "[]".into()), sid, tid],
    )?;
    Ok(())
}

pub(crate) async fn execute_tool(app: &App, ctx: &ToolContext, raw_name: &str, args: &V, mcp_binding: Option<&crate::mcp_runtime::IssuedCatalog>) -> ToolOutcome {
    let name = canonical_tool_name(raw_name);
    if crate::browser_tools::is_browser_tool(name) {
        use crate::browser_tools::BrowserAccess::{Interact, Invalid, Observe};
        match crate::browser_tools::access(name, args) {
            Observe => {}
            Interact if matches!(ctx.mode.as_str(), "agent" | "workflow") => {}
            Interact | Invalid => return ToolOutcome::err("浏览器操作不符合当前模式或参数要求"),
        }
    }
    let ws = ctx.workspace.clone();
    let payload = args.clone();
    match name {
        "desktop_control" if app.isolated && matches!(ctx.mode.as_str(), "agent" | "workflow") => {
            // plan-r0108-3 / plan-r0108-5：旧版 desktop_control 与新版 desktop_* 统一触发蓝光与动作期系统级点击穿透。
            let act = args["action"].as_str().unwrap_or("操作桌面");
            let is_pointer = matches!(act, "click" | "double_click" | "right_click" | "drag" | "scroll" | "move");
            let mut ov = json!({
                "session_id": ctx.sid, "turn_id": ctx.tid,
                "phase": if is_pointer { "acting" } else { "working" },
                "detail": format!("正在执行电脑操控：{act}"), "step": 1, "total": 1,
                "actionLock": is_pointer,
            });
            if let Some(y) = args["y"].as_i64().or_else(|| args["y1"].as_i64()) { ov["targetY"] = json!(y); }
            app.hub.publish(ctx.sid, "desktop.overlay", ov);
            let res = crate::desktop_info::control(args).await;
            if is_pointer {
                app.hub.publish(ctx.sid, "desktop.overlay", json!({
                    "session_id": ctx.sid, "turn_id": ctx.tid, "phase": "working", "actionLock": false
                }));
            }
            match res {
                Ok(reply) => ToolOutcome::ok(reply.to_string(), V::Null),
                Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("桌面操作未完成")),
            }
        }
        #[cfg(windows)]
        n if app.isolated && matches!(ctx.mode.as_str(), "agent" | "workflow") && crate::desktop_info::tools::is_desktop_tool(n) => {
            crate::desktop_info::tools::execute(app, ctx, n, args).await
        }
        "plan_workflow" => {
            let (sid,tid)=(ctx.sid,ctx.tid);
            match app.db.run(true,move|c|crate::drafts::propose(c,sid,tid,payload)).await {
                Ok(id)=>{
                    app.hub.publish(sid,"workflow.run.updated",json!({"session_id":sid,"run_id":id,"run_seq":1,"node_key":V::Null,"status":"draft"}));
                    // plan-fix24-11：关闭「开始前确认计划」时规划完直接启动（对齐设置页说明与老版 tools.py）。
                    if !crate::global::limits().workflow_confirm_before_start {
                        return match crate::workflow_entry::start_program(app, sid, id).await {
                            Ok(snap) => {
                                let st = snap["run"]["status"].as_str().unwrap_or("running");
                                ToolOutcome::ok(
                                    format!("已创建并按设置自动启动工作流（run_id={id}，状态：{st}），可用 workflow_status(run_id={id}) 跟踪进度。"),
                                    json!({"run_id": id, "status": st}),
                                )
                            }
                            Err(e) => ToolOutcome::ok(
                                format!("已创建工作流草稿（run_id={id}），但自动启动未完成：{}；可稍后调用 start_workflow(run_id={id})。", e.1["message"].as_str().unwrap_or("启动失败")),
                                json!({"run_id": id, "status": "draft"}),
                            ),
                        };
                    }
                    // plan-fix24-10：在返回给模型的文本摘要中也带出 run_id，避免模型随后无法调用 workflow_status/start_workflow。
                    ToolOutcome::ok(format!("已创建工作流草稿（run_id={id}），等待用户确认；确认后可调用 start_workflow(run_id={id}) 启动。"),json!({"run_id":id,"status":"draft"}))
                }
                Err(e)=>ToolOutcome::err(e.1["message"].as_str().unwrap_or("未能保存工作流草稿")),
            }
        }
        "fs_list" => tokio::task::spawn_blocking(move || agent_tools_fs::fs_list(&ws, &payload))
            .await
            .unwrap_or_else(|_| ToolOutcome::err("目录扫描线程异常")),
        "fs_read" => tokio::task::spawn_blocking(move || agent_tools_fs::fs_read(&ws, &payload))
            .await
            .unwrap_or_else(|_| ToolOutcome::err("文件读取线程异常")),
        "fs_write" => tokio::task::spawn_blocking(move || agent_tools_fs::fs_write(&ws, &payload))
            .await
            .unwrap_or_else(|_| ToolOutcome::err("文件写入线程异常")),
        "editor_apply_diff" => {
            tokio::task::spawn_blocking(move || agent_tools_fs::editor_apply_diff(&ws, &payload))
                .await
                .unwrap_or_else(|_| ToolOutcome::err("文件编辑线程异常"))
        }
        "multi_edit" => {
            tokio::task::spawn_blocking(move || agent_tools_fs::multi_edit(&ws, &payload))
                .await
                .unwrap_or_else(|_| ToolOutcome::err("批量编辑线程异常"))
        }
        "grep" => tokio::task::spawn_blocking(move || crate::agent_tools_search::grep(&ws, &payload))
            .await
            .unwrap_or_else(|_| ToolOutcome::err("文本搜索线程异常")),
        "glob_files" => {
            tokio::task::spawn_blocking(move || crate::agent_tools_search::glob_files(&ws, &payload))
                .await
                .unwrap_or_else(|_| ToolOutcome::err("文件匹配线程异常"))
        }
        "terminal_exec" => {
            if args["waitForCompletion"].as_bool() == Some(false) {
                crate::agent_tools_ext::background::start(app,ctx,args).await
            } else {
                agent_tools_sys::terminal_exec(&ctx.workspace, args).await
            }
        }
        "git_status" | "git_diff" => agent_tools_sys::git_readonly(&ctx.workspace, name, args).await,
        "memory_search" => agent_tools_sys::memory_search(&app.db, ctx.project_id, ctx.sid, args).await,
        "memory_write" => {
            agent_tools_sys::memory_write(&app.db, ctx.sid, ctx.tid, ctx.project_id, args).await
        }
        "skill_view" => agent_tools_sys::skill_view(&app.db, args).await,
        "todo_write" => todos::execute(app,ctx,args).await,
        "web_fetch" => agent_tools_sys::web_fetch(args).await,
        ext if crate::agent_tools_ext::is_ext_supported(ext) => {
            crate::agent_tools_ext::execute_ext(app, ctx.sid, ctx.tid, ctx.project_id, &ctx.workspace, ext, args).await
        }
        sub if crate::subagent_runtime::is_subagent_tool(sub) => {
            crate::subagent_runtime::execute(app, ctx.sid, ctx.tid, &ctx.workspace, sub, args).await
        }
        wf if crate::workflow_model_tools::is_workflow_tool(wf) => {
            crate::workflow_model_tools::execute(app, ctx.sid, wf, args, &ctx.workspace).await
        }
        crate::addon_builtins::LIST => {
            let project=ctx.project_id;
            match app.db.run(false,move|c|crate::addon_builtins::list(c,project)).await{
                Ok(items)=>ToolOutcome::ok(items.to_string(),items),
                Err(_)=>ToolOutcome::err("无法读取当前项目已启用的数据库连接"),
            }
        }
        db_tool @ (crate::addon_builtins::SCHEMA | crate::addon_builtins::QUERY | crate::addon_builtins::EXECUTE) => {
            crate::addon_db_mcp::call(&app.db, ctx.project_id, db_tool, args).await
        }
        mcp if crate::mcp_runtime::is_mcp_tool(mcp) => {
            crate::mcp_runtime::call_tool(&app.db, mcp_binding, mcp, args).await
        }
        _ => ToolOutcome::err(format!("未知工具: {name}")),
    }
}

pub fn format_policy_explanation(name: &str, detail: &V) -> V {
    let cmd = detail["command"].as_str().unwrap_or("");
    let path = detail["path"].as_str().unwrap_or("");
    let (risk, summary, advice) = match name {
        "terminal_exec" => {
            let lower = cmd.to_ascii_lowercase();
            let destructive = ["rm -rf", "remove-item", "del /s", "format ", "drop table", "git reset --hard", "git clean -f"]
                .iter()
                .any(|k| lower.contains(k));
            if destructive {
                (
                    "high",
                    "该命令包含删除、重置或破坏性系统操作风险。",
                    "请仔细核对目标路径与影响范围后再决定是否允许。",
                )
            } else {
                (
                    "medium",
                    "该命令将在项目工作目录中执行本地 Shell 指令。",
                    "确认命令内容符合预期后可允许一次，或勾选记住授权。",
                )
            }
        }
        "fs_write" | "editor_apply_diff" | "multi_edit" => (
            "medium",
            "该操作会创建或修改本地文件内容。",
            if path.is_empty() {
                "确认改动范围后允许执行；可通过回滚卡片撤销。"
            } else {
                "确认目标文件路径正确后允许执行；修改会写入本轮快照以便回滚。"
            },
        ),
        "web_fetch" => (
            "low",
            "该操作将发起一次只读 HTTP/HTTPS 网页请求并提取纯文本。",
            "仅在信任目标域名时允许访问。",
        ),
        "browser_navigate" | "browser_click" | "browser_type" | "browser_press" | "browser_drag" | "browser_fill" | "browser_clipboard" | "browser_batch" => (
            "medium",
            "该操作将在右侧面板的内置浏览器中交互操作当前网页。",
            "请确认目标网址与操作内容；执行过程在浏览器面板实时可见。",
        ),
        "browser_evaluate" => (
            "high",
            "该操作将在内置浏览器当前页面上下文中执行 JavaScript。",
            "仅在信任当前页面且明确脚本用途时允许执行。",
        ),
        _ => (
            "low",
            "该操作需要用户确认后执行。",
            "请核对工具参数后决定允许或拒绝。",
        ),
    };
    json!({
        "tool": name,
        "risk": risk,
        "summary": summary,
        "advice": advice,
        "detail": if !cmd.is_empty() { cmd } else { path },
    })
}

#[cfg(test)]
#[path="agent_tools_tests.rs"]
mod tests;
