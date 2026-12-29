//! plan-b2-r4：只生成全新文件。备份保留旧表结构（含提交的 WAL），恢复在私有副本上校验、升级；
//! 不触碰正在使用的损坏库，不做自动切换。不启动 HTTP、读取默认用户库或访问网络。
use super::{copy, db, files, known, layout, local_path, missing, open, regular, sibling, unused, Check, Staging};
use ring::digest::{Context, SHA256};

#[path = "schema_recovery_verify.rs"]
pub(super) mod verify;
use serde_json::{json,Value};
use rusqlite::Connection;
use std::{
    env, fs,
    io::{Read, Write},
    path::Path,
    sync::{Arc, atomic::{AtomicBool, Ordering}},
    time::{Duration, Instant},
};

const MAX_BYTES:u64=16*1024*1024*1024;
const VALIDATION_WINDOW: Duration = Duration::from_secs(120);
const VALIDATION_TIMEOUT: &str = "snapshot_validation_timed_out";
const CHECK_VM_OPS: i32 = 4096;

#[derive(Clone)]
struct Validation {
    deadline: Instant,
    state: Arc<ValidationState>,
}
struct ValidationState {
    armed: AtomicBool,
    interrupted: AtomicBool,
}
impl Validation {
    fn new(deadline: Instant) -> Self {
        Self {
            deadline,
            state: Arc::new(ValidationState {
                armed: AtomicBool::new(true),
                interrupted: AtomicBool::new(false),
            }),
        }
    }

    fn poll(&self) -> bool {
        if !self.state.armed.load(Ordering::Relaxed) || Instant::now() < self.deadline {
            return false;
        }
        self.state.interrupted.store(true, Ordering::Relaxed);
        true
    }

    fn complete<T>(&self, result: Check<T>) -> Check<T> {
        // The backup transaction remains open for SQLite Backup. Do not spend
        // the validation gate on the later copy, commit or final file hash.
        self.state.armed.store(false, Ordering::Relaxed);
        if self.state.interrupted.load(Ordering::Relaxed)
            || result.is_ok() && Instant::now() >= self.deadline
        {
            return Err(VALIDATION_TIMEOUT);
        }
        result
    }
}

struct ValidationHook<'c> {
    connection: &'c mut Connection,
    attached: bool,
}
impl<'c> ValidationHook<'c> {
    fn install(connection: &'c mut Connection, state: Validation) -> Check<Self> {
        db(connection.progress_handler(CHECK_VM_OPS, Some(move || state.poll())))?;
        Ok(Self { connection, attached: true })
    }

    fn detach(mut self) -> Check<()> {
        db(self.connection.progress_handler(0, None::<fn() -> bool>))?;
        self.attached = false;
        Ok(())
    }
}
impl Drop for ValidationHook<'_> {
    fn drop(&mut self) {
        if self.attached {
            let _ = self.connection.progress_handler(0, None::<fn() -> bool>);
        }
    }
}

fn with_validation<T>(
    connection: &mut Connection,
    run: impl FnOnce(&mut Connection, &Validation) -> Check<T>,
) -> Check<T> {
    // Per validation on isolated maintenance connections, not an OS I/O or
    // lock deadline. Install before opening the source read transaction.
    let phase = Validation::new(Instant::now() + VALIDATION_WINDOW);
    let hook = ValidationHook::install(connection, phase.clone())?;
    let result = run(&mut *hook.connection, &phase);
    let removed = hook.detach();
    if phase.state.interrupted.load(Ordering::Relaxed) {
        return Err(VALIDATION_TIMEOUT);
    }
    // Do not replace an ordinary layout/integrity/lock error with an elapsed
    // timer or a cleanup error. A cleanup error may still veto success.
    result.and_then(|value| removed.map(|()| value))
}

fn check_snapshot_pages(pages: i64, page_size: i64) -> Check<()> {
    let page_size = u64::try_from(page_size).map_err(|_| "unsupported_snapshot_size")?;
    let size = u64::try_from(pages).ok().and_then(|pages| pages.checked_mul(page_size));
    if !(512..=65536).contains(&page_size) || !page_size.is_power_of_two()
        || !size.is_some_and(|size| (1..=MAX_BYTES).contains(&size))
    {
        return Err("unsupported_snapshot_size");
    }
    Ok(())
}

fn inspect_snapshot(
    connection: &Connection,
    phase: &Validation,
    expected_upgrade: Option<bool>,
) -> Check<layout::Plan> {
    inspect_snapshot_with(connection, phase, expected_upgrade, |_| Ok(())).map(|(plan, ())| plan)
}

fn inspect_snapshot_with<T>(
    connection: &Connection,
    phase: &Validation,
    expected_upgrade: Option<bool>,
    after_health: impl FnOnce(&layout::Plan) -> Check<T>,
) -> Check<(layout::Plan, T)> {
    phase.complete((|| {
        if Instant::now() >= phase.deadline {
            return Err(VALIDATION_TIMEOUT);
        }
        let (pages, page_size) = db(connection.query_row(
            "SELECT page_count,page_size FROM pragma_page_count,pragma_page_size",
            [],
            |row| Ok((row.get(0)?,row.get(1)?)),
        ))?;
        check_snapshot_pages(pages, page_size)?;
        let plan = layout::inspect(connection)?;
        if expected_upgrade.is_some_and(|expected| plan.needed() != expected) {
            return Err("unexpected_snapshot_schema");
        }
        layout::healthy(connection)?;
        // Still inside the same read transaction and armed VM deadline.
        let detail = after_health(&plan)?;
        Ok((plan, detail))
    })())
}

fn standalone(p:&Path)->Check<()> {
    for ext in ["-wal","-shm","-journal"] {
        if !missing(&sibling(p,ext))? {return Err("standalone_backup_required");}
    }
    Ok(())
}
fn target_ready(p:&Path)->Check<()> {
    let parent=p.parent().ok_or("missing_directory")?;
    for dir in parent.ancestors(){regular(dir,true)?;}
    if Path::new(&files::plain(&parent.canonicalize().map_err(|_|"missing_directory")?))!=parent{
        return Err("noncanonical_database_path");
    }
    unused(p)
}
// 恢复校验的正是随后交给 SQLite 的字节，不在另一遍打开源文件后再信任旧摘要。
fn stream(path:&Path,mut output:Option<fs::File>)->Check<String>{
    let mut src=fs::File::open(path).map_err(|_|"cannot_read_snapshot")?;
    let size=src.metadata().map_err(|_|"cannot_read_snapshot")?.len();
    if !(1..=MAX_BYTES).contains(&size){return Err("unsupported_snapshot_size");}
    let mut n=0u64;
    let mut hash=Context::new(&SHA256);
    let mut buf=vec![0u8;128*1024];
    let deadline=Instant::now()+Duration::from_secs(180);
    loop{
        if Instant::now()>=deadline{return Err("snapshot_timed_out");}
        let len=src.read(&mut buf).map_err(|_|"cannot_read_snapshot")?;
        if len==0{break;}
        n+=len as u64;
        if n>size{return Err("snapshot_changed");}
        hash.update(&buf[..len]);
        if let Some(dst)=output.as_mut(){dst.write_all(&buf[..len]).map_err(|_|"cannot_write_snapshot")?;}
    }
    if n!=size{return Err("snapshot_changed");}
    Ok(hash.finish().as_ref().iter().map(|x|format!("{x:02x}")).collect())
}
fn finalize_mode(c:&rusqlite::Connection)->Check<()> {
    let mode=db(c.query_row("PRAGMA journal_mode=DELETE",[],|r|r.get::<_,String>(0)))?;
    if !mode.eq_ignore_ascii_case("delete"){return Err("cannot_finalize_snapshot");}
    db(c.execute_batch("PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;"))
}
fn checksum(value:Option<&str>)->Check<String>{
    let value=value.ok_or("expected_backup_sha256_required")?;
    if value.len()!=64||!value.bytes().all(|b|b.is_ascii_hexdigit()){return Err("invalid_backup_sha256");}
    Ok(value.to_ascii_lowercase())
}
fn run(source:&Path,target:&Path,restore:bool,expected:Option<&str>)->Check<Value>{
    known(source)?;target_ready(target)?;
    let expected=if restore{Some(checksum(expected)?)}else{None};
    let stage=Staging::create(target.parent().ok_or("missing_directory")?)?;
    let (from,changed,upgradeable)=if let Some(expected)=expected {
        standalone(source)?;
        let dst=fs::OpenOptions::new().write(true).open(&stage.0).map_err(|_|"cannot_write_snapshot")?;
        let digest=stream(source,Some(dst))?;
        if digest!=expected{return Err("backup_sha256_mismatch");}
        // 首次 SQLite 打开的是已经验证的私有文件；禁止在用户备份上修结构或修日志。
        let mut c=open(&stage.0,true)?;
        let plan=with_validation(&mut c,|c,phase|inspect_snapshot(c,phase,None))?;
        let needs=plan.needed();
        finalize_mode(&c)?;
        if needs {
            // The private upgrade runs its own integrity/reference checks inside
            // its write transaction. A timeout only affects this unpublished stage.
            with_validation(&mut c,|c,phase|phase.complete(plan.apply(c)))?;
        }
        c.close().map_err(|_|"copy_still_busy")?;
        (Some(expected),needs,false)
    }else{
        let mut c=open(source,false)?;
        let (dest,needs)=with_validation(&mut c,|c,phase|{
            let snapshot=db(c.transaction())?;
            // Size, structure, integrity and Backup all see this read snapshot
            // (including committed WAL). Reject invalid geometry before scans.
            let plan=inspect_snapshot(&snapshot,phase,None)?;
            let mut dest=open(&stage.0,true)?;
            copy(&snapshot,&mut dest)?;
            db(snapshot.commit())?;
            Ok((dest,plan.needed()))
        })?;
        drop(c);
        finalize_mode(&dest)?;
        dest.close().map_err(|_|"copy_still_busy")?;
        (None,false,needs)
    };
    standalone(&stage.0)?;
    let mut checked=open(&stage.0,false)?;
    with_validation(&mut checked,|c,phase|inspect_snapshot(c,phase,Some(upgradeable)))?;
    checked.close().map_err(|_|"copy_still_busy")?;
    let digest=stream(&stage.0,None)?;
    target_ready(target)?;
    stage.publish(target)?;
    Ok(json!({"ok":true,"operation":if restore{"restore"}else{"backup"},"published":true,
        "file_sha256":digest,"from_backup_sha256":from,"upgraded":changed,"upgrade_needed":upgradeable,
        "source_opened_for_write":false}))
}
pub(super) fn cli(restore:bool)->bool{
    let expected=env::var("CHATCODER_SQLITE_BACKUP_SHA256").ok();
    let result=(||run(&local_path("CHATCODER_SQLITE")?,&local_path("CHATCODER_SQLITE_RECOVERY_TARGET")?,
        restore,expected.as_deref()))();
    let ok=result.is_ok();
    println!("{}",result.unwrap_or_else(|issue|json!({"ok":false,"operation":if restore{"restore"}else{"backup"},
        "published":false,"source_opened_for_write":false,"issues":[issue]})));
    ok
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_pages_reject_invalid_geometry_before_expensive_checks() {
        let limit = (MAX_BYTES / 4096) as i64;
        for (pages, bytes) in [(1, 512),(limit,4096),(1,65536)] {
            assert_eq!(check_snapshot_pages(pages,bytes),Ok(()));
        }
        for (pages, bytes) in [(0,4096),(-1,4096),(limit+1,4096),
            (1,0),(1,1023),(1,-4096),(i64::MAX,65536)] {
            assert_eq!(check_snapshot_pages(pages,bytes),Err("unsupported_snapshot_size"));
        }
    }

    #[test]
    fn elapsed_success_is_not_published_but_known_sql_failure_keeps_its_issue() {
        let phase = Validation::new(Instant::now());
        assert_eq!(phase.complete(Ok(())),Err(VALIDATION_TIMEOUT));
        let phase = Validation::new(Instant::now());
        assert_eq!(phase.complete(Err::<(),_>("integrity_check_failed")),Err("integrity_check_failed"));
        assert!(!phase.poll(), "copy and commit must not inherit the validation timer");
    }

    #[test]
    fn sqlite_vm_interruption_is_owned_and_hook_detaches() {
        let mut c = Connection::open_in_memory().unwrap();
        let phase = Validation::new(Instant::now());
        let hook = ValidationHook::install(&mut c,phase.clone()).unwrap();
        let query = "WITH RECURSIVE count(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM count WHERE n<10000)
                     SELECT sum(n) FROM count";
        let error = hook.connection.query_row(query,[],|r|r.get::<_,i64>(0)).unwrap_err();
        assert_eq!(error.sqlite_error_code(),Some(rusqlite::ErrorCode::OperationInterrupted));
        assert_eq!(phase.complete(db(Err::<i64,_>(error))),Err(VALIDATION_TIMEOUT));
        hook.detach().unwrap();
        assert!(c.query_row(query,[],|r|r.get::<_,i64>(0)).is_ok());
    }
}
