//! plan-20261219-full-parity：Rust 本地智能体代码搜索工具（grep / glob_files）。
use crate::agent_tools_fs::{
    ToolOutcome, canonical_best_effort, is_binary_path, is_ignored_dir, pick_bool, pick_raw_str,
    pick_str, pick_usize, relative_display, resolve_path,
};
use crate::store::*;
use glob::Pattern;
use regex::RegexBuilder;
use std::{
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
};

const DEFAULT_GREP_MATCHES: usize = 50;
const MAX_GREP_MATCHES: usize = 200;
const MAX_GREP_FILES: usize = 2000;
const READ_BUDGET_BYTES: usize = 32 * 1024;

pub fn grep(workspace: &Path, args: &V) -> ToolOutcome {
    let Some(pattern) = pick_raw_str(args, &["pattern", "query"]).filter(|s| !s.is_empty()) else {
        return ToolOutcome::err("缺少 pattern 参数");
    };
    let raw_path = args["path"].as_str().unwrap_or("");
    let include = args["include"].as_str().unwrap_or("").trim();
    let case_sensitive = pick_bool(args, &["case_sensitive"], false);
    let max_matches = pick_usize(args, "max_matches", DEFAULT_GREP_MATCHES).clamp(1, MAX_GREP_MATCHES);
    let offset = pick_usize(args, "offset", 0);
    let context_lines = pick_usize(args, "context_lines", 0).min(5);
    let resolved = match resolve_path(workspace, raw_path) {
        Ok(r) => r,
        Err(e) => return ToolOutcome::err(e),
    };
    if crate::files::protected_path(&resolved.display) {return ToolOutcome::err("受保护的路径不可检索");}
    if !resolved.path.exists() {
        return ToolOutcome::err(format!("路径不存在: {}", resolved.display));
    }
    let regex = RegexBuilder::new(pattern)
        .case_insensitive(!case_sensitive)
        .build()
        .or_else(|_| {
            RegexBuilder::new(&regex::escape(pattern))
                .case_insensitive(!case_sensitive)
                .build()
        });
    let Ok(re) = regex else {
        return ToolOutcome::err("无效的搜索表达式");
    };
    let include_pat = if include.is_empty() {
        None
    } else {
        Pattern::new(include).ok()
    };
    let base = canonical_best_effort(workspace);
    let mut files_scanned = 0usize;
    let mut hits = Vec::new();
    let mut total_hits = 0usize;

    fn collect_files(dir: &Path, inc: &Option<Pattern>, out: &mut Vec<PathBuf>, limit: usize) {
        if out.len() >= limit {
            return;
        }
        if dir.is_file() {
            out.push(dir.to_path_buf());
            return;
        }
        let Ok(read) = fs::read_dir(dir) else {
            return;
        };
        let mut items: Vec<_> = read.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        for entry in items {
            if out.len() >= limit {
                return;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let p = entry.path();
            if crate::files::protected_path(&name) { continue; }
            let Ok(kind)=entry.file_type() else {continue};
            if !kind.is_file() && !kind.is_dir() {continue}
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if !entry.metadata().is_ok_and(|m|m.file_attributes() & 0x400==0){continue;}
            }
            let is_dir=kind.is_dir();
            if is_dir {
                if !is_ignored_dir(&name) {
                    collect_files(&p, inc, out, limit);
                }
                continue;
            }
            if is_binary_path(&p) {
                continue;
            }
            if let Some(pat) = inc
                && !pat.matches(&name)
                && !pat.matches(&p.to_string_lossy().replace('\\', "/"))
            {
                continue;
            }
            out.push(p);
        }
    }

    let mut targets = Vec::new();
    collect_files(&resolved.path, &include_pat, &mut targets, MAX_GREP_FILES);
    for file in targets {
        files_scanned += 1;
        let Ok(f) = fs::File::open(&file) else {
            continue;
        };
        let rel = relative_display(&file, &base);
        let reader = BufReader::new(f);
        let all_lines: Vec<String> = reader.lines().map_while(|l| l.ok()).collect();
        for (idx, line) in all_lines.iter().enumerate() {
            if !re.is_match(line) {
                continue;
            }
            total_hits += 1;
            if total_hits <= offset {
                continue;
            }
            if hits.len() < max_matches {
                let shown: String = line.chars().take(320).collect();
                if context_lines == 0 {
                    hits.push(format!("{rel}:{}: {shown}", idx + 1));
                } else {
                    let from = idx.saturating_sub(context_lines);
                    let to = (idx + context_lines + 1).min(all_lines.len());
                    let block: Vec<String> = (from..to)
                        .map(|i| {
                            let mark = if i == idx { ">" } else { " " };
                            let text: String = all_lines[i].chars().take(240).collect();
                            format!("{mark} {rel}:{}: {text}", i + 1)
                        })
                        .collect();
                    hits.push(block.join("\n"));
                }
            }
        }
    }
    if hits.is_empty() {
        return ToolOutcome::ok(
            format!("未找到匹配「{pattern}」（已扫描 {files_scanned} 个文件）"),
            json!({"matches": 0, "files_scanned": files_scanned}),
        );
    }
    let truncated = total_hits > offset + hits.len();
    let mut out = format!(
        "命中 {} 条（共 {} 条，扫描 {} 个文件）{}:\n{}",
        hits.len(),
        total_hits,
        files_scanned,
        if truncated {
            format!(" [续页请设 offset={}]", offset + hits.len())
        } else {
            String::new()
        },
        hits.join("\n")
    );
    if out.len() > READ_BUDGET_BYTES {
        // plan-subagent-fix-1229：先按 UTF-8 字符边界回退再截断，避免中文注释跨 32KB 边界时 panic。
        out.truncate(out.floor_char_boundary(READ_BUDGET_BYTES));
        out.push_str("\n...(输出已按 32KB 截断)");
    }
    ToolOutcome::ok(
        out,
        json!({"matches": hits.len(), "total": total_hits, "files_scanned": files_scanned, "truncated": truncated}),
    )
}

pub fn glob_files(workspace: &Path, args: &V) -> ToolOutcome {
    let Some(pattern) = pick_str(args, &["pattern", "glob"]) else {
        return ToolOutcome::err("缺少 pattern 参数");
    };
    let raw_path = args["path"].as_str().unwrap_or("");
    let max_results = pick_usize(args, "max_results", 100).clamp(1, 300);
    let resolved = match resolve_path(workspace, raw_path) {
        Ok(r) => r,
        Err(e) => return ToolOutcome::err(e),
    };
    if crate::files::protected_path(&resolved.display) {return ToolOutcome::err("受保护的路径不可检索");}
    if !resolved.path.is_dir() {
        return ToolOutcome::err(format!("目录不存在: {}", resolved.display));
    }
    let Ok(pat) = Pattern::new(pattern) else {
        return ToolOutcome::err("无效的通配模式");
    };
    let base = canonical_best_effort(workspace);
    let mut matched = Vec::new();
    fn walk(dir: &Path, base: &Path, pat: &Pattern, out: &mut Vec<String>, limit: usize) {
        if out.len() >= limit {
            return;
        }
        let Ok(read) = fs::read_dir(dir) else {
            return;
        };
        let mut items: Vec<_> = read.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        for entry in items {
            if out.len() >= limit {
                return;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let p = entry.path();
            if crate::files::protected_path(&name) { continue; }
            let Ok(kind)=entry.file_type() else {continue};
            if !kind.is_file() && !kind.is_dir() {continue}
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if !entry.metadata().is_ok_and(|m|m.file_attributes() & 0x400==0){continue;}
            }
            let is_dir=kind.is_dir();
            if is_dir {
                if !is_ignored_dir(&name) {
                    walk(&p, base, pat, out, limit);
                }
                continue;
            }
            let rel = relative_display(&p, base);
            if pat.matches(&rel) || pat.matches(&name) {
                out.push(rel);
            }
        }
    }
    walk(&resolved.path, &base, &pat, &mut matched, max_results);
    let text = if matched.is_empty() {
        format!("未匹配到文件: {pattern}")
    } else {
        format!("匹配 {} 个文件:\n{}", matched.len(), matched.join("\n"))
    };
    ToolOutcome::ok(text, json!({"count": matched.len(), "files": matched}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grep_truncates_chinese_output_at_utf8_boundary_without_panic() {
        let dir = tempfile::tempdir().unwrap();
        let line = format!("// {}\n", "促销规则校验逻辑".repeat(12));
        std::fs::write(dir.path().join("OpdPromo.java"), line.repeat(200)).unwrap();
        let out = grep(
            dir.path(),
            &json!({"pattern": "促销", "max_matches": 200}),
        );
        assert!(out.ok, "{}", out.error);
        assert!(out.output.contains("输出已按 32KB 截断"));
    }
}
