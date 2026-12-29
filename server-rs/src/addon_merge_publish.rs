//! Publish one explicit, already authorized local worktree receipt.
//! The HTTP layer must bind both canonical repository paths and the database
//! before entering. No remote, service, process hook or credentials are needed.
use crate::{git, store::*};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    time::{Duration, Instant},
};

#[path = "addon_merge_fs.rs"]
mod disk;
#[path = "addon_record.rs"]
pub(crate) mod record;
#[path = "addon_merge_git.rs"]
mod repo;

const FILE_MAX: usize = 2 * 1024 * 1024;
const TOTAL_MAX: usize = 16 * 1024 * 1024;
const INDEX_MAX: usize = 64 * 1024 * 1024;
static WRITER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

pub struct Edit {
    pub name: String,
    pub old: Option<Vec<u8>>,
    pub incoming: Option<Vec<u8>>,
    pub result: Option<Vec<u8>>,
}
struct Side {
    root: PathBuf,
    branch: String,
    oid: String,
}
struct Job {
    target: Side,
    source: Side,
    edits: Vec<Edit>,
    message: String,
    started: Instant,
    // 仅记录当前工作树时绑定原始状态摘要，不执行合并写文件。
    record: Option<String>,
    witness: std::sync::OnceLock<repo::Witness>,
}
fn changed() -> Fault {
    fail(409, "合并目标、来源、分支或文件状态已变化，请重新预览")
}
fn denied() -> Fault {
    fail(
        403,
        "仅支持已授权的本机普通文本工作树，不接受特殊文件或自定义 Git 操作",
    )
}
fn io(_: std::io::Error) -> Fault {
    fail(409, "工作树或索引不可用，可能正被其他程序占用")
}
fn too_large() -> Fault {
    fail(413, "合并超过本机批次上限，请拆分后重新预览")
}
fn digest(bytes: &[u8]) -> String {
    use ring::digest::{SHA256, digest as calculate};
    use std::fmt::Write;
    calculate(&SHA256, bytes)
        .as_ref()
        .iter()
        .fold(String::with_capacity(64), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
}
fn nonce() -> Result<String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut b = [0; 16];
    SystemRandom::new().fill(&mut b).map_err(|_| changed())?;
    Ok(digest(&b)[..32].to_owned())
}
fn regular_text(bytes: &[u8]) -> Result<&str> {
    if bytes.len() > FILE_MAX {
        return Err(too_large());
    }
    if bytes.contains(&0) {
        return Err(denied());
    }
    std::str::from_utf8(bytes).map_err(|_| denied())
}
fn valid_component(s: &str) -> bool {
    if s.is_empty()
        || s.ends_with([' ', '.'])
        || s.len() > 240
        || s.chars()
            .any(|c| c.is_control() || r#"\:*?"<>|"#.contains(c))
    {
        return false;
    }
    let low = s.to_ascii_lowercase();
    let stem = low.split('.').next().unwrap_or("").trim_end();
    !matches!(
        low.as_str(),
        ".git" | ".chatcoder" | ".gitattributes" | ".gitmodules"
    ) && !low.starts_with(".env")
        && !matches!(
            stem,
            "nul" | "con" | "aux" | "prn" | "com0" | "lpt0" | "conin$" | "conout$"
        )
        && !((stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.chars().count() == 4
            && stem.ends_with(|c: char| c.is_ascii_digit() || "¹²³".contains(c)))
}
fn validate(j: &mut Job) -> Result<()> {
    if !cfg!(windows) {
        return Err(denied());
    }
    if j.target.root == j.source.root
        || j.target.branch == j.source.branch
        || j.message.trim().is_empty()
        || j.message.len() > 1024
        || j.message.chars().any(char::is_control)
        || j.edits.is_empty()
    {
        return Err(denied());
    }
    if j.edits.len() > 128 {
        return Err(too_large());
    }
    for s in [&j.target, &j.source] {
        if !s.root.is_absolute()
            || s.root.file_name().is_none()
            || s.root
                .components()
                .any(|p| matches!(p, Component::ParentDir | Component::CurDir))
            || !repo::oid(&s.oid)
            || s.branch.len() > 160
            || s.branch.is_empty()
            || s.branch == "HEAD"
            || s.branch.starts_with('-')
            || s.branch.contains("..")
            || !s
                .branch
                .chars()
                .all(|c| c.is_alphanumeric() || "-_./".contains(c))
            || s.branch.split('/').any(|c| {
                !valid_component(c)
                    || c.starts_with('.')
                    || c.to_ascii_lowercase().ends_with(".lock")
            })
        {
            return Err(denied());
        }
    }
    let mut keys = std::collections::BTreeSet::new();
    let (mut arg_bytes, mut old_total, mut new_total) = (0, 0, 0);
    for edit in &mut j.edits {
        let name = &edit.name;
        if name.len() > 800
            || name.split('/').any(|s| !valid_component(s))
            || !keys.insert(disk::fold(name)?)
            || (j.record.is_none() && edit.result.is_none() != edit.incoming.is_none())
            || (j.record.is_some() && edit.incoming.is_some())
            || (edit.result.is_none() && edit.old.is_none())
        {
            return Err(denied());
        }
        arg_bytes += name.len();
        for bytes in [&edit.old, &edit.incoming].into_iter().flatten() {
            regular_text(bytes)?;
            old_total += bytes.len();
        }
        if let Some(bytes) = &mut edit.result {
            let text = regular_text(bytes)?;
            if text.lines().any(|l| {
                ["<<<<<<<", "|||||||", "=======", ">>>>>>>"]
                    .iter()
                    .any(|m| l.starts_with(m))
            }) {
                return Err(changed());
            }
            if j.record.is_none()
                && edit
                    .old
                    .as_deref()
                    .is_some_and(|v| v.windows(2).any(|s| s == b"\r\n"))
            {
                *bytes = text
                    .replace("\r\n", "\n")
                    .replace('\n', "\r\n")
                    .into_bytes();
            }
            if bytes.len() > FILE_MAX {
                return Err(too_large());
            }
            new_total += bytes.len();
        }
        if arg_bytes > 12000 || old_total > TOTAL_MAX || new_total > TOTAL_MAX {
            return Err(too_large());
        }
    }
    if keys
        .iter()
        .any(|k| k.match_indices('/').any(|(n, _)| keys.contains(&k[..n])))
    {
        return Err(denied());
    }
    Ok(())
}
struct State {
    directory: PathBuf,
    index: PathBuf,
    lock: PathBuf,
    lock_id: disk::Id,
    original: disk::Fingerprint,
    changes: Vec<disk::Change>,
    made: Vec<(PathBuf, disk::Id)>,
    uncertain: bool,
}
impl State {
    fn note(&self, stage: &str, extra: V) -> Result<()> {
        let line = json!({"stage":stage,"metadata":extra}).to_string() + "\n";
        let mut f = OpenOptions::new()
            .append(true)
            .open(self.directory.join("steps.jsonl"))
            .map_err(io)?;
        f.write_all(line.as_bytes()).map_err(io)?;
        f.sync_all().map_err(io)
    }
    fn keep(&self, reason: &str) -> Fault {
        let key = self
            .directory
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("chatcoder-merge");
        let mut fault = fail(
            409,
            format!(
                "{reason}，请先核对工作树 Git 目录 {key}/plan.json、索引和目标分支，勿重复提交"
            ),
        );
        fault.1["merge_state"] = json!(if self.uncertain {
            "commit-uncertain"
        } else {
            "recovery-required"
        });
        fault
    }
    fn finish(&self, why: Fault) -> Fault {
        if self.uncertain {
            return self.keep("提交结果待核对");
        }
        let rolled_back = disk::rollback(self);
        if disk::remove_owned(&self.lock, self.lock_id).is_err() {
            return self.keep("索引锁状态待核对");
        }
        if !rolled_back {
            return self.keep("检测到并发编辑或未完整回退");
        }
        if disk::cleanup(&self.directory).is_err() {
            return self.keep("回退清理未完成");
        }
        why
    }
}
fn begin(j: &Job, private: &Path) -> Result<State> {
    let index = private.join("index");
    let lock = private.join("index.lock");
    let (previous, data) = disk::fingerprint(&index, INDEX_MAX)?;
    let tmp = private.join(format!("chatcoder-merge-{}", nonce()?));
    fs::create_dir(&tmp).map_err(io)?;
    let out = match OpenOptions::new().write(true).create_new(true).open(&lock) {
        Ok(f) => f,
        Err(e) => {
            fs::remove_dir(&tmp).map_err(io)?;
            return Err(io(e));
        }
    };
    let lock_id = disk::identity(&out, false).map_err(|_| {
        fail(
            409,
            format!(
                "无法复核本次 Git 索引锁，请核对恢复目录 {}",
                tmp.file_name()
                    .and_then(|v| v.to_str())
                    .unwrap_or("chatcoder-merge")
            ),
        )
    })?;
    drop(out);
    let state = State {
        directory: tmp,
        index,
        lock,
        lock_id,
        original: previous,
        changes: vec![],
        made: vec![],
        uncertain: false,
    };
    let init = || -> Result<()> {
        let audit: Vec<_> = j
            .edits
            .iter()
            .enumerate()
            .map(|(n, e)| {
                json!({
                    "n":n,"name":e.name,"old":e.old.as_deref().map(digest),
                    "new":e.result.as_deref().map(digest),"source":e.incoming.as_deref().map(digest)
                })
            })
            .collect();
        let plan = json!({"old_head":j.target.oid,"source_head":j.source.oid,"branch":j.target.branch,
            "source":j.source.branch,"index":state.original.hash,"entries":audit});
        disk::write_new(
            &state.directory.join("plan.json"),
            plan.to_string().as_bytes(),
        )?;
        disk::write_new(&state.directory.join("steps.jsonl"), b"")?;
        disk::write_new(&state.directory.join("stage-index"), &data)?;
        state.original.check(&state.index, INDEX_MAX)?;
        Ok(())
    };
    if let Err(e) = init() {
        return Err(state.finish(e));
    }
    Ok(state)
}
fn run(mut j: Job) -> Result {
    validate(&mut j)?;
    let private = repo::verify(&j, &j.target.oid)?;
    let mut state = begin(&j, &private)?;
    let result = repo::publish(&j, &mut state);
    match result {
        Err(f) => Err(state.finish(f)),
        Ok(None) => {
            disk::remove_owned(&state.lock, state.lock_id)?;
            disk::cleanup(&state.directory)?;
            Ok(json!({"ok":true,"committed":false,"written":[]}))
        }
        Ok(Some(names)) => {
            if disk::cleanup(&state.directory).is_err() {
                return Err(state.keep("提交完成但原件清理未完成"));
            }
            Ok(json!({"ok":true,"committed":true,"written":names}))
        }
    }
}
#[allow(clippy::too_many_arguments)]
pub async fn apply(
    root: PathBuf,
    source: PathBuf,
    target_branch: String,
    source_branch: String,
    target_oid: String,
    source_oid: String,
    edits: Vec<Edit>,
    message: String,
) -> Result {
    let permit = WRITER
        .try_acquire()
        .map_err(|_| fail(503, "另一份合并正在提交，请稍后重新预览"))?;
    let job = Job {
        target: Side {
            root,
            branch: target_branch,
            oid: target_oid,
        },
        source: Side {
            root: source,
            branch: source_branch,
            oid: source_oid,
        },
        edits,
        message,
        started: Instant::now(),
        record: None,
        witness: std::sync::OnceLock::new(),
    };
    tokio::task::spawn_blocking(move || {
        let _slot = permit;
        run(job)
    })
    .await
    .map_err(|_| fail(500, "合并内核中断，请先核对 Git 分支及恢复目录"))?
}
