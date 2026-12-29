//! plan-20261219-full-parity：Rust 本地智能体系统工具（terminal_exec / git_status / git_diff / memory_search / memory_write / skill_view / todo_write / web_fetch）。
use crate::{
    agent_tools_fs::{ToolOutcome, pick_str, resolve_path},
    store::*,
};
use encoding_rs::GB18030;
use std::{
    path::Path,
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::process::Command;

const DEFAULT_TIMEOUT_SECS: u64 = 60;
const MAX_TIMEOUT_SECS: u64 = 300;
const MAX_OUTPUT_BYTES: usize = 32 * 1024;
const MAX_FETCH_BYTES: usize = 256 * 1024;

fn decode_bytes(raw: &[u8]) -> String {
    match std::str::from_utf8(raw) {
        Ok(s) => s.to_owned(),
        Err(_) => {
            let (cow, _, _) = GB18030.decode(raw);
            cow.into_owned()
        }
    }
}

fn truncate_utf8(mut text: String, limit: usize) -> (String, bool) {
    if text.len() <= limit {
        return (text, false);
    }
    // plan-subagent-fix-1229：先按 UTF-8 字符边界回退再截断，避免 git_diff/terminal_exec/web_fetch 中文输出 panic。
    text.truncate(text.floor_char_boundary(limit));
    (text, true)
}

fn shell_command(command: &str) -> Command {
    if cfg!(windows) {
        let mut cmd = Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            command,
        ]);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd
    } else {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", command]);
        cmd
    }
}

pub async fn terminal_exec(workspace: &Path, args: &V) -> ToolOutcome {
    let Some(command) = pick_str(args, &["command", "cmd"]) else {
        return ToolOutcome::err("缺少 command 参数");
    };
    let cwd = if let Some(raw_cwd) = pick_str(args, &["cwd", "workdir"]) {
        match resolve_path(workspace, raw_cwd) {
            Ok(r) if r.path.is_dir() => r.path,
            Ok(r) => return ToolOutcome::err(format!("工作目录不存在: {}", r.display)),
            Err(e) => return ToolOutcome::err(e),
        }
    } else {
        workspace.to_path_buf()
    };
    let timeout_secs = args
        .get("timeout")
        .and_then(V::as_u64)
        .unwrap_or(DEFAULT_TIMEOUT_SECS)
        .clamp(5, MAX_TIMEOUT_SECS);
    let started = Instant::now();
    let mut cmd = shell_command(command);
    cmd.current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return ToolOutcome::err(format!("启动命令失败: {e}")),
    };
    let output = match tokio::time::timeout(
        Duration::from_secs(timeout_secs),
        child.wait_with_output(),
    )
    .await
    {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => return ToolOutcome::err(format!("命令执行失败: {e}")),
        Err(_) => {
            return ToolOutcome::err(format!("命令执行超时（>{timeout_secs}s），已终止子进程"));
        }
    };
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let code = output.status.code().unwrap_or(-1);
    let stdout = decode_bytes(&output.stdout);
    let stderr = decode_bytes(&output.stderr);
    let mut combined = String::new();
    if !stdout.is_empty() {
        combined.push_str(&stdout);
    }
    if !stderr.is_empty() {
        if !combined.is_empty() && !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str("[stderr]\n");
        combined.push_str(&stderr);
    }
    let (body, truncated) = truncate_utf8(combined.trim_end().to_owned(), MAX_OUTPUT_BYTES);
    let shown = if body.is_empty() {
        format!("(无输出，退出码 {code})")
    } else if truncated {
        format!("{body}\n...(输出已按 32KB 截断，退出码 {code})")
    } else {
        body
    };
    let ok = output.status.success();
    let mut out = ToolOutcome {
        ok,
        output: if ok { shown.clone() } else { String::new() },
        error: if ok {
            String::new()
        } else {
            format!("退出码 {code}\n{shown}")
        },
        data: json!({
            "returncode": code,
            "duration_ms": elapsed_ms,
            "truncated": truncated,
            "exit_note": format!("exit {code}"),
        }),
        change_stat: None,
        file_change: None,
        extra_file_changes: Vec::new(),
    };
    if !ok {
        out.output = shown;
    }
    out
}

pub async fn git_readonly(workspace: &Path, subcommand: &str, args: &V) -> ToolOutcome {
    let git_exe = match crate::desktop_git::current() {
        Some(Ok(path)) => path,
        Some(Err(e)) => {
            return ToolOutcome::err(
                e.1["message"]
                    .as_str()
                    .unwrap_or("当前环境未检测到可用 Git"),
            );
        }
        None => return ToolOutcome::err("当前环境未配置可信 Git"),
    };
    let mut cmd = Command::new(git_exe);
    crate::git_state::apply_safe_directory(&mut cmd, workspace);
    cmd.current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match subcommand {
        "git_status" => {
            cmd.args(["status", "--short", "--branch"]);
        }
        "git_diff" => {
            cmd.arg("diff");
            if args["staged"].as_bool() == Some(true) {
                cmd.arg("--staged");
            }
            if let Some(p) = pick_str(args, &["path"]) {
                cmd.arg("--").arg(p);
            }
        }
        _ => return ToolOutcome::err("不支持的 Git 只读子命令"),
    }
    match tokio::time::timeout(Duration::from_secs(20), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => {
            let (text, truncated) = truncate_utf8(decode_bytes(&out.stdout), MAX_OUTPUT_BYTES);
            let display = if text.trim().is_empty() {
                "(无差异 / 工作区干净)".to_owned()
            } else if truncated {
                format!("{text}\n...(差异已按 32KB 截断)")
            } else {
                text
            };
            ToolOutcome::ok(display, json!({"truncated": truncated}))
        }
        Ok(Ok(out)) => ToolOutcome::err(decode_bytes(&out.stderr).trim().to_owned()),
        Ok(Err(e)) => ToolOutcome::err(format!("Git 执行失败: {e}")),
        Err(_) => ToolOutcome::err("Git 命令超时"),
    }
}

pub async fn memory_search(db: &Db, project_id: i64, sid:i64, args: &V) -> ToolOutcome {
    let query = args["query"].as_str().unwrap_or("").trim().to_owned();
    let limit = args["limit"].as_u64().unwrap_or(10).clamp(1, 30) as i64;
    let res = db
        .run(false, move |c| {
            let like = format!("%{query}%");
            let items = if query.is_empty() {
                rows(
                    c,
                    "SELECT id,text,kind,scope,generated_at FROM memory_entries WHERE candidate IS 0 AND superseded_by IS NULL AND (expires_at IS NULL OR datetime(expires_at)>CURRENT_TIMESTAMP) AND (scope='global' OR (scope='project' AND project_id=?1) OR (scope='session' AND session_id=?2)) ORDER BY usage_count DESC,generated_at DESC LIMIT ?3",
                    params![project_id,sid,limit],
                )?
            } else {
                rows(
                    c,
                    "SELECT id,text,kind,scope,generated_at FROM memory_entries WHERE candidate IS 0 AND superseded_by IS NULL AND (expires_at IS NULL OR datetime(expires_at)>CURRENT_TIMESTAMP) AND (scope='global' OR (scope='project' AND project_id=?1) OR (scope='session' AND session_id=?2)) AND text LIKE ?3 ORDER BY usage_count DESC,generated_at DESC LIMIT ?4",
                    params![project_id,sid,like,limit],
                )?
            };
            Ok(items)
        })
        .await;
    match res {
        Ok(items) if items.is_empty() => ToolOutcome::ok("未找到相关记忆", json!({"items": []})),
        Ok(items) => {
            let lines: Vec<String> = items
                .iter()
                .map(|m| {
                    format!(
                        "- [{}] ({}) {}",
                        m["scope"].as_str().unwrap_or("project"),
                        m["kind"].as_str().unwrap_or("note"),
                        m["text"].as_str().unwrap_or("")
                    )
                })
                .collect();
            ToolOutcome::ok(lines.join("\n"), json!({"items": items}))
        }
        Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("查询记忆失败").to_owned()),
    }
}

pub async fn memory_write(db: &Db, sid: i64, tid: i64, project_id: i64, args: &V) -> ToolOutcome {
    // plan-mid1-1 TA3 一次提交多条记忆，任一项无效时整批拒绝，避免部分成功后重放重复写入。
    let candidate=args["candidate"]!=false;
    if candidate && !crate::global::limits().memory_enabled {return ToolOutcome::err("主动生成记忆已关闭");}
    let items=match args.get("memories"){
        Some(V::Array(values)) if (1..=20).contains(&values.len())=>values.as_slice(),
        Some(_)=>return ToolOutcome::err("记忆需包含 1 到 20 项"),
        None=>std::slice::from_ref(args),
    };
    let mut entries=Vec::new();
    for item in items{
        let Some(text)=pick_str(item,&["text","content","value"]).filter(|s|!s.trim().is_empty()) else{
            return ToolOutcome::err("记忆内容不能为空");
        };
        let kind=pick_str(item,&["kind"]).unwrap_or("preference");
        let scope=if item["scope"]=="global"{"global"}else{"project"};
        entries.push((text.to_owned(),kind.to_owned(),scope));
    }
    let res=db.run(true,move |c|{
        if candidate && !crate::global::limits().memory_enabled {return Err(fail(409,"主动生成记忆已关闭"));}
        let mut rows=Vec::new();
        let stamp=now(c)?;
        for (text,kind,scope) in entries{
            let pid=(scope!="global").then_some(project_id);
            if candidate && c.query_row("SELECT EXISTS(SELECT 1 FROM memory_entries WHERE superseded_by IS NULL AND (expires_at IS NULL OR datetime(expires_at)>CURRENT_TIMESTAMP) AND text=? AND scope=? AND project_id IS ?)",
                params![text,scope,pid],|r|r.get::<_,bool>(0))? {continue;}
            c.execute("INSERT INTO memory_entries(session_id,turn_id,text,kind,usage_count,generated_at,scope,project_id,candidate,origin) VALUES(?1,?2,?3,?4,0,?5,?6,?7,?8,CASE WHEN ?8 THEN 'auto' ELSE 'manual' END)",
                params![sid,tid,text,kind,stamp,scope,pid,candidate])?;
            rows.push(json!({"id":c.last_insert_rowid(),"scope":scope}));
        }
        Ok(rows)
    }).await;
    match res{
        Ok(mut rows) if rows.len()==1=>{
            let row=rows.remove(0);
            ToolOutcome::ok(format!("已写入记忆 #{}",row["id"]),row)
        }
        Ok(rows)=>ToolOutcome::ok(format!("已写入 {} 条记忆",rows.len()),json!({"memories":rows})),
        Err(_)=>ToolOutcome::err("写入记忆失败"),
    }
}

pub async fn skill_view(db: &Db, args: &V) -> ToolOutcome {
    let Some(name) = pick_str(args, &["name", "skill"]) else {
        return ToolOutcome::err("缺少 name 参数");
    };
    let name = name.to_owned();
    let res = db
        .run(false, move |c| {
            let row = c
                .query_row(
                    "SELECT name,description,coalesce(content,''),is_active,coalesce(path,'') FROM skills WHERE name=?1 LIMIT 1",
                    [&name],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1).unwrap_or_default(),
                            r.get::<_, String>(2).unwrap_or_default(),
                            r.get::<_, bool>(3).unwrap_or(false),
                            r.get::<_, String>(4).unwrap_or_default(),
                        ))
                    },
                )
                .optional()?;
            Ok(row)
        })
        .await;
    match res {
        Ok(Some((n, desc, content, active, path))) => {
            if !active {
                return ToolOutcome::err(format!("技能「{n}」未启用"));
            }
            let body = if !content.is_empty() {
                content
            } else if !path.is_empty() {
                std::fs::read_to_string(&path).unwrap_or_default()
            } else {
                String::new()
            };
            let text = format!("# {n}\n{desc}\n\n{body}");
            ToolOutcome::ok(text, json!({"name": n}))
        }
        Ok(None) => ToolOutcome::err("未找到指定技能"),
        Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("读取技能失败").to_owned()),
    }
}

fn is_blocked_fetch_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "169.254.169.254" || h == "metadata.google.internal" || h.ends_with(".internal")
}

pub async fn web_fetch(args: &V) -> ToolOutcome {
    let Some(raw) = pick_str(args, &["url"]) else {
        return ToolOutcome::err("缺少 url 参数");
    };
    let Ok(url) = reqwest::Url::parse(raw) else {
        return ToolOutcome::err("URL 格式无效");
    };
    if !matches!(url.scheme(), "http" | "https") {
        return ToolOutcome::err("仅支持 HTTP/HTTPS 协议");
    }
    let Some(host) = url.host_str() else {
        return ToolOutcome::err("URL 缺少主机名");
    };
    if is_blocked_fetch_host(host) {
        return ToolOutcome::err("已拦截受保护的元数据地址");
    }
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
    {
        Ok(c) => c,
        Err(e) => return ToolOutcome::err(format!("初始化 HTTP 客户端失败: {e}")),
    };
    let mut resp = match client
        .get(url.clone())
        .header("user-agent", "ChatCoder/1.0")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return ToolOutcome::err(format!("请求失败: {e}")),
    };
    let status = resp.status().as_u16();
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        buf.extend_from_slice(&chunk);
        if buf.len() >= MAX_FETCH_BYTES {
            buf.truncate(MAX_FETCH_BYTES);
            break;
        }
    }
    let text = decode_bytes(&buf);
    let cleaned = if text.contains('<') && text.contains('>') {
        let mut out = String::with_capacity(text.len());
        let mut in_tag = false;
        for ch in text.chars() {
            match ch {
                '<' => in_tag = true,
                '>' => {
                    in_tag = false;
                    out.push(' ');
                }
                _ if !in_tag => out.push(ch),
                _ => {}
            }
        }
        out.split_whitespace().collect::<Vec<_>>().join(" ")
    } else {
        text
    };
    let (body, truncated) = truncate_utf8(cleaned, MAX_OUTPUT_BYTES);
    ToolOutcome::ok(
        format!(
            "HTTP {status} {url}\n{body}{}",
            if truncated { "\n...(已截断)" } else { "" }
        ),
        json!({"status": status, "url": url.as_str(), "truncated": truncated}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn terminal_exec_runs_and_returns_output() {
        let dir = tempfile::tempdir().unwrap();
        let res = terminal_exec(dir.path(), &json!({"command": "echo hello_agent"})).await;
        assert!(res.ok, "{}", res.error);
        assert!(res.output.contains("hello_agent"));
    }
    #[tokio::test]
    async fn web_fetch_blocks_metadata_host() {
        let res = web_fetch(&json!({"url": "http://169.254.169.254/latest/meta-data/"})).await;
        assert!(!res.ok && res.error.contains("元数据"));
    }
    #[test]
    fn truncate_utf8_cuts_safely_inside_multibyte_char() {
        let (out, truncated) = truncate_utf8("中文字段".repeat(10), 7);
        assert!(truncated);
        assert_eq!(out, "中文");
    }
}
