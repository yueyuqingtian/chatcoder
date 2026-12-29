//! 显式离线升级到独立新副本。输入只读，使用 SQLite Backup 读取同一事务的快照，
//! 只在未公布的目标副本执行有限 ADD COLUMN / CREATE，成功后以不覆盖的方式发布。
#[path = "desktop_schema.rs"]
mod desktop_schema;
#[path="profile_projection.rs"]
mod profile_projection;
#[path="migration_intent.rs"]
pub(crate) mod migration_intent;
pub(crate) use desktop_schema::{recognized_desktop_catalog, verify_desktop_tables};

#[path = "schema_layout.rs"]
pub(crate) mod layout;
use crate::files;
use ring::rand::{SecureRandom, SystemRandom};
use rusqlite::{
    Connection, OpenFlags,
    backup::{Backup, StepResult},
};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
type Check<T> = std::result::Result<T, &'static str>;
fn db<T>(value: rusqlite::Result<T>) -> Check<T> {
    value.map_err(|_| "schema_or_copy_failed")
}

fn local_path(key: &str) -> Check<PathBuf> {
    let p = PathBuf::from(env::var_os(key).ok_or("missing_explicit_path")?);
    if !p.is_absolute()
        || p.file_name().is_none()
        || p.components()
            .any(|v| matches!(v, std::path::Component::ParentDir))
        || !p.extension().and_then(|x| x.to_str()).is_some_and(|s| {
            matches!(
                s.to_ascii_lowercase().as_str(),
                "db" | "sqlite" | "sqlite3" | "db3"
            )
        })
    {
        return Err("invalid_local_database_filename");
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        if !matches!(p.components().next(),Some(Component::Prefix(k)) if matches!(k.kind(),Prefix::Disk(_)))
            || p.components()
                .any(|p| matches!(p,Component::Normal(v) if v.to_string_lossy().contains(':')))
        {
            return Err("local_database_required");
        }
    }
    Ok(p)
}
pub(crate) fn regular(p: &Path, dir: bool) -> Check<()> {
    let m = p
        .symlink_metadata()
        .map_err(|_| "missing_or_inaccessible")?;
    if m.is_symlink() || dir != m.is_dir() || !(m.is_file() || m.is_dir()) {
        return Err("regular_local_path_required");
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return Err("regular_local_path_required");
        }
    }
    Ok(())
}
pub(crate) fn known(p: &Path) -> Check<()> {
    regular(p, false)?;
    for dir in p.ancestors().skip(1) {
        regular(dir, true)?;
    }
    let canon = p.canonicalize().map_err(|_| "missing_or_inaccessible")?;
    if Path::new(&files::plain(&canon)) != p {
        return Err("noncanonical_database_path");
    }
    // 不读取被替换成目录或链接的 WAL、回滚日志与共享内存文件。
    for suffix in ["-wal", "-shm", "-journal"] {
        let side = sibling(p, suffix);
        if !missing(&side)? {
            regular(&side, false)?;
        }
    }
    Ok(())
}
fn missing(path: &Path) -> Check<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(false),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(true),
        Err(_) => Err("inaccessible_target"),
    }
}
fn sibling(path: &Path, ext: &str) -> PathBuf {
    let mut os = path.as_os_str().to_owned();
    os.push(ext);
    PathBuf::from(os)
}
pub(crate) fn unused(target: &Path) -> Check<()> {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        if !missing(&sibling(target, suffix))? {
            return Err("target_exists");
        }
    }
    Ok(())
}
pub(crate) struct Staging(pub(crate) PathBuf);
impl Staging {
    pub(crate) fn create(parent: &Path) -> Check<Self> {
        Self::create_with(parent, fs::OpenOptions::new()).map(|(stage, _)| stage)
    }
    fn create_for_verification(parent: &Path) -> Check<(Self, fs::File)> {
        let mut opts = fs::OpenOptions::new();
        opts.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
            opts.share_mode(FILE_SHARE_READ);
        }
        Self::create_with(parent, opts)
    }
    fn create_with(parent: &Path, mut opts: fs::OpenOptions) -> Check<(Self, fs::File)> {
        let mut key = [0u8; 16];
        SystemRandom::new()
            .fill(&mut key)
            .map_err(|_| "temporary_name_unavailable")?;
        let path = parent.join(format!(
            ".chatcoder-migration-{:032x}.tmp",
            u128::from_le_bytes(key)
        ));
        unused(&path)?;
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let handle = opts.open(&path).map_err(|_| "cannot_create_staging_copy")?;
        Ok((Self(path), handle))
    }
    pub(crate) fn publish(&self, target: &Path) -> Check<()> {
        regular(&self.0, false)?;
        for suffix in ["-wal", "-shm", "-journal"] {
            if !missing(&sibling(&self.0, suffix))? {
                return Err("staging_not_finalized");
            }
        }
        fs::OpenOptions::new()
            .write(true)
            .open(&self.0)
            .and_then(|f| f.sync_all())
            .map_err(|_| "cannot_flush_staging_copy")?;
        unused(target)?;
        // 同目录同卷，目标已存在时 hard_link 失败。禁止会覆盖同名文件的 rename/copy 回退。
        fs::hard_link(&self.0, target).map_err(|_| "cannot_publish_without_overwrite")
    }
}
impl Drop for Staging {
    fn drop(&mut self) {
        // 仅移除刚刚由本进程 create_new 生成、尚未被重定向的私有临时文件。
        if regular(&self.0, false).is_ok() {
            let _ = fs::remove_file(&self.0);
        }
    }
}
pub(crate) fn open(p: &Path, write: bool) -> Check<Connection> {
    let flags = if write {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let c = db(Connection::open_with_flags(
        p,
        flags | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ))?;
    db(c.busy_timeout(Duration::from_millis(800)))?;
    db(c.execute_batch(
        "PRAGMA trusted_schema=OFF;PRAGMA foreign_keys=ON;PRAGMA temp_store=MEMORY;",
    ))?;
    if !write {
        db(c.execute_batch("PRAGMA query_only=ON;"))?;
    }
    Ok(c)
}
pub(crate) fn copy(src: &Connection, dst: &mut Connection) -> Check<()> {
    let size = db(src.query_row(
        "SELECT page_count*page_size FROM pragma_page_count,pragma_page_size",
        [],
        |r| r.get::<_, i64>(0),
    ))?;
    if !(1..=16i64 * 1024 * 1024 * 1024).contains(&size) {
        return Err("unsupported_snapshot_size");
    }
    let backup = db(Backup::new(src, dst))?;
    // 避免大库持续正常复制却撞到固定 120 秒期限；仍限制空转和总运行时长。
    let started = Instant::now();
    let mut last_progress = started;
    let mut prior_remaining = None;
    loop {
        if started.elapsed() >= Duration::from_secs(12 * 60)
            || last_progress.elapsed() >= Duration::from_secs(120) {
            return Err("snapshot_timed_out");
        }
        match db(backup.step(256))? {
            StepResult::Done => return Ok(()),
            StepResult::More => {
                let remaining=backup.progress().remaining;
                if prior_remaining.is_none_or(|prior| remaining < prior) {
                    last_progress=Instant::now();
                }
                prior_remaining=Some(remaining);
            }
            StepResult::Busy | StepResult::Locked => std::thread::sleep(Duration::from_millis(20)),
            _ => return Err("snapshot_interrupted"),
        }
    }
}
fn execute(upgrade: bool) -> Check<Value> {
    let source = local_path("CHATCODER_SQLITE")?;
    known(&source)?;
    let mut src = open(&source, false)?;
    let read = db(src.transaction())?;
    let plan = layout::inspect(&read)?;
    // plan-20261216-native-qa：在同一个只读快照上预检索引完整性与外键。
    // 仅当旧库进入模板投影路径时，允许既有空悬可空 model_id（sessions/agents -> models）在副本投影时置 NULL；其余外键错误仍拒收。
    match layout::healthy(&read) {
        Ok(()) => {}
        Err("incompatible_references")
            if plan.legacy_fts
                || plan.legacy_plan_flag
                || plan.legacy_columns
                || plan.remove_revision_triggers
                || plan.tables.iter().any(|name| name == "debug_settings") =>
        {
            let other: bool = db(read.query_row(
                r#"SELECT EXISTS(
                  SELECT 1 FROM pragma_foreign_key_check e
                  WHERE e."table" NOT IN ('sessions','agents') OR e.parent!='models')"#,
                [],
                |row| row.get(0),
            ))?;
            if other {
                return Err("incompatible_references");
            }
        }
        Err(reason) => return Err(reason),
    }
    let needs = plan.needed();
    if upgrade {
        let target = local_path("CHATCODER_SQLITE_UPGRADE_TARGET")?;
        let parent = source.parent().ok_or("missing_directory")?;
        if target.parent() != Some(parent) {
            return Err("same_directory_required");
        }
        unused(&target)?;
        let stage = Staging::create(parent)?;
        {
            let mut dest = open(&stage.0, true)?;
            copy(&read, &mut dest)?;
            db(read.commit())?;
            drop(src);
            let mode =
                db(dest.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get::<_, String>(0)))?;
            if !mode.eq_ignore_ascii_case("delete") {
                return Err("cannot_finalize_snapshot");
            }
            db(dest.execute_batch(
                "PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;",
            ))?;
            plan.apply(&mut dest)?;
            dest.close().map_err(|_| "copy_still_busy")?;
        }
        let staged = open(&stage.0, false)?;
        if layout::inspect(&staged)?.needed() {
            return Err("incomplete_staging_copy");
        }
        layout::healthy(&staged)?;
        drop(staged);
        stage.publish(&target)?;
    }
    Ok(
        json!({"schema_status":if needs&&!upgrade{"upgradeable"}else{"current"},"supported":true,
       "changed":upgrade&&needs,"added_columns":plan.columns,"added_tables":plan.tables,"added_indexes":plan.indexes,
       "legacy_revision_triggers":plan.remove_revision_triggers,
       "legacy_memory_index":plan.legacy_fts,"legacy_plan_flag":plan.legacy_plan_flag,
       "issues":[],"source_untouched":true}),
    )
}
#[path = "schema_recovery.rs"]
mod recovery;

pub fn is_recovery_verify_arg(arg: &str) -> bool {
    let flag = recovery::verify::FLAG;
    arg == flag || arg.strip_prefix(flag).is_some_and(|suffix| suffix.starts_with('='))
}

pub fn cli(args: &[String]) -> bool {
    if args.iter().any(|arg| is_recovery_verify_arg(arg)) {
        return recovery::verify::cli(args);
    }
    if args == ["--backup-db"] || args == ["--restore-db"] {
        return recovery::cli(args == ["--restore-db"]);
    }
    let result = if args == ["--schema-check"] || args == ["--upgrade-schema"] {
        execute(args == ["--upgrade-schema"])
    } else {
        Err("exclusive_schema_mode_required")
    };
    let ok = result.is_ok();
    let value=result.unwrap_or_else(|why|json!({"schema_status":"unsupported","supported":false,"changed":false,
        "added_columns":[],"added_tables":[],"added_indexes":[],"issues":[why],"source_untouched":true}));
    println!("{value}");
    ok
}
