//! plan-20261219-full-parity：Rust 本地智能体文件系统与搜索工具（fs_list / fs_read / fs_write / editor_apply_diff / multi_edit / grep / glob_files）。
//! 所有路径经规范化解析并明确标记是否越界（交由审批策略决定放行/询问/拒绝），避免任意路径穿越。
use crate::store::*;
use encoding_rs::GB18030;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::io::{Read, Write};
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

const MAX_LIST_ENTRIES: usize = 300;
const DEFAULT_READ_LINES: usize = 600;
const MAX_READ_LINES: usize = 2000;
const MAX_LINE_CHARS: usize = 2000;
const READ_BUDGET_BYTES: usize = 32 * 1024;
const MAX_READ_FILE_BYTES: u64 = 32 * 1024 * 1024;

const IGNORE_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    "dist",
    "build",
    ".idea",
    ".vscode",
    "release",
    "target",
    ".gradle",
    ".mvn",
    "coverage",
    ".next",
    ".nuxt",
    ".codebuddy",
    "logs",
    ".cache",
];

const BINARY_EXTS: &[&str] = &[
    "pyc", "pyo", "so", "dll", "exe", "bin", "png", "jpg", "jpeg", "gif", "ico", "bmp", "webp",
    "zip", "tar", "gz", "rar", "7z", "jar", "war", "pdf", "doc", "docx", "xls", "xlsx", "pptx",
    "mp3", "mp4", "avi", "mov", "flv", "ttf", "woff", "woff2", "eot", "otf", "lib", "a", "o",
    "class", "lock", "map",
];

#[derive(Debug, Clone)]
pub struct ResolvedPath {
    pub path: PathBuf,
    pub display: String,
    pub outside_workspace: bool,
}

#[derive(Debug, Clone)]
pub struct ToolOutcome {
    pub ok: bool,
    pub output: String,
    pub error: String,
    pub data: V,
    pub change_stat: Option<V>,
    pub file_change: Option<FileChange>,
    pub extra_file_changes: Vec<FileChange>,
}

#[derive(Debug, Clone)]
pub struct FileChange {
    pub rel_path: String,
    pub is_new: bool,
    pub old_content: Option<String>,
    // Exact pre-write bytes, independently of the normalized review text.
    pub before_bytes: Option<String>,
    pub new_content: Option<String>,
    pub before_hash: Option<String>,
    pub after_hash: Option<String>,
}

pub(crate) fn sha1_hex(bytes: &[u8]) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, bytes);
    let mut out = String::with_capacity(40);
    for b in digest.as_ref() {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub(crate) fn capped_snapshot_text(text: &str) -> Option<String> {
    if text.len() <= 1024 * 1024 {
        Some(text.to_owned())
    } else {
        None
    }
}

pub(crate) fn capped_snapshot_bytes(bytes: &[u8]) -> Option<String> {
    (bytes.len() <= 1024 * 1024).then(|| STANDARD.encode(bytes))
}

pub(crate) fn exact_preimage(record: &V) -> Option<Vec<u8>> {
    let encoded = record["before_bytes"].as_str()?;
    if encoded.len() > (1024 * 1024 + 2) / 3 * 4 { return None; }
    let body = STANDARD.decode(encoded).ok()?;
    (body.len() <= 1024 * 1024 && record["before_hash"].as_str() == Some(sha1_hex(&body).as_str()))
        .then_some(body)
}

impl ToolOutcome {
    pub fn ok(output: impl Into<String>, data: V) -> Self {
        Self {
            ok: true,
            output: output.into(),
            error: String::new(),
            data,
            change_stat: None,
            file_change: None,
            extra_file_changes: Vec::new(),
        }
    }
    pub fn err(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            output: String::new(),
            error: error.into(),
            data: json!({}),
            change_stat: None,
            file_change: None,
            extra_file_changes: Vec::new(),
        }
    }
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            Component::Normal(n) => out.push(n),
        }
    }
    out
}

fn strip_verbatim(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

pub(crate) fn canonical_best_effort(path: &Path) -> PathBuf {
    if let Ok(real) = fs::canonicalize(path) {
        return strip_verbatim(&real);
    }
    let mut ancestor = path.to_path_buf();
    let mut tail = Vec::new();
    while let Some(name) = ancestor.file_name() {
        tail.push(name.to_os_string());
        ancestor.pop();
        if let Ok(real) = fs::canonicalize(&ancestor) {
            let mut out = strip_verbatim(&real);
            for part in tail.into_iter().rev() {
                out.push(part);
            }
            return normalize_lexical(&out);
        }
    }
    normalize_lexical(path)
}

fn path_starts_with(child: &Path, root: &Path) -> bool {
    if cfg!(windows) {
        let a = child.to_string_lossy().replace('/', "\\").to_lowercase();
        let b = root
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_lowercase();
        a == b || a.starts_with(&(b + "\\"))
    } else {
        child.starts_with(root)
    }
}

pub(crate) fn relative_display(target: &Path, root: &Path) -> String {
    if let Ok(rel) = target.strip_prefix(root) {
        return rel.to_string_lossy().replace('\\', "/");
    }
    if cfg!(windows) {
        let t = target.to_string_lossy().replace('/', "\\");
        let r = root
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_owned();
        if t.len() > r.len() && t.is_char_boundary(r.len()) && t[..r.len()].eq_ignore_ascii_case(&r) {
            return t[r.len()..].trim_start_matches('\\').replace('\\', "/");
        }
    }
    target.to_string_lossy().replace('\\', "/")
}

pub fn resolve_path(workspace: &Path, raw: &str) -> std::result::Result<ResolvedPath, String> {
    let trimmed = raw.trim();
    if trimmed.contains('\0') {
        return Err("路径包含非法空字符".into());
    }
    let root = canonical_best_effort(workspace);
    let candidate = if trimmed.is_empty() || trimmed == "." {
        root.clone()
    } else {
        let p = Path::new(trimmed);
        if p.is_absolute() {
            canonical_best_effort(p)
        } else {
            canonical_best_effort(&root.join(p))
        }
    };
    let outside = !path_starts_with(&candidate, &root);
    let display = if outside {
        candidate.to_string_lossy().replace('\\', "/")
    } else {
        let rel = relative_display(&candidate, &root);
        if rel.is_empty() { ".".into() } else { rel }
    };
    Ok(ResolvedPath {
        path: candidate,
        display,
        outside_workspace: outside,
    })
}

pub(crate) fn pick_str<'a>(args: &'a V, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| args.get(*k).and_then(V::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(crate) fn pick_raw_str<'a>(args: &'a V, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| args.get(*k).and_then(V::as_str))
}

pub(crate) fn pick_usize(args: &V, key: &str, default: usize) -> usize {
    match args.get(key) {
        Some(V::Number(n)) => n.as_u64().map(|v| v as usize).unwrap_or(default),
        Some(V::String(s)) => s.trim().parse::<usize>().unwrap_or(default),
        _ => default,
    }
}

pub(crate) fn pick_bool(args: &V, keys: &[&str], default: bool) -> bool {
    for k in keys {
        if let Some(v) = args.get(*k) {
            return match v {
                V::Bool(b) => *b,
                V::Number(n) => n.as_i64() != Some(0),
                V::String(s) => match s.trim().to_ascii_lowercase().as_str() {
                    "1" | "true" | "yes" => true,
                    "0" | "false" | "no" => false,
                    _ => default,
                },
                _ => default,
            };
        }
    }
    default
}

pub(crate) fn is_ignored_dir(name: &str) -> bool {
    IGNORE_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
}

pub(crate) fn is_binary_path(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    if lower.ends_with(".min.js") || lower.ends_with(".min.css") || lower.ends_with(".chunk.js") {
        return true;
    }
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| BINARY_EXTS.iter().any(|b| b.eq_ignore_ascii_case(ext)))
}

pub(crate) struct TextData {
    pub(crate) text: String,
    pub(crate) original_bytes: Vec<u8>,
    crlf: bool,
    bom: bool,
    gbk: bool,
}

pub(crate) fn read_text_decoded(path: &Path) -> std::result::Result<TextData, String> {
    let meta = fs::metadata(path).map_err(|e| format!("读取文件信息失败: {e}"))?;
    if meta.len() > MAX_READ_FILE_BYTES {
        return Err(format!("文件过大（{} 字节），超过 32MB 上限", meta.len()));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    fs::File::open(path).and_then(|file| file.take(MAX_READ_FILE_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("读取失败: {e}"))?;
    if bytes.len() as u64 > MAX_READ_FILE_BYTES { return Err("文件超过读取上限".into()); }
    let sample = &bytes[..bytes.len().min(8192)];
    if sample.contains(&0) {
        return Err("检测到二进制文件，请勿按文本读取".into());
    }
    let (bom, body) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (true, &bytes[3..])
    } else {
        (false, bytes.as_slice())
    };
    let (decoded, gbk) = match std::str::from_utf8(body) {
        Ok(s) => (s.to_owned(), false),
        Err(_) => {
            let (cow, _, had_errors) = GB18030.decode(body);
            if had_errors {
                return Err("无法按 UTF-8 或 GB18030 解码该文件".into());
            }
            (cow.into_owned(), true)
        }
    };
    let crlf = decoded.contains("\r\n");
    let text = decoded.replace("\r\n", "\n");
    Ok(TextData {
        text,
        original_bytes: bytes,
        crlf,
        bom,
        gbk,
    })
}

pub(crate) fn encode_text_preserving(style: Option<&TextData>, content: &str) -> Vec<u8> {
    let normalized = content.replace("\r\n", "\n");
    let Some(style) = style else {
        return normalized.into_bytes();
    };
    let with_eol = if style.crlf {
        normalized.replace('\n', "\r\n")
    } else {
        normalized
    };
    encode_styled_body(style, &with_eol)
}

fn encode_styled_body(style: &TextData, with_eol: &str) -> Vec<u8> {
    let mut out = Vec::new();
    if style.bom {
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    if style.gbk {
        let (encoded, _, _) = GB18030.encode(&with_eol);
        out.extend_from_slice(&encoded);
    } else {
        out.extend_from_slice(with_eol.as_bytes());
    }
    out
}

// Never re-encode the existing prefix for append: mixed line endings and
// legacy encodings can have more than one valid byte representation.
fn encode_append_preserving(style: &TextData, content: &str) -> std::result::Result<Vec<u8>, String> {
    let suffix = content.replace("\r\n", "\n");
    let mut suffix = if style.crlf { suffix.replace('\n', "\r\n") } else { suffix };
    if style.crlf && style.original_bytes.ends_with(b"\r") && content.starts_with('\n') {
        suffix.remove(0); // finish the existing CR with the supplied LF
    }
    let mut bytes = style.original_bytes.clone();
    if style.gbk {
        let (encoded, _, had_errors) = GB18030.encode(&suffix);
        if had_errors { return Err("追加文本不能按原文件编码写入，未修改文件".into()); }
        bytes.extend_from_slice(&encoded);
    } else {
        bytes.extend_from_slice(suffix.as_bytes());
    }
    Ok(bytes)
}

pub(crate) fn diff_counts(before: &str, after: &str) -> (usize, usize) {
    if before == after {
        return (0, 0);
    }
    let old_lines: Vec<&str> = before.lines().collect();
    let new_lines: Vec<&str> = after.lines().collect();
    let mut prefix = 0;
    while prefix < old_lines.len()
        && prefix < new_lines.len()
        && old_lines[prefix] == new_lines[prefix]
    {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < (old_lines.len() - prefix)
        && suffix < (new_lines.len() - prefix)
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let deletions = old_lines.len().saturating_sub(prefix + suffix);
    let additions = new_lines.len().saturating_sub(prefix + suffix);
    (additions, deletions)
}

// Share the workspace writer with the UI and file-revert paths. This is called
// only by blocking file tools; never wait on this semaphore from an async worker.
pub(crate) fn file_writer() -> std::result::Result<tokio::sync::SemaphorePermit<'static>, String> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1500);
    loop {
        match crate::entries::WRITER.try_acquire() {
            Ok(permit) => return Ok(permit),
            Err(tokio::sync::TryAcquireError::Closed) => return Err("文件服务正在关闭".into()),
            Err(tokio::sync::TryAcquireError::NoPermits) if std::time::Instant::now() < deadline =>
                std::thread::sleep(std::time::Duration::from_millis(10)),
            Err(_) => return Err("工作区正被修改，请重试".into()),
        }
    }
}

// Revalidate the exact preimage at each publication (including compensation).
// The shared permit excludes other native file writers. Windows replacement
// retains the actual displaced version in an independently named backup, so an
// intervening external rename does not silently destroy the changed content.
fn version_matches(path: &Path, expected: &[u8]) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else { return false; };
    if !meta.is_file() || meta.len() != expected.len() as u64 { return false; }
    let mut bytes = Vec::with_capacity(expected.len());
    fs::File::open(path).and_then(|f| f.take(expected.len() as u64 + 1).read_to_end(&mut bytes))
        .is_ok() && bytes == expected
}

#[cfg(windows)]
fn replace_existing(
    target: &Path, staged: &Path, old: &[u8], new: &[u8],
    keep_staged: &mut bool,
) -> std::result::Result<(), String> {
    use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt};
    use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_DELETE, ReplaceFileW};
    // Retain an open read handle denying in-place writes until replacement.
    // External atomic rename may still race: the displaced exact bytes are
    // retained as a separately named recovery file and checked afterwards.
    let mut locked = fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
        .open(target).map_err(|e| format!("文件被占用或已变化，未覆盖: {e}"))?;
    let mut current = Vec::with_capacity(old.len());
    (&mut locked).take(old.len() as u64 + 1).read_to_end(&mut current)
        .map_err(|e| format!("写前核对失败: {e}"))?;
    if current != old || !version_matches(target,old) || !version_matches(staged,new) {
        return Err("文件在修改期间已变化，未覆盖".into());
    }
    let backup = staged.with_extension("bak");
    if !backup.symlink_metadata().is_err_and(|e| e.kind()==std::io::ErrorKind::NotFound) {
        return Err("恢复副本路径已占用，未覆盖".into());
    }
    let wide = |path:&Path| path.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let (target_w, staged_w, backup_w) = (wide(target),wide(staged),wide(&backup));
    *keep_staged = true;
    let replaced = unsafe {
        ReplaceFileW(target_w.as_ptr(),staged_w.as_ptr(),backup_w.as_ptr(),0,
            std::ptr::null(),std::ptr::null())
    };
    drop(locked);
    if replaced == 0 || !version_matches(&backup,old) || !version_matches(target,new) {
        return Err(format!("原子替换状态变化，未确认写入；请核对目标以及恢复文件 {} / {}，勿直接重试",
            backup.display(), staged.display()));
    }
    // Only delete the exact verified displaced preimage. Cleanup failure is
    // harmless; preserve the recovery file rather than risk another write.
    if version_matches(&backup,old) { let _ = fs::remove_file(&backup); }
    *keep_staged = false;
    Ok(())
}
#[cfg(not(windows))]
fn replace_existing(target:&Path, staged:&Path, old:&[u8], _new:&[u8], _keep:&mut bool)
    -> std::result::Result<(), String>
{
    if !version_matches(target,old) { return Err("文件在修改期间已变化，未覆盖".into()); }
    fs::rename(staged,target).map_err(|e| format!("替换文件失败: {e}"))
}
pub(crate) fn atomic_write(
    target: &Path, bytes: &[u8], expected: Option<&[u8]>,
) -> std::result::Result<(), String> {
    let parent = target.parent().ok_or("目标目录无效")?;
    fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    let id = crate::room_live::key().map_err(|_| "无法分配独立写入编号")?;
    let tmp = parent.join(format!(".cc-tmp-{id}"));
    let mut file = fs::File::create_new(&tmp).map_err(|e| format!("暂存文件创建失败: {e}"))?;
    let prepared = (|| {
        file.write_all(bytes)?;
        file.sync_all()
    })();
    drop(file);
    let mut keep_staged = false;
    let result = (|| {
        prepared.map_err(|e| format!("暂存文件写入失败: {e}"))?;
        if let Some(old) = expected {
            let meta = fs::symlink_metadata(target).map_err(|e| format!("写入前目标已变化: {e}"))?;
            if !meta.is_file() || meta.len() != old.len() as u64 {
                return Err("文件在修改期间已变化，未覆盖".into());
            }
            if !version_matches(target,old) {
                return Err("文件在修改期间已变化，未覆盖".into());
            }
            fs::set_permissions(&tmp, meta.permissions()).map_err(|e| format!("保留文件权限失败: {e}"))?;
            // Never fall back to truncating the target in place.
            replace_existing(target,&tmp,old,bytes,&mut keep_staged)?;
        } else {
            // No-replace publication: a file created meanwhile is preserved.
            fs::hard_link(&tmp, target).map_err(|e| format!("新建文件失败，未覆盖目标: {e}"))?;
        }
        Ok(())
    })();
    if !keep_staged { let _ = fs::remove_file(&tmp); }
    result
}

pub fn fs_list(workspace: &Path, args: &V) -> ToolOutcome {
    let raw = args["path"].as_str().unwrap_or("");
    let recursive = pick_bool(args, &["recursive"], false);
    let max_depth = pick_usize(args, "max_depth", 2).clamp(1, 5);
    let resolved = match resolve_path(workspace, raw) {
        Ok(r) => r,
        Err(e) => return ToolOutcome::err(e),
    };
    if !resolved.path.exists() {
        return ToolOutcome::err(format!("目录不存在: {}", resolved.display));
    }
    if !resolved.path.is_dir() {
        return ToolOutcome::err(format!("非目录: {}", resolved.display));
    }
    let mut entries = Vec::new();
    fn walk(
        dir: &Path,
        base: &Path,
        recursive: bool,
        depth: usize,
        max_depth: usize,
        out: &mut Vec<String>,
    ) {
        if out.len() >= MAX_LIST_ENTRIES + 50 {
            return;
        }
        let Ok(read) = fs::read_dir(dir) else {
            return;
        };
        let mut items: Vec<_> = read.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        for entry in items {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if is_dir && is_ignored_dir(&name) {
                continue;
            }
            let rel = relative_display(&path, base);
            out.push(format!("[{}] {}", if is_dir { "dir" } else { "file" }, rel));
            if out.len() >= MAX_LIST_ENTRIES + 50 {
                return;
            }
            if recursive && is_dir && depth + 1 < max_depth {
                walk(&path, base, true, depth + 1, max_depth, out);
            }
        }
    }
    walk(
        &resolved.path,
        &resolved.path,
        recursive,
        0,
        max_depth,
        &mut entries,
    );
    let total = entries.len();
    let shown: Vec<&str> = entries
        .iter()
        .take(MAX_LIST_ENTRIES)
        .map(String::as_str)
        .collect();
    let mut out = format!(
        "目录: {} ({} 条){}{}",
        resolved.display,
        shown.len(),
        if recursive {
            format!(" [递归, 深度={max_depth}]")
        } else {
            String::new()
        },
        if resolved.outside_workspace {
            " [工作区外]"
        } else {
            ""
        }
    );
    out.push('\n');
    if shown.is_empty() {
        out.push_str("(空目录)");
    } else {
        out.push_str(&shown.join("\n"));
    }
    if total > MAX_LIST_ENTRIES {
        out.push_str(&format!("\n...(仅显示前 {MAX_LIST_ENTRIES} 条, 共 {total} 条)"));
    }
    ToolOutcome::ok(
        out,
        json!({"path": resolved.display, "count": total, "outside_workspace": resolved.outside_workspace}),
    )
}

pub fn fs_read(workspace: &Path, args: &V) -> ToolOutcome {
    let Some(raw) = pick_str(args, &["path", "file_path", "filepath"]) else {
        return ToolOutcome::err("缺少 path 参数");
    };
    let offset = pick_usize(args, "offset", 1).max(1);
    let limit = pick_usize(args, "limit", DEFAULT_READ_LINES).clamp(1, MAX_READ_LINES);
    let resolved = match resolve_path(workspace, raw) {
        Ok(r) => r,
        Err(e) => return ToolOutcome::err(e),
    };
    if !resolved.path.exists() {
        return ToolOutcome::err(format!("文件不存在: {}", resolved.display));
    }
    if resolved.path.is_dir() {
        return ToolOutcome::err(format!("路径是目录，请使用 fs_list: {}", resolved.display));
    }
    let data = match read_text_decoded(&resolved.path) {
        Ok(d) => d,
        Err(e) => return ToolOutcome::err(format!("{e}: {}", resolved.display)),
    };
    let lines: Vec<&str> = data.text.lines().collect();
    let total = lines.len();
    if total == 0 {
        return ToolOutcome::ok(
            format!("文件: {} (空文件)", resolved.display),
            json!({"path": resolved.display, "total_lines": 0}),
        );
    }
    if offset > total {
        return ToolOutcome::err(format!(
            "offset={offset} 超出文件总行数 ({total}): {}",
            resolved.display
        ));
    }
    let width = total.to_string().len();
    let stop = (offset - 1 + limit).min(total);
    let mut rendered = Vec::new();
    let mut used = 0usize;
    let mut last = offset - 1;
    for (idx, raw_line) in lines.iter().enumerate().take(stop).skip(offset - 1) {
        let shown = if raw_line.chars().count() > MAX_LINE_CHARS {
            let cut: String = raw_line.chars().take(MAX_LINE_CHARS).collect();
            format!("{cut}…[行截断，原长 {} 字符]", raw_line.chars().count())
        } else {
            (*raw_line).to_owned()
        };
        let row = format!("{:>width$}: {shown}", idx + 1);
        let cost = row.len() + 1;
        if !rendered.is_empty() && used + cost > READ_BUDGET_BYTES {
            break;
        }
        rendered.push(row);
        used += cost;
        last = idx + 1;
    }
    let mut output = format!(
        "文件: {} (第 {offset}-{last} 行 / 共 {total} 行)\n{}",
        resolved.display,
        rendered.join("\n")
    );
    if last < total {
        output.push_str(&format!("\n...(后续请用 offset={} 续读)", last + 1));
    }
    ToolOutcome::ok(
        output,
        json!({"path": resolved.display, "offset": offset, "last_line": last, "total_lines": total, "outside_workspace": resolved.outside_workspace}),
    )
}

pub fn fs_write(workspace: &Path, args: &V) -> ToolOutcome {
    let Some(raw) = pick_str(args, &["path", "file_path", "filepath"]) else {
        return ToolOutcome::err("缺少 path 参数");
    };
    let Some(content) = pick_raw_str(args, &["content"]) else {
        return ToolOutcome::err("content 参数缺失：fs_write 必须提供要写入的文本内容");
    };
    let mode = args["mode"].as_str().unwrap_or("overwrite").trim().to_ascii_lowercase();
    if mode != "overwrite" && mode != "append" {
        return ToolOutcome::err("mode 只支持 overwrite 或 append");
    }
    let resolved = match resolve_path(workspace, raw) {
        Ok(r) => r,
        Err(e) => return ToolOutcome::err(e),
    };
    let _writer = match file_writer() {
        Ok(p) => p, Err(e) => return ToolOutcome::err(e),
    };
    let style = match fs::symlink_metadata(&resolved.path) {
        Ok(meta) if meta.is_file() => match read_text_decoded(&resolved.path) {
            Ok(s) => Some(s),
            Err(e) => return ToolOutcome::err(format!("{e}，无法保留原内容，未覆盖: {}", resolved.display)),
        },
        Ok(_) => return ToolOutcome::err("目标不是普通文件，未覆盖"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return ToolOutcome::err(format!("无法确认目标状态: {e}")),
    };
    let is_new = style.is_none();
    let before = style.as_ref().map(|s| s.text.as_str()).unwrap_or("");
    let next_text = if mode == "append" {
        format!("{before}{content}")
    } else {
        content.to_owned()
    };
    let bytes = match (mode.as_str(), style.as_ref()) {
        ("append", Some(original)) => match encode_append_preserving(original, content) {
            Ok(b) => b,
            Err(e) => return ToolOutcome::err(e),
        },
        _ => encode_text_preserving(style.as_ref(), &next_text),
    };
    if let Err(e) = atomic_write(&resolved.path, &bytes, style.as_ref().map(|s| s.original_bytes.as_slice())) {
        return ToolOutcome::err(e);
    }
    let (additions, deletions) = diff_counts(before, &next_text.replace("\r\n", "\n"));
    let stat = json!({"path": resolved.display, "additions": additions, "deletions": deletions});
    let mut out = ToolOutcome::ok(
        format!(
            "已{} {}（{} 字节，+{additions} −{deletions}）",
            if is_new { "创建" } else { "写入" },
            resolved.display,
            bytes.len()
        ),
        json!({"path": resolved.display, "bytes": bytes.len(), "created": is_new, "outside_workspace": resolved.outside_workspace}),
    );
    out.change_stat = Some(stat);
    if !resolved.outside_workspace {
        let after_norm = next_text.replace("\r\n", "\n");
        out.file_change = Some(FileChange {
            rel_path: resolved.display,
            is_new,
            old_content: if is_new { None } else { capped_snapshot_text(before) },
            before_bytes: style.as_ref().and_then(|s| capped_snapshot_bytes(&s.original_bytes)),
            new_content: capped_snapshot_text(&after_norm),
            before_hash: style.as_ref().map(|s| sha1_hex(&s.original_bytes)),
            after_hash: Some(sha1_hex(&bytes)),
        });
    }
    out
}

pub fn apply_text_edit(
    source: &str,
    old_text: &str,
    new_text: &str,
    replace_all: bool,
) -> std::result::Result<(String, usize), String> {
    if old_text.is_empty() {
        return Err("old_text 不能为空".into());
    }
    let needle = old_text.replace("\r\n", "\n");
    let repl = new_text.replace("\r\n", "\n");
    let count = source.matches(&needle).count();
    if count == 0 {
        return Err("未在文件中找到完全匹配的 old_text（请核对缩进与空白，不要携带行号前缀）".into());
    }
    if count > 1 && !replace_all {
        return Err(format!(
            "old_text 在文件中匹配了 {count} 处；请补充上下文使其唯一，或设置 replace_all=true"
        ));
    }
    let updated = if replace_all {
        source.replace(&needle, &repl)
    } else {
        source.replacen(&needle, &repl, 1)
    };
    Ok((updated, if replace_all { count } else { 1 }))
}

// Only mixed-EOL text needs an LF-by-LF map. In UTF-8 and GB18030, bytes
// 0x0a and 0x0d always represent literal LF and CR, never part of a multibyte glyph.
pub(crate) fn mixed_edit_eols(style: &TextData) -> Option<Vec<bool>> {
    let bytes = &style.original_bytes;
    let eols = || bytes.iter().enumerate().filter_map(|(i, &b)| {
        (b == b'\n').then(|| i > 0 && bytes[i - 1] == b'\r')
    });
    if !style.crlf || !eols().any(|crlf| !crlf) { None } else { Some(eols().collect()) }
}

pub(crate) fn apply_edit_preserving_eols(
    source: &str, old: &str, new: &str, all: bool, endings: &mut Option<Vec<bool>>,
) -> std::result::Result<(String, usize), String> {
    let result = apply_text_edit(source, old, new, all)?;
    let Some(prior) = endings.as_mut() else { return Ok(result); };
    let needle = old.replace("\r\n", "\n");
    let old_n = needle.bytes().filter(|b| *b == b'\n').count();
    let new_n = new.bytes().filter(|b| *b == b'\n').count();
    let mut original = prior.iter().copied();
    let mut after = Vec::with_capacity(prior.len());
    let mut pos = 0;
    for (start, _) in source.match_indices(&needle).take(result.1) {
        let untouched = source[pos..start].bytes().filter(|b| *b == b'\n').count();
        after.extend(original.by_ref().take(untouched));
        // Within the replacement, reuse corresponding delimiters. Additional
        // delimiters follow the existing CRLF-on-mixed policy; deleted ones vanish.
        after.extend(original.by_ref().take(old_n.min(new_n)));
        for _ in new_n..old_n { original.next(); }
        after.resize(after.len() + new_n.saturating_sub(old_n), true);
        pos = start + needle.len();
    }
    after.extend(original);
    *prior = after;
    Ok(result)
}

pub(crate) fn encode_edited_text(style: &TextData, text: &str, endings: Option<&[bool]>) -> Vec<u8> {
    let Some(endings) = endings else { return encode_text_preserving(Some(style), text); };
    let mut restored = String::with_capacity(text.len());
    let mut parts = text.split('\n');
    restored.push_str(parts.next().unwrap_or(""));
    for (idx, part) in parts.enumerate() {
        if endings[idx] { restored.push('\r'); }
        restored.push('\n');
        restored.push_str(part);
    }
    encode_styled_body(style, &restored)
}

pub fn editor_apply_diff(workspace: &Path, args: &V) -> ToolOutcome {
    let Some(raw) = pick_str(args, &["path", "file_path", "filepath", "filePath", "file"]) else {
        return ToolOutcome::err("缺少 path 参数");
    };
    let Some(old_text) = pick_raw_str(args, &["old_text", "old_string", "oldString", "old_str"])
    else {
        return ToolOutcome::err("缺少 old_text 参数");
    };
    let Some(new_text) = pick_raw_str(args, &["new_text", "new_string", "newString", "new_str"])
    else {
        return ToolOutcome::err("缺少 new_text 参数");
    };
    let replace_all = pick_bool(args, &["replace_all", "replaceAll"], false);
    let resolved = match resolve_path(workspace, raw) {
        Ok(r) => r,
        Err(e) => return ToolOutcome::err(e),
    };
    let _writer = match file_writer() {
        Ok(p) => p, Err(e) => return ToolOutcome::err(e),
    };
    if !resolved.path.exists() {
        return ToolOutcome::err(format!("文件不存在: {}（新建文件请用 fs_write）", resolved.display));
    }
    let style = match read_text_decoded(&resolved.path) {
        Ok(s) => s,
        Err(e) => return ToolOutcome::err(format!("{e}: {}", resolved.display)),
    };
    let mut endings = mixed_edit_eols(&style);
    let (updated, count) = match apply_edit_preserving_eols(&style.text, old_text, new_text, replace_all, &mut endings) {
        Ok(v) => v,
        Err(e) => return ToolOutcome::err(e),
    };
    let bytes = encode_edited_text(&style, &updated, endings.as_deref());
    if let Err(e) = atomic_write(&resolved.path, &bytes, Some(&style.original_bytes)) {
        return ToolOutcome::err(e);
    }
    let (additions, deletions) = diff_counts(&style.text, &updated);
    let stat = json!({"path": resolved.display, "additions": additions, "deletions": deletions});
    let mut out = ToolOutcome::ok(
        format!(
            "已编辑 {}（替换 {count} 处，+{additions} −{deletions}）",
            resolved.display
        ),
        json!({"path": resolved.display, "replacements": count, "outside_workspace": resolved.outside_workspace}),
    );
    out.change_stat = Some(stat);
    if !resolved.outside_workspace {
        out.file_change = Some(FileChange {
            rel_path: resolved.display,
            is_new: false,
            old_content: capped_snapshot_text(&style.text),
            before_bytes: capped_snapshot_bytes(&style.original_bytes),
            new_content: capped_snapshot_text(&updated),
            before_hash: Some(sha1_hex(&style.original_bytes)),
            after_hash: Some(sha1_hex(&bytes)),
        });
    }
    out
}

pub fn multi_edit(workspace: &Path, args: &V) -> ToolOutcome {
    crate::multi_file_edit::execute(workspace, args)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fs_read_write_edit_grep_glob_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let w = fs_write(ws, &json!({"path":"src/hello.rs","content":"fn main() {\n    println!(\"hi\");\n}\n"}));
        assert!(w.ok, "{}", w.error);
        assert!(w.file_change.as_ref().unwrap().is_new);
        let r = fs_read(ws, &json!({"path":"src/hello.rs","offset":1,"limit":10}));
        assert!(r.ok && r.output.contains("1: fn main()"));
        let e = editor_apply_diff(ws, &json!({"path":"src/hello.rs","old_text":"\"hi\"","new_text":"\"world\""}));
        assert!(e.ok, "{}", e.error);
        assert_eq!(e.change_stat.unwrap()["additions"], 1);
        let g = crate::agent_tools_search::grep(ws, &json!({"pattern":"world"}));
        assert!(g.ok && g.output.contains("src/hello.rs:2"));
        let gl = crate::agent_tools_search::glob_files(ws, &json!({"pattern":"*.rs"}));
        assert!(gl.ok && gl.output.contains("src/hello.rs"));
        let l = fs_list(ws, &json!({"recursive":true,"max_depth":3}));
        assert!(l.ok && l.output.contains("src/hello.rs"));
    }
    #[test]
    fn exact_snapshot_preserves_bom_crlf_and_refuses_unreadable_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.txt");
        let original = b"\xef\xbb\xbfa\r\nb\n";
        fs::write(&path, original).unwrap();
        let edit = editor_apply_diff(dir.path(), &json!({"path":"a.txt","old_text":"a","new_text":"A"}));
        assert!(edit.ok, "{}", edit.error);
        assert_eq!(fs::read(&path).unwrap(), b"\xef\xbb\xbfA\r\nb\n");
        let change = edit.file_change.unwrap();
        assert_eq!(change.before_hash.as_deref(), Some(sha1_hex(original).as_str()));
        assert_eq!(STANDARD.decode(change.before_bytes.unwrap()).unwrap(), original);
        fs::write(&path, b"opaque\0bytes").unwrap();
        assert!(!fs_write(dir.path(), &json!({"path":"a.txt","content":"replacement"})).ok);
        assert_eq!(fs::read(&path).unwrap(), b"opaque\0bytes");
    }
    #[test]
    fn append_preserves_original_bom_encoding_and_each_line_ending() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("append.txt");
        for (before, suffix, after) in [
            (&b"\xef\xbb\xbfa\r\nb\n"[..], "x\n", &b"\xef\xbb\xbfa\r\nb\nx\r\n"[..]),
            (b"\xef\xbb\xbf", "x", b"\xef\xbb\xbfx"),
            (b"a\r\nb\r", "\n", b"a\r\nb\r\n"),
            (b"\xd6\xd0\r\n\xce\xc4\n", "国\n", b"\xd6\xd0\r\n\xce\xc4\n\xb9\xfa\r\n"),
        ] {
            fs::write(&path, before).unwrap();
            let result = fs_write(dir.path(), &json!({"path":"append.txt","mode":"append","content":suffix}));
            assert!(result.ok, "{}", result.error);
            assert_eq!(fs::read(&path).unwrap(), after);
            assert_eq!(STANDARD.decode(result.file_change.unwrap().before_bytes.unwrap()).unwrap(), before);
        }
    }
    #[test]
    fn compare_before_publish_never_overwrites_changed_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.txt");
        fs::write(&path, b"user edit").unwrap();
        assert!(atomic_write(&path, b"replacement", Some(b"stale")).is_err());
        assert!(atomic_write(&path, b"replacement", None).is_err());
        assert_eq!(fs::read(path).unwrap(), b"user edit");
    }
    #[test]
    fn resolve_marks_outside_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path().parent().unwrap().join("outside_probe.txt");
        let res = resolve_path(dir.path(), &parent.to_string_lossy()).unwrap();
        assert!(res.outside_workspace);
    }
    #[test]
    fn multi_edit_is_atomic_on_error() {
        let dir = tempfile::tempdir().unwrap();
        fs_write(dir.path(), &json!({"path":"a.txt","content":"alpha\nbeta\n"}));
        let bad = multi_edit(dir.path(), &json!({
            "path":"a.txt",
            "edits":[{"old_text":"alpha","new_text":"ALPHA"},{"old_text":"missing","new_text":"X"}]
        }));
        assert!(!bad.ok);
        assert_eq!(fs::read_to_string(dir.path().join("a.txt")).unwrap(), "alpha\nbeta\n");
    }
}
