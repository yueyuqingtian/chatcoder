//! Local checkpoint inventory and explicit, scoped garbage collection.
//! Keep original files in place until reference edits commit. Recheck before each bounded finalization.
use super::{disk, local, root};
use crate::{input::Input, microapps::blocked, store::*};
use std::{
    collections::HashSet,
    env, fs,
    path::{Component, Path, PathBuf},
    time::SystemTime,
};
use tokio::sync::Semaphore;
static CLEAN: Semaphore = Semaphore::const_new(1);
const MB: u64 = 1024 * 1024;
const REF_ERROR: &str = "读取回滚备份引用失败，未执行清理，请稍后重试";
fn invalid() -> Fault {
    fail(503, REF_ERROR)
}
fn unsafe_path() -> Fault {
    fail(403, "仅可清理宿主明确授权并登记的本机工作区")
}
fn changed() -> Fault {
    fail(409, "回滚备份已变化，本次未执行清理")
}
fn too_many() -> Fault {
    fail(413, "回滚备份超出单次安全处理上限")
}
fn io_error(_: std::io::Error) -> Fault {
    fail(503, "回滚备份目录不可用")
}
fn key(path: &Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    return text
        .trim_start_matches(r"\\?\")
        .replace('/', "\\")
        .to_lowercase();
    #[cfg(not(windows))]
    text.into_owned()
}
fn item_key(v: &V) -> Result<Option<String>> {
    let p = if v.is_string() { v } else { &v["ckpt"] };
    if p.is_null() || p == "" {
        return Ok(None);
    }
    let raw = p.as_str().ok_or_else(invalid)?;
    let path = Path::new(raw);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(invalid());
    }
    // plan-ui9fix23：agent_tools::record_snapshot_change 写入的是工作区相对文件路径（字符串），
    // 它并非 .chatcoder/checkpoints 备份绝对路径；仅对 ckpt 对象或绝对路径做备份引用校验，
    // 避免诊断页误报 503「快照未核对」。
    if !path.is_absolute() {
        if v.is_string() && !raw.contains('\0') {
            return Ok(None);
        }
        return Err(invalid());
    }
    if path.components().any(|c| matches!(c, Component::CurDir)) {
        return Err(invalid());
    }
    Ok(Some(key(path)))
}
struct References {
    keys: HashSet<String>,
    legacy: HashSet<String>,
    rows: Vec<(i64, Vec<V>)>,
}
type Raw = Vec<(i64, String)>;
const SQL: &str =
    "SELECT id, file_list FROM turn_snapshots WHERE file_list IS NOT NULL ORDER BY id";
fn snapshot(c: &Connection) -> Result<Raw> {
    let mut q = c.prepare_cached(SQL)?;
    let mut rows = q.query([])?;
    let mut raw = vec![];
    let mut budget = 32 * MB;
    while let Some(row) = rows.next()? {
        let s = row.get_ref(1)?.as_str().map_err(|_| invalid())?;
        budget = budget.checked_sub(s.len() as u64).ok_or_else(too_many)?;
        if raw.len() >= 100000 {
            return Err(too_many());
        }
        raw.push((row.get(0)?, s.to_owned()))
    }
    Ok(raw)
}
fn unchanged(c: &Connection, prior: &Raw) -> Result<()> {
    let mut q = c.prepare_cached(SQL)?;
    let mut rows = q.query([])?;
    for (id, s) in prior {
        let row = rows.next()?.ok_or_else(changed)?;
        if row.get::<_, i64>(0)? != *id || row.get_ref(1)?.as_str().map_err(|_| changed())? != s {
            return Err(changed());
        }
    }
    if rows.next()?.is_some() {
        return Err(changed());
    }
    Ok(())
}

fn references(data: &Raw, update: bool) -> Result<References> {
    let mut result = References {
        keys: HashSet::new(),
        legacy: HashSet::new(),
        rows: vec![],
    };
    for (id, raw) in data {
        if raw == "null" {
            continue;
        }
        let entries = serde_json::from_str::<Vec<V>>(raw).map_err(|_| invalid())?;
        let mut has_paths = false;
        for v in &entries {
            if let Some(path) = item_key(v)? {
                if v.is_string() {
                    result.legacy.insert(path.clone());
                }
                result.keys.insert(path);
                has_paths = true;
            }
        }
        if update && has_paths {
            result.rows.push((*id, entries))
        }
    }
    Ok(result)
}

fn active(c: &Connection) -> Result<HashSet<String>> {
    let mut q=c.prepare_cached("SELECT DISTINCT p.path FROM sessions s JOIN projects p ON p.id=s.project_id
        WHERE p.archived=0 AND (s.status='running' OR s.id IN (
            SELECT session_id FROM turns WHERE status IN ('running','pending','queued','awaiting_confirmation')
            UNION SELECT session_id FROM agents WHERE status='running'
            UNION SELECT session_id FROM workflow_runs WHERE status='running'
            UNION SELECT session_id FROM tasks WHERE status='running'))")?;
    Ok(q.query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?)
}

struct Limits {
    days: u64,
    count: usize,
    bytes: u64,
}
fn limits() -> Result<Limits> {
    fn value(k: &str, default: u64) -> Result<u64> {
        match env::var(k) {
            Ok(s) => s
                .parse::<u64>()
                .map_err(|_| fail(400, "回滚备份保留配置无效")),
            Err(_) => Ok(default),
        }
    }
    Ok(Limits {
        days: value("CHECKPOINT_RETENTION_DAYS", 14)?,
        count: value("CHECKPOINT_MAX_FILES", 2000)? as usize,
        bytes: value("CHECKPOINT_MAX_MB", 200)?.saturating_mul(MB),
    })
}
#[derive(Clone)]
struct FileInfo {
    path: PathBuf,
    key: String,
    size: u64,
    modified: SystemTime,
}
struct Inventory {
    dir: PathBuf,
    workspace: String,
    files: Vec<FileInfo>,
}

fn projects(c: &Connection) -> Result<Vec<String>> {
    let mut query = c.prepare(
        "SELECT path FROM projects WHERE archived=0 ORDER BY pinned DESC,updated_at DESC",
    )?;
    let all = query
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(all)
}

fn collect(all: Vec<String>, requested: Option<String>) -> Result<Vec<Inventory>> {
    // plan-fix21-1 桌面端仅清点当前库中已登记的非归档项目，删除仍需单独授权。
    let base = if env::var_os("CHATCODER_CHECKPOINT_ROOT").is_none()
        && env::var("CHATCODER_CHECKPOINT_INVENTORY").as_deref()==Ok("projects") { None }
        else { Some(root("CHATCODER_CHECKPOINT_ROOT")?) };
    let names = if let Some(s) = requested.as_ref() {
        if !all.iter().any(|p| Path::new(p) == Path::new(s)) {
            return Err(unsafe_path());
        }
        vec![s.clone()]
    } else {
        all
    };
    let mut result = vec![];
    let mut visited = HashSet::new();
    let mut cap = 100000usize;
    for workspace in names {
        let p = Path::new(&workspace);
        if base.as_ref().is_some_and(|root| !p.starts_with(root)) {
            if requested.is_some() {
                return Err(unsafe_path());
            }
            continue;
        }
        let dir = p.join(".chatcoder/checkpoints");
        if base.is_none() && (!dir.is_dir() || local(&dir).is_err()) {continue;}
        local(&dir)?;
        if !visited.insert(key(&dir)) {
            continue;
        }
        if !dir.try_exists().map_err(io_error)? {
            if requested.is_some() {
                result.push(Inventory {
                    dir,
                    workspace,
                    files: vec![],
                })
            }
            continue;
        }
        let mut files = vec![];
        let mut pending = vec![dir.clone()];
        while let Some(folder) = pending.pop() {
            for e in fs::read_dir(&folder).map_err(io_error)? {
                cap = cap.checked_sub(1).ok_or_else(too_many)?;
                let entry = e.map_err(io_error)?;
                let path = entry.path();
                if blocked(&path) {
                    return Err(unsafe_path());
                }
                let m = entry.metadata().map_err(io_error)?;
                if m.is_dir() {
                    pending.push(path)
                } else if m.is_file() {
                    files.push(FileInfo {
                        key: key(&path),
                        path,
                        size: m.len(),
                        modified: m.modified().map_err(io_error)?,
                    })
                }
            }
        }
        files.sort_by(|a, b| a.modified.cmp(&b.modified).then(a.path.cmp(&b.path)));
        result.push(Inventory {
            dir,
            workspace,
            files,
        })
    }
    Ok(result)
}

pub(super) async fn stats(db: &Db) -> Result {
    if env::var_os("CHATCODER_CHECKPOINT_ROOT").is_none() && env::var("CHATCODER_CHECKPOINT_INVENTORY").as_deref()!=Ok("projects") {
        return Ok(json!([]));
    }
    let (all, raw) = db
        .run(false, |c| {
            Ok((projects(c)?, snapshot(c).map_err(|_| invalid())?))
        })
        .await?;
    disk(move || {
        let refs = references(&raw, false)?.keys;
        let limits = limits()?;
        let mut stats = vec![];
        for inv in collect(all, None)? {
            let bytes = inv.files.iter().fold(0u64, |n, f| n.saturating_add(f.size));
            let count = if refs.is_empty() {
                0
            } else {
                inv.files.iter().filter(|f| !refs.contains(&f.key)).count()
            };
            stats.push(
                json!({"workspace":inv.workspace,"file_count":inv.files.len(),
                "size_mb":(bytes as f64/MB as f64*100.).round_ties_even()/100.,
                "orphan_count":count,"retention_days":limits.days}),
            );
        }
        Ok(V::Array(stats))
    })
    .await
}

#[path = "addon_retire.rs"]
mod retire;
#[cfg(test)]
#[path = "addon_checkpoint_tests.rs"]
mod tests;

// copy2 preserves source mtime: also check the allocation timestamp in the
// checkpoint name. Unknown orphan files and temporary artifacts are never GC'd.
fn protected(file: &FileInfo, base: &Path, refs: &References, now: SystemTime) -> bool {
    if refs.legacy.contains(&file.key)
        || now
            .duration_since(file.modified)
            .unwrap_or_default()
            .as_secs()
            < 90
    {
        return true;
    }
    let Ok(rel) = file.path.strip_prefix(base) else {
        return true;
    };
    if rel
        .components()
        .any(|v| v.as_os_str().to_string_lossy().starts_with('.'))
    {
        return true;
    }
    let Some(name) = rel.file_name().and_then(|s| s.to_str()) else {
        return true;
    };
    if [".part", ".tmp", ".pending", ".lock"]
        .iter()
        .any(|e| name.ends_with(e))
    {
        return true;
    }
    let stamp = name
        .get(..15)
        .filter(|_| name.as_bytes().get(15) == Some(&b'_'))
        .and_then(|s| chrono::NaiveDateTime::parse_from_str(s, "%Y%m%d_%H%M%S").ok());
    match stamp {
        Some(ts) => {
            chrono::Local::now()
                .naive_local()
                .signed_duration_since(ts)
                .num_seconds()
                < 90
        }
        None => !refs.keys.contains(&file.key),
    }
}
struct Plan {
    files: Vec<FileInfo>,
    report: V,
    patches: Vec<(i64, String)>,
    workspaces: HashSet<String>,
    raw: Raw,
}
fn process(raw: Raw, active: HashSet<String>, inventories: Vec<Inventory>) -> Result<Plan> {
    let limits = limits()?;
    let refs = references(&raw, true).map_err(|_| invalid())?;
    let workspaces = inventories
        .iter()
        .map(|inv| inv.workspace.clone())
        .collect::<HashSet<_>>();
    if !workspaces.is_disjoint(&active) {
        return Err(fail(409, "工作区有任务正在运行，请在任务结束后清理"));
    }
    let now = SystemTime::now();
    let mut deleted = HashSet::new();
    let mut files = vec![];
    let mut results = vec![];
    for inv in inventories {
        let mut trash = vec![];
        let mut keep = vec![];
        let mut bytes = 0u64;
        let (mut orphans, mut expired) = (0, 0);
        for file in &inv.files {
            if protected(file, &inv.dir, &refs, now) {
                continue;
            }
            if !refs.keys.contains(&file.key) {
                orphans += 1;
                trash.push(file)
            } else if now
                .duration_since(file.modified)
                .unwrap_or_default()
                .as_secs_f64()
                > limits.days as f64 * 86400.
            {
                expired += 1;
                trash.push(file)
            } else {
                bytes = bytes.checked_add(file.size).ok_or_else(too_many)?;
                keep.push(file)
            }
        }
        let mut overflow = 0;
        while keep.len() - overflow > limits.count || bytes > limits.bytes {
            let file = keep[overflow];
            bytes -= file.size;
            overflow += 1;
            trash.push(file);
        }
        if trash.len() + files.len() > 4096 {
            return Err(too_many());
        }
        for file in &trash {
            if !file.path.starts_with(&inv.dir) {
                return Err(unsafe_path());
            }
            // Probe one at a time, with the original name and file fully intact.
            // A busy handle anywhere aborts the plan before any database change.
            drop(retire::open(file)?);
            deleted.insert(file.key.clone());
            files.push((*file).clone());
        }
        results.push(
            json!({"workspace":inv.workspace,"deleted":trash.len(),"orphans":orphans,
            "expired":expired,"overflow":overflow,"kept":inv.files.len()-trash.len()}),
        );
    }
    let mut patches = vec![];
    if !deleted.is_empty() {
        for (id, mut items) in refs.rows {
            let old = items.len();
            items.retain(|v| {
                !item_key(v)
                    .ok()
                    .flatten()
                    .is_some_and(|path| deleted.contains(&path))
            });
            if old != items.len() {
                patches.push((id, V::Array(items).to_string()));
            }
        }
    }
    Ok(Plan {
        files,
        report: json!({"ok":true,"results":results,"retention_days":limits.days}),
        patches,
        workspaces,
        raw,
    })
}

struct Proof {
    workspaces: HashSet<String>,
    raw: Raw,
}
impl Proof {
    fn recheck(&self, c: &Connection) -> Result<()> {
        if !self
            .workspaces
            .is_subset(&projects(c)?.into_iter().collect())
            || !self.workspaces.is_disjoint(&active(c)?)
        {
            return Err(changed());
        }
        unchanged(c, &self.raw)
    }
    fn update(mut self, c: &Connection, patches: Vec<(i64, String)>) -> Result<Self> {
        self.recheck(c)?;
        let mut update = c.prepare_cached("UPDATE turn_snapshots SET file_list=?1 WHERE id=?2")?;
        for (id, items) in patches {
            let idx = self
                .raw
                .binary_search_by_key(&id, |row| row.0)
                .map_err(|_| changed())?;
            if update.execute(params![items, id])? != 1 {
                return Err(changed());
            }
            self.raw[idx].1 = items;
        }
        Ok(self)
    }
}

pub(super) async fn cleanup(db: Db, i: Input) -> Result {
    // Grant is a host-supplied exact (database, workspace root) pair, never HTTP-supplied.
    if env::var_os("CHATCODER_CHECKPOINT_GC_DATABASE")
        .map(PathBuf::from)
        .as_ref()
        != Some(&db.path)
    {
        return Err(unsafe_path());
    }
    let requested = i.query.get("workspace").filter(|s| !s.is_empty()).cloned();
    tokio::spawn(async move {
        let _permit = CLEAN
            .try_acquire()
            .map_err(|_| fail(503, "回滚备份清理繁忙"))?;
        let (all, raw, busy) = db
            .run(false, |c| {
                Ok((
                    projects(c)?,
                    snapshot(c).map_err(|_| invalid())?,
                    active(c)?,
                ))
            })
            .await?;
        let Plan {
            files,
            report,
            patches,
            workspaces,
            raw,
        } = disk(move || {
            let files = collect(all, requested)?;
            process(raw, busy, files)
        })
        .await?;
        if files.is_empty() {
            return Ok(report);
        }
        // Only SQL and byte comparison while applying reference changes. If the
        // process dies before commit, old references still point at the originals.
        let proof = Proof { workspaces, raw };
        let proof = db.run(true, move |c| proof.update(c, patches)).await?;
        // Interruptions now leave unreferenced originals for a later cleanup.
        retire::finish(&db, proof, files).await?;
        Ok(report)
    })
    .await
    .map_err(|_| fail(503, "回滚备份清理中断"))?
}
