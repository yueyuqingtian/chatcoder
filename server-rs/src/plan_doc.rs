//! 显式授权的单个计划目录。文件名完全由服务器生成，不打开任意文档；
//! 一次新建，不覆盖，不追随目录重定向。计划状态真值留在 SQLite，不回写用户可能编辑过的文件。
use crate::{files, store::*};
use ring::digest::{SHA256, digest};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub fn unavailable() -> Fault {
    fail(409, "未授权此会话的本机文本计划目录，或计划状态已变化")
}
fn desktop_mode() -> bool {
    std::env::var_os("CHATCODER_DESKTOP_INTERACTIVE").as_deref()
        == Some(std::ffi::OsStr::new("1"))
}
fn validate_local_dir(p: &Path) -> Result<PathBuf> {
    if !p.is_absolute()
        || p.parent().is_none()
        || p.components()
            .any(|v| matches!(v, std::path::Component::ParentDir))
    {
        return Err(unavailable());
    }
    #[cfg(windows)]
    if !matches!(p.components().next(),Some(std::path::Component::Prefix(pre)) if matches!(pre.kind(),std::path::Prefix::Disk(_)))
    {
        return Err(unavailable());
    }
    Ok(p.to_path_buf())
}
pub fn root() -> Result<PathBuf> {
    let root = std::env::var_os("CHATCODER_LOCAL_PLAN_ROOT")
        .map(PathBuf::from)
        .ok_or_else(unavailable)?;
    validate_local_dir(&root)
}
pub fn registered(project: &str) -> Result<PathBuf> {
    if std::env::var_os("CHATCODER_LOCAL_PLAN_ROOT").is_some() {
        let approved = root()?;
        if Path::new(project) != approved {
            return Err(unavailable());
        }
        return Ok(approved);
    }
    if !desktop_mode() {
        return Err(unavailable());
    }
    let dir = validate_local_dir(Path::new(project))?;
    plain(&dir, true)?;
    Ok(dir)
}
pub fn name(sid: i64, tid: i64) -> String {
    format!("ai/chatcoder-plan-{sid}-{tid}.md")
}

fn plain(path: &Path, dir: bool) -> Result<()> {
    let meta = path.symlink_metadata().map_err(|_| unavailable())?;
    if meta.is_symlink() || (dir && !meta.is_dir()) || (!dir && !meta.is_file()) {
        return Err(unavailable());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(unavailable());
        }
    }
    Ok(())
}
fn guard(dir: &Path) -> Result<File> {
    plain(dir, true)?;
    let mut opt = OpenOptions::new();
    opt.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        };
        opt.share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let f = opt.open(dir).map_err(|_| unavailable())?;
    if !f.metadata().map_err(|_| unavailable())?.is_dir() {
        return Err(unavailable());
    }
    plain(dir, true)?;
    Ok(f)
}
struct Scoped {
    _workspace: File,
    _plans: File,
    path: PathBuf,
}
fn checked_in(base: Option<&Path>, sid: i64, tid: i64, create_dir: bool) -> Result<Scoped> {
    let approved = match (std::env::var_os("CHATCODER_LOCAL_PLAN_ROOT"), base) {
        (Some(_), _) => root()?,
        (None, Some(dir)) if desktop_mode() => validate_local_dir(dir)?,
        _ => return Err(unavailable()),
    };
    let workspace = guard(&approved)?;
    let canonical = fs::canonicalize(&approved).map_err(|_| unavailable())?;
    if Path::new(&files::plain(&canonical)) != approved {
        return Err(unavailable());
    }
    let folder = canonical.join("ai");
    if create_dir && std::env::var_os("CHATCODER_LOCAL_PLAN_ROOT").is_none() && desktop_mode() && !folder.exists() {
        let _ = fs::create_dir_all(&folder);
    }
    let plans = guard(&folder)?;
    if folder.canonicalize().map_err(|_| unavailable())? != folder {
        return Err(unavailable());
    }
    Ok(Scoped {
        _workspace: workspace,
        _plans: plans,
        path: canonical.join(name(sid, tid)),
    })
}
fn checked(sid: i64, tid: i64) -> Result<Scoped> {
    checked_in(None, sid, tid, false)
}
pub(crate) fn hash(bytes: &[u8]) -> String {
    digest(&SHA256, bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
pub async fn check() -> Result<()> {
    tokio::task::spawn_blocking(|| checked(0, 0).map(drop))
        .await
        .map_err(|_| unavailable())?
}
pub async fn write_in(base: Option<PathBuf>, sid: i64, tid: i64, body: &str) -> Result<String> {
    if body.trim().is_empty() || body.chars().count() > 16000 || body.contains('\0') {
        return Err(fail(413, "计划为空或超过 16000 字符，未创建文档"));
    }
    let bytes = body.as_bytes().to_vec();
    tokio::task::spawn_blocking(move || {
        let scope = checked_in(base.as_deref(), sid, tid, true)?;
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&scope.path)
            .map_err(|_| fail(409, "计划文档已存在或无法新建，没有覆盖"))?;
        f.write_all(&bytes)
            .and_then(|()| f.sync_all())
            .map_err(|_| fail(503, "计划文档保存失败，未发布确认请求"))?;
        plain(&scope.path, false)?;
        Ok(hash(&bytes))
    })
    .await
    .map_err(|_| unavailable())?
}
pub async fn read_in(base: Option<PathBuf>, sid: i64, tid: i64, want: String) -> Result<String> {
    tokio::task::spawn_blocking(move || {
        let scope = checked_in(base.as_deref(), sid, tid, false)?;
        plain(&scope.path, false)?;
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            };
            options
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .share_mode(FILE_SHARE_READ);
        }
        let f = options.open(&scope.path).map_err(|_| unavailable())?;
        if !f.metadata().map_err(|_| unavailable())?.is_file() {
            return Err(unavailable());
        }
        let mut data = Vec::new();
        f.take(64001)
            .read_to_end(&mut data)
            .map_err(|_| unavailable())?;
        if data.len() > 64000 || hash(&data) != want {
            return Err(fail(409, "计划文档已有改动，请重新生成后再确认"));
        }
        String::from_utf8(data).map_err(|_| unavailable())
    })
    .await
    .map_err(|_| unavailable())?
}
