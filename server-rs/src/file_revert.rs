//! 按轮撤销。仅允许显式选定目录中有完整前后指纹的已登记改动；不回退到 git reset 或整目录覆盖。
//! 先核对记录与文件，再准备同目录临时文件。使用独占创建和无覆盖发布；数据库拒绝提交时恢复旧版本。
use crate::{
    App, entries,
    input::Input,
    prefix::{id, list},
    products, reviews, room_live,
    store::*,
    supervisor::Supervisor,
    undo::{self, Plan},
};
use ring::digest::{SHA1_FOR_LEGACY_USE_ONLY, digest};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::SemaphorePermit;

#[path="rollback_files.rs"]
pub(crate) mod rollback_files;

const LIMIT: u64 = 8 * 1024 * 1024;
fn interrupted() -> Fault {
    fail(409, "文件或记录已发生变化，未继续撤销，请刷新")
}
fn unsupported() -> Fault {
    fail(
        409,
        "仅能自动恢复当前工作区中有完整校验记录的普通文件，请先手动核对其他文件",
    )
}
fn problem() -> Fault {
    fail(409, "无法安全完成文件操作，请检查工作区和保留的恢复副本")
}
fn show(value: &V) -> String {
    match value {
        V::String(text) => format!(
            "'{}'",
            text.replace('\\', "\\\\")
                .replace('\'', "\\'")
                .replace('\n', "\\n")
                .replace('\r', "\\r")
        ),
        V::Object(o) => format!(
            "{{{}}}",
            o.iter()
                .map(|(k, v)| format!("'{k}': {}", show(v)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        V::Array(a) => format!("[{}]", a.iter().map(show).collect::<Vec<_>>().join(", ")),
        _ => value.to_string(),
    }
}
fn detail(tid: i64, code: &str, msg: &str, conflicts: &[V], later: &[i64]) -> Fault {
    let body = json!({"code":code,"message":msg,"turn_id":tid,"conflicts":conflicts,"later_turn_ids":later});
    let status = if matches!(code, "order_violation" | "conflict" | "rolled_back") {
        409
    } else {
        400
    };
    let mut fault = fail(status, show(&body));
    fault.1["detail"] = body;
    fault
}
#[derive(PartialEq)]
struct Selection {
    plan: Plan,
    ids: Vec<i64>,
    files: Vec<String>,
}
fn select(c: &Connection, i: &Input) -> Result<Selection> {
    let tid = i.id("turn_id")?;
    let mut plan = match undo::read(c, tid) {
        Ok(v) => v,
        Err(f) if f.0.as_u16() == 404 => {
            return Err(detail(
                tid,
                "no_snapshot",
                "该轮次无可撤销的文件改动",
                &[],
                &[],
            ));
        }
        Err(f) if f.0.as_u16() == 400 => {
            return Err(detail(
                tid,
                "rolled_back",
                "该轮次已回滚，不可重复操作",
                &[],
                &[],
            ));
        }
        Err(f) => return Err(f),
    };
    let sid = plan.base.sid;
    let wanted = reviews::more(c, i, tid, sid)?;
    let ids: Vec<i64> = serde_json::from_str(&wanted).map_err(|_| interrupted())?;
    let last = ids.last().copied().unwrap_or(tid);
    if c.query_row("SELECT EXISTS(SELECT 1 FROM turn_snapshots WHERE session_id=? AND rolled_back AND turn_id IN (SELECT value FROM json_each(?)))",
    params![sid,wanted],|r|r.get::<_,bool>(0))?{
    return Err(detail(tid,"rolled_back","该轮次已回滚，不可重复操作",&[],&[]))
 }
    let lock = products::revert_lock(c, sid)?;
    let later = list(&lock["pending_turn_ids"])
        .iter()
        .map(id)
        .filter(|n| *n > last)
        .collect::<Vec<_>>();
    if let Some(next) = later.first() {
        return Err(detail(
            tid,
            "order_violation",
            &format!("请先撤销更晚轮次（#{next}）的改动"),
            &[],
            &later,
        ));
    }
    if plan.base.workspace.is_empty() {
        return Err(detail(
            tid,
            "no_workspace",
            "该会话没有可用的工作区",
            &[],
            &[],
        ));
    }
    plan.writes.retain(|r| ids.contains(&id(&r["turn_id"])));
    plan.snapshots.retain(|r| ids.contains(&id(&r["turn_id"])));
    if plan.writes.is_empty() {
        return Err(detail(tid, "no_writes", "该轮次没有文件改动", &[], &[]));
    }
    if plan.snapshots.len()!=ids.len()||c.query_row("SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND status='running')
     OR EXISTS(SELECT 1 FROM agents WHERE session_id=?1 AND status='running')
     OR EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND inherited AND id IN (SELECT value FROM json_each(?2)))",
     params![sid,wanted],|r|r.get::<_,bool>(0))?{return Err(interrupted())}
    let mut files = vec![];
    for row in &plan.writes {
        let name = reviews::key(row["path"].as_str().unwrap_or_default());
        if !files.contains(&name) {
            files.push(name)
        }
    }
    Ok(Selection { plan, ids, files })
}
fn sha(bytes: &[u8]) -> String {
    digest(&SHA1_FOR_LEGACY_USE_ONLY, bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn fingerprint(path: &Path) -> Result<Option<String>> {
    let meta = match path.symlink_metadata() {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(problem()),
    };
    if !meta.is_file() || meta.len() > LIMIT {
        return Err(unsupported());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    fs::File::open(path)
        .and_then(|f| f.take(LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|_| problem())?;
    if bytes.len() as u64 != meta.len() {
        return Err(interrupted());
    }
    Ok(Some(sha(&bytes)))
}
// The whole selected batch has one sticky host authorization. It travels
// from staging to the writer so closure never interrupts admitted work.
struct FirstWrite {
    host: Supervisor,
    admitted: bool,
}
impl FirstWrite {
    fn new(host: Supervisor) -> Self {
        Self { host, admitted: false }
    }

    fn admit(&mut self) -> Result<()> {
        if !self.admitted {
            if self.host.is_closing() {
                return Err(fail(503, "服务正在关闭"));
            }
            self.admitted = true;
        }
        Ok(())
    }
}

struct Step {
    target: PathBuf,
    name: String,
    old: Option<String>,
    new: Option<String>,
    original: Option<PathBuf>,
    staged: Option<PathBuf>,
    published: bool,
}
impl Step {
    fn check(&self, root: &Path) -> Result<()> {
        if entries::resolve(root, &self.name)? != self.target
            || fingerprint(&self.target)? != self.old
        {
            return Err(interrupted());
        }
        Ok(())
    }
    fn move_into_place(
        &mut self,
        root: &Path,
        nonce: &str,
        index: usize,
        first_write: &mut FirstWrite,
    ) -> Result<()> {
        self.check(root)?;
        if let Some(hash) = &self.old {
            let backup = self
                .target
                .with_file_name(format!(".chatcoder-undo-{nonce}-{index}.bak"));
            first_write.admit()?;
            fs::hard_link(&self.target, &backup).map_err(|_| problem())?;
            if fingerprint(&backup)?.as_ref() != Some(hash) || self.check(root).is_err() {
                let _ = fs::remove_file(backup);
                return Err(interrupted());
            }
            if fs::remove_file(&self.target).is_err() {
                let _ = fs::remove_file(backup);
                return Err(problem());
            }
            self.original = Some(backup)
        }
        if let Some(path) = self.staged.as_ref() {
            if fingerprint(path)? != self.new {
                return Err(interrupted());
            }
            fs::hard_link(path, &self.target).map_err(|_| problem())?;
            self.published = true;
        }
        if fingerprint(&self.target)? != self.new {
            return Err(interrupted());
        }
        Ok(())
    }
    fn cleanup(&mut self, root: &Path, committed: bool) -> bool {
        if entries::resolve(root, &self.name).ok().as_ref() != Some(&self.target) {
            return false;
        }
        if !committed
            && self.published
            && (fingerprint(&self.target).ok() != Some(self.new.clone())
                || fs::remove_file(&self.target).is_err())
        {
            return false;
        }
        if let Some(backup) = &self.original {
            if fingerprint(backup).ok() != Some(self.old.clone()) {
                return false;
            }
            if !committed && fs::hard_link(backup, &self.target).is_err() {
                return false;
            }
            if fs::remove_file(backup).is_err() {
                return false;
            }
        }
        if let Some(path) = &self.staged
            && (fingerprint(path).ok() != Some(self.new.clone()) || fs::remove_file(path).is_err())
        {
            return false;
        }
        true
    }
}
struct Batch {
    root: PathBuf,
    steps: Vec<Step>,
    conflicts: Vec<V>,
    committed: AtomicBool,
}
impl Batch {
    fn observe_commit(&self) {
        self.committed.store(true, Ordering::Release);
    }

    fn finish(&mut self) -> bool {
        let committed = *self.committed.get_mut();
        let mut ok = true;
        for mut step in self.steps.drain(..).rev() {
            ok &= step.cleanup(&self.root, committed)
        }
        ok
    }
}
impl Drop for Batch {
    fn drop(&mut self) {
        if !self.steps.is_empty() && !self.finish() {
            eprintln!("撤销操作未完全清理；恢复副本保留在对应文件目录")
        }
    }
}
// Shared only by the waiting revert and Store's post-commit encoder. Keep
// the file-writer permit alive for an orphan as well, until Batch is dropped.
struct CommitOwner {
    batch: Batch,
    _writer: Arc<SemaphorePermit<'static>>,
}
impl CommitOwner {
    fn finish(owner: Arc<Self>) -> bool {
        // Do not take or compensate the batch if a writer still owns it.
        let Ok(mut owner) = Arc::try_unwrap(owner) else {
            return false;
        };
        owner.batch.finish()
    }
}

fn prepare(
    s: &Selection,
    allow: bool,
    first_write: FirstWrite,
) -> Result<(Batch, FirstWrite)> {
    let root = Path::new(&s.plan.base.workspace)
        .canonicalize()
        .map_err(|_| unsupported())?;
    if let Some(raw_undo) = std::env::var_os("CHATCODER_UNDO_ROOT") {
        let selected = Some(PathBuf::from(raw_undo))
            .filter(|p| p.is_absolute())
            .and_then(|p| p.canonicalize().ok())
            .ok_or_else(unsupported)?;
        if root != selected {
            return Err(unsupported());
        }
    } else if std::env::var_os("CHATCODER_DESKTOP_INTERACTIVE").as_deref()
        != Some(std::ffi::OsStr::new("1"))
    {
        return Err(unsupported());
    }
    if !root.is_dir() || root.parent().is_none() {
        return Err(unsupported());
    }
    prepare_at_root(s,allow,first_write,root)
}
fn prepare_at_root(s:&Selection,allow:bool,mut first_write:FirstWrite,root:PathBuf)->Result<(Batch,FirstWrite)>{
    let view = undo::preview(s.plan.clone())?;
    let conflicts = list(&view["conflicts"]).to_vec();
    if !allow && !conflicts.is_empty() {
        return Err(detail(
            s.plan.base.tid,
            "conflict",
            &format!("{} 个文件无法安全撤销，本次未修改任何文件", conflicts.len()),
            &conflicts,
            &[],
        ));
    }
    if s.files.len() > 64 {
        return Err(unsupported());
    }
    let nonce = room_live::key()?;
    let mut batch = Batch {
        root,
        steps: vec![],
        conflicts,
        committed: AtomicBool::new(false),
    };
    for (n, f) in list(&view["files"]).iter().enumerate() {
        if f["conflict"] == true {
            continue;
        }
        let name = f["path"].as_str().ok_or_else(unsupported)?.to_owned();
        if name.split('/').any(|p| p.starts_with('.')) {
            return Err(unsupported());
        }
        let target = entries::resolve(&batch.root, &name)?;
        let same = |r: &&V| {
            reviews::project_key(&s.plan.base.workspace, r["path"].as_str().unwrap_or("")) == name
        };
        let mut matched = s.plan.writes.iter().filter(same);
        let first = matched.next().ok_or_else(unsupported)?;
        let last = matched.next_back().unwrap_or(first);
        if first["binary"] == true
            || last["binary"] == true
            || first["op"].is_null()
            || last["op"].is_null()
        {
            return Err(unsupported());
        }
        let old = if last["op"] == "delete" {
            None
        } else {
            Some(
                last["after_hash"]
                    .as_str()
                    .ok_or_else(unsupported)?
                    .to_owned(),
            )
        };
        let new = if first["op"] == "create" {
            None
        } else {
            Some(
                first["before_hash"]
                    .as_str()
                    .ok_or_else(unsupported)?
                    .to_owned(),
            )
        };
        let mut step = Step {
            target,
            name,
            old,
            new,
            original: None,
            staged: None,
            published: false,
        };
        step.check(&batch.root)?;
        if let Some(hash) = &step.new {
            // A legacy normalized text/hash pair cannot establish its original
            // encoding or newlines. Do not guess, even if the display text matches.
            let body = crate::agent_tools_fs::exact_preimage(first).ok_or_else(|| fail(409, "旧版或超限记录缺少原始字节备份，无法安全自动撤销，请手动核对"))?;
            if body.len() as u64 > LIMIT || sha(&body) != *hash { return Err(unsupported()); }
            let path = step
                .target
                .with_file_name(format!(".chatcoder-undo-{nonce}-{n}.tmp"));
            first_write.admit()?;
            let mut tmp = fs::File::create_new(&path).map_err(|_| problem())?;
            let result = (|| {
                if step.old.is_some() {
                    tmp.set_permissions(step.target.metadata()?.permissions())?;
                }
                tmp.write_all(&body)?;
                tmp.sync_all()
            })();
            drop(tmp);
            if result.is_err() {
                let _ = fs::remove_file(path);
                return Err(problem());
            }
            step.staged = Some(path)
        }
        batch.steps.push(step)
    }
    for (n, step) in batch.steps.iter_mut().enumerate() {
        step.move_into_place(&batch.root, &nonce, n, &mut first_write)?
    }
    Ok((batch, first_write))
}
fn commit(
    c: &Connection,
    i: &Input,
    s: &Selection,
    restored: usize,
    deleted: usize,
    conflicts: Vec<V>,
    mut first_write: FirstWrite,
) -> Result {
    if &select(c, i)? != s {
        return Err(interrupted());
    }
    let sid = s.plan.base.sid;
    let tid = s.plan.base.tid;
    let target = json!(s.ids);
    // With no disk effect (e.g. all conflicts skipped), this is first.
    first_write.admit()?;
    c.execute("DELETE FROM rollback_writes WHERE session_id=? AND turn_id IN (SELECT value FROM json_each(?))",params![sid,target])?;
    c.execute(
        "DELETE FROM file_reviews WHERE turn_id IN (SELECT value FROM json_each(?))",
        [&target],
    )?;
    c.execute("UPDATE turn_snapshots SET file_list='[]',new_files='[]' WHERE session_id=? AND turn_id IN (SELECT value FROM json_each(?))",params![sid,target])?;
    c.execute(
        "INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'revert_files',?)",
        params![
            sid,
            tid,
            json!({"restored":restored,"deleted":deleted,"turn_ids":target,"conflicts":conflicts})
        ],
    )?;
    Ok(
        json!({"ok":true,"turn_id":tid,"turn_ids":target,"restored":restored,"deleted":deleted,"skipped":conflicts.len(),
    "conflicts":conflicts,"files":s.files,"code":null,"reason":null,"later_turn_ids":[]}),
    )
}
async fn revert(app: App, i: Input) -> Result {
    let allow = i.flag("allow_partial")?;
    let _permit = tokio::time::timeout(Duration::from_millis(1500), entries::WRITER.acquire())
        .await
        .map_err(|_| fail(429, "撤销排队超时"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
    let i = Arc::new(i);
    let first = i.clone();
    let selected = Arc::new(app.db.run(false, move |c| select(c, &first)).await?);
    let sid = selected.plan.base.sid;
    let last = *selected.ids.last().unwrap();
    let copy = selected.clone();
    let first_write = FirstWrite::new(app.supervisor.clone());
    // The async waiter may disappear during preparation. Keep the permit
    // with the blocking file operations and with their returned Batch, not
    // only on the waiting stack. Batch drops before the permit in CommitOwner.
    let _permit = Arc::new(_permit);
    let prepare_permit = _permit.clone();
    let (owner, first_write) = tokio::task::spawn_blocking(move || {
        let (batch, first_write) = prepare(&copy, allow, first_write)?;
        Ok::<_, Fault>((Arc::new(CommitOwner { batch, _writer: prepare_permit }), first_write))
    })
    .await
    .map_err(|_| problem())??;
    let restored = owner.batch.steps.iter().filter(|s| s.staged.is_some()).count();
    let deleted = owner.batch.steps.len() - restored;
    let conflicts = owner.batch.conflicts.clone();
    let writer = owner.clone();
    let result = app
        .db
        .run_then(
            true,
            move |c| commit(c, &i, &selected, restored, deleted, conflicts, first_write),
            // Only this encoder owns the worker's reference. Store calls it
            // after commit and after returning the DB connection and slot.
            move |reply| {
                writer.batch.observe_commit();
                reply
            },
        )
        .await;
    let ok = result.is_ok();
    let clean = tokio::task::spawn_blocking(move || CommitOwner::finish(owner))
        .await
        .map_err(|_| problem())?;
    app.disk.clear();
    if !clean && !ok {
        return Err(problem());
    }
    let mut reply = result?;
    if !clean {
        reply["recovery_warning"] = json!("目录保留了恢复副本，需检查后手动清理")
    }
    app.hub.publish(
        sid,
        "turn.files_reverted",
        json!({"turn_id":last,"turn_ids":reply["turn_ids"]}),
    );
    Ok(reply)
}
pub async fn handle(app: &App, i: Input) -> Result {
    if !app.db.writable() {
        return Err(fail(403, "当前数据库为只读"));
    }
    tokio::spawn(revert(app.clone(), i))
        .await
        .map_err(|_| problem())?
}

#[cfg(test)]
mod commit_owner_tests {
    use super::*;
    use tokio::sync::Semaphore;

    // These tests own no real paths, files, DB, runtime, or external inputs.
    fn empty_owner(slot: &'static Semaphore) -> Arc<CommitOwner> {
        Arc::new(CommitOwner {
            batch: Batch {
                root: PathBuf::new(),
                steps: vec![],
                conflicts: vec![],
                committed: AtomicBool::new(false),
            },
            _writer: Arc::new(slot.try_acquire().unwrap()),
        })
    }

    #[test]
    fn writer_retains_orphan_until_post_commit_observation() {
        static SLOT: Semaphore = Semaphore::const_new(1);
        let waiting = empty_owner(&SLOT);
        let writer = waiting.clone();
        let weak = Arc::downgrade(&waiting);
        drop(waiting);
        assert_eq!(SLOT.available_permits(), 0);
        assert!(!writer.batch.committed.load(Ordering::Acquire));

        writer.batch.observe_commit();
        assert!(writer.batch.committed.load(Ordering::Acquire));
        drop(writer);
        assert!(weak.upgrade().is_none());
        assert_eq!(SLOT.available_permits(), 1);
    }

    #[test]
    fn failed_writer_without_observation_keeps_rollback_mode() {
        static SLOT: Semaphore = Semaphore::const_new(1);
        let waiting = empty_owner(&SLOT);
        let writer = waiting.clone();
        drop(writer);
        assert!(!waiting.batch.committed.load(Ordering::Acquire));
        assert!(CommitOwner::finish(waiting));
        assert_eq!(SLOT.available_permits(), 1);
    }

    #[test]
    fn early_finalizer_cannot_take_a_running_writers_batch() {
        static SLOT: Semaphore = Semaphore::const_new(1);
        let waiting = empty_owner(&SLOT);
        let writer = waiting.clone();
        assert!(!CommitOwner::finish(waiting));
        assert_eq!(SLOT.available_permits(), 0);
        writer.batch.observe_commit();
        assert!(writer.batch.committed.load(Ordering::Acquire));
        drop(writer);
        assert_eq!(SLOT.available_permits(), 1);
    }
}
