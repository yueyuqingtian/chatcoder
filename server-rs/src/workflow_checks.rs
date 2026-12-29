//! plan-ui08-1 工作流确定性命令检查与经授权写入作用域执行器。
use crate::{files::plain, store::*};
use std::{
    fs,
    path::{Component, Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{process::Command, time::timeout};

const OUTPUT_TAIL_CHARS: usize = 2_000;
const COMMAND_TIMEOUT_SECS: u64 = 180;

pub(crate) fn command_allowed(cmd: &str) -> bool {
    let trimmed = cmd.trim();
    if trimmed.is_empty()
        || trimmed.contains([';', '|', '&', '`', '$', '\n', '\r', '>', '<'])
    {
        return false;
    }
    const PREFIXES: &[&str] = &[
        "cargo check",
        "cargo test",
        "cargo clippy",
        "npm test",
        "npm run typecheck",
        "npm run build",
        "npm run lint",
        "npx tsc --noEmit",
        "npx vue-tsc --noEmit",
        "pytest",
        "python -m pytest",
        "ruff check",
        "go test",
        "go vet",
        "git diff --check",
        "git status",
    ];
    PREFIXES.iter().any(|p| trimmed == *p || trimmed.starts_with(&format!("{p} ")))
}

fn split_args(cmd: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote = None;
    for ch in cmd.chars() {
        match (quote, ch) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), c) => cur.push(c),
            (None, '"' | '\'') => quote = Some(ch),
            (None, c) if c.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            (None, c) => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn tail_chars(text: &str, max: usize) -> String {
    let total = text.chars().count();
    if total <= max {
        text.to_owned()
    } else {
        text.chars().skip(total - max).collect()
    }
}

pub(crate) fn decide_command_policy(
    c: &Connection,
    sid: i64,
    command: &str,
) -> Result<(&'static str, &'static str)> {
    if command_allowed(command) {
        return Ok(("allow", "内置预设检查"));
    }
    let row = c
        .query_row(
            "SELECT coalesce(permission_mode,'default'), coalesce(approval_mode,'ask') FROM sessions WHERE id=?1",
            [sid],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    let (exec_mode, approval_mode) = row.unwrap_or_else(|| ("default".into(), "ask".into()));
    if exec_mode == "readonly" || exec_mode == "plan" {
        return Ok(("deny", "当前执行模式为只读/计划，不允许运行自定义命令"));
    }
    if approval_mode == "full" {
        return Ok(("allow", "完全访问模式放行"));
    }
    Ok(("ask", "自定义检查命令需经人工审批确认"))
}

pub(crate) async fn run_checks(workspace: &Path, commands: &[String]) -> (bool, Vec<V>) {
    let mut results = Vec::new();
    let mut all_ok = true;
    for raw in commands {
        let cmd_str = raw.trim();
        let parts = split_args(cmd_str);
        if parts.is_empty() {
            continue;
        }
        let started = Instant::now();
        let mut cmd = Command::new(&parts[0]);
        cmd.args(&parts[1..])
            .current_dir(workspace)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let entry = match timeout(Duration::from_secs(COMMAND_TIMEOUT_SECS), cmd.output()).await {
            Ok(Ok(out)) => {
                let code = out.status.code().unwrap_or(1);
                let ok = code == 0;
                if !ok {
                    all_ok = false;
                }
                let mut combined = String::from_utf8_lossy(&out.stdout).into_owned();
                let stderr = String::from_utf8_lossy(&out.stderr);
                if !stderr.trim().is_empty() {
                    if !combined.is_empty() && !combined.ends_with('\n') {
                        combined.push('\n');
                    }
                    combined.push_str(&stderr);
                }
                json!({
                    "command": cmd_str,
                    "ok": ok,
                    "exit_code": code,
                    "elapsed_ms": started.elapsed().as_millis() as i64,
                    "output_tail": tail_chars(&combined, OUTPUT_TAIL_CHARS),
                })
            }
            Ok(Err(err)) => {
                all_ok = false;
                json!({
                    "command": cmd_str,
                    "ok": false,
                    "exit_code": -1,
                    "elapsed_ms": started.elapsed().as_millis() as i64,
                    "output_tail": format!("无法启动命令：{err}"),
                })
            }
            Err(_) => {
                all_ok = false;
                json!({
                    "command": cmd_str,
                    "ok": false,
                    "exit_code": -2,
                    "elapsed_ms": started.elapsed().as_millis() as i64,
                    "output_tail": format!("命令超时（>{COMMAND_TIMEOUT_SECS}s）"),
                })
            }
        };
        results.push(entry);
        if !all_ok {
            break;
        }
    }
    (all_ok, results)
}

pub(crate) fn path_in_scope(rel_posix: &str, scope: &[String]) -> bool {
    if scope.is_empty() {
        return false;
    }
    if rel_posix.starts_with(".git/") || rel_posix == ".git" {
        return false;
    }
    scope.iter().any(|pattern| {
        let p = pattern.trim().replace('\\', "/");
        if p.is_empty() {
            return false;
        }
        if p == "*" || p == "**" || p == "." {
            return true;
        }
        if let Some(prefix) = p.strip_suffix("/**") {
            rel_posix == prefix || rel_posix.starts_with(&format!("{prefix}/"))
        } else if let Some(prefix) = p.strip_suffix('/') {
            rel_posix.starts_with(&format!("{prefix}/"))
        } else if let Ok(glob_pat) = glob::Pattern::new(&p) {
            glob_pat.matches(rel_posix)
        } else {
            rel_posix == p
        }
    })
}

fn normalize_write_target(workspace: &Path, raw_rel: &str, scope: &[String]) -> Result<(PathBuf, String)> {
    let clean = raw_rel.trim().replace('\\', "/");
    let clean = clean.strip_prefix("./").unwrap_or(&clean);
    if clean.is_empty() || clean.starts_with('/') || clean.contains('\0') {
        return Err(fail(403, format!("非法写入路径：{raw_rel}")));
    }
    let rel = Path::new(clean);
    if rel.is_absolute()
        || rel.components().any(|c| matches!(c, Component::ParentDir | Component::Prefix(_) | Component::RootDir))
    {
        return Err(fail(403, format!("禁止越界写入路径：{raw_rel}")));
    }
    if !path_in_scope(clean, scope) {
        return Err(fail(403, format!("路径「{clean}」不在节点授权的 write_scope 范围内")));
    }
    let root = workspace.canonicalize().map_err(|_| fail(409, "工作目录不可用"))?;
    let target = root.join(rel);
    if let Ok(meta) = fs::symlink_metadata(&target)
        && meta.is_symlink()
    {
        return Err(fail(403, format!("禁止写入符号链接：{clean}")));
    }
    if target.exists() {
        let resolved = target.canonicalize().map_err(|_| fail(403, "写入目标无法解析"))?;
        if !resolved.starts_with(&root) {
            return Err(fail(403, format!("写入目标越界：{clean}")));
        }
    }
    Ok((target, clean.to_owned()))
}

/// 先校验全部改动均位于 write_scope 之内，再统一原子落盘，绝不部分越界写入。
pub(crate) fn apply_scoped_writes(
    workspace: &Path,
    scope: &[String],
    changes: &[(String, String)],
) -> Result<Vec<String>> {
    if changes.is_empty() {
        return Ok(vec![]);
    }
    if scope.is_empty() {
        return Err(fail(403, "当前节点未声明 write_scope，禁止写入文件"));
    }
    let mut validated = Vec::with_capacity(changes.len());
    for (rel, content) in changes {
        let (abs, norm) = normalize_write_target(workspace, rel, scope)?;
        validated.push((abs, norm, content));
    }
    let mut written = Vec::with_capacity(validated.len());
    for (abs, norm, content) in validated {
        if let Some(parent) = abs.parent() {
            fs::create_dir_all(parent)
                .map_err(|_| fail(500, format!("无法创建目录：{}", plain(parent))))?;
        }
        fs::write(&abs, content.as_bytes())
            .map_err(|_| fail(500, format!("写入文件失败：{norm}")))?;
        written.push(norm);
    }
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn enforces_command_allowlist_and_write_scope() {
        assert!(command_allowed("cargo check --offline"));
        assert!(!command_allowed("cargo check; rm -rf /"));
        assert!(!command_allowed("curl https://evil.example"));
        assert!(path_in_scope("src/main.rs", &["src/**".into()]));
        assert!(!path_in_scope("../secret.txt", &["src/**".into()]));
        assert!(!path_in_scope(".git/config", &["**".into()]));
    }
}
