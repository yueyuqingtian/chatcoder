//! Local managed worktrees only. A receipt binds a one-use preview, never grants permission.
#[path = "worktree_commit.rs"]
pub(crate) mod local_commit;
use super::{State, state};
use crate::{
    App,
    addon_merge_publish::{self as publish, Edit},
    files, git,
    input::Input,
    merge_frame::{self as frames, Frames, invalid},
    store::*,
    worktree_guard as guard,
};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

const LIMIT: usize = 128;
const SINGLE: usize = 2 * 1024 * 1024;
const TOTAL: usize = 16 * 1024 * 1024;
const LIFE: Duration = Duration::from_secs(900);
type Hash = [u8; 32];
fn hash(raw: &[u8]) -> Hash {
    ring::digest::digest(&ring::digest::SHA256, raw)
        .as_ref()
        .try_into()
        .expect("SHA256")
}
fn busy() -> Fault {
    fail(409, "合并正在进行，请稍后刷新预览")
}
fn denied() -> Fault {
    fail(403, "仅允许宿主明确授权的本机单仓工作树与数据库")
}
fn expired() -> Fault {
    fail(409, "预览已失效、已使用或工作树已变更，请重新预览")
}
fn malformed() -> Fault {
    fail(409, "请完整解决预览内的所有文本，删除和清空文件须单独确认")
}
fn unsupported() -> Fault {
    fail(
        409,
        "仅支持普通文本，二进制、复制、重命名、未解决的手工操作请在本地处理",
    )
}

#[derive(PartialEq, Eq, Clone)]
struct Scope {
    id: i64,
    parent: i64,
    name: String,
    repo: String,
    to_main: bool,
    main: PathBuf,
    linked: PathBuf,
    branch: String,
}
impl Scope {
    fn pair(&self) -> (&Path, &Path) {
        if self.to_main {
            (&self.main, &self.linked)
        } else {
            (&self.linked, &self.main)
        }
    }
    async fn load(db: &Db, i: &Input) -> Result<Self> {
        if !enabled(db) {
            return Err(denied());
        }
        Self::matching(db, i).await
    }
    async fn matching(db: &Db, i: &Input) -> Result<Self> {
        let id = i.id("worktree_project_id")?;
        let repo = i.text("repo")?.unwrap_or("");
        if !matches!(repo, "" | ".") {
            return Err(denied());
        }
        let to_main = match i.text("direction")?.unwrap_or("to_main") {
            "to_main" => true,
            "from_main" => false,
            _ => return Err(invalid()),
        };
        let repo = repo.to_owned();
        let value=db.run(false,move|c|{
            c.query_row(r#"SELECT m.id,w.name,m.path,w.path,w.worktree_branch
            FROM projects w JOIN projects m ON m.id=w.parent_project_id
            WHERE w.id=?1 AND w.is_worktree=1 AND m.is_worktree=0 AND w.archived=0 AND m.archived=0
            AND EXISTS(SELECT 1 FROM audit_logs a WHERE a.session_id IS NULL AND a.turn_id IS NULL
            AND a.action='worktree.created' AND json_extract(a.detail,'$.project_id')=m.id
            AND json_extract(a.detail,'$.name')=w.name AND json_extract(a.detail,'$.branch')=w.worktree_branch)
            AND NOT EXISTS(SELECT 1 FROM turns t JOIN sessions s ON s.id=t.session_id
            WHERE s.project_id IN (m.id,w.id) AND t.status IN ('pending','running','awaiting_confirmation'))"#,
            [id],|r|Ok(Self{id,parent:r.get(0)?,name:r.get(1)?,repo,to_main,main:PathBuf::from(r.get::<_,String>(2)?),
              linked:PathBuf::from(r.get::<_,String>(3)?),branch:r.get(4)?})).optional()?.ok_or_else(denied)
        }).await?;
        let database = db.path.clone();
        tokio::task::spawn_blocking(move || {
            guard::authorized(&value.main, &database)?;
            let expected = guard::parents(&value.main, &value.name, &value.branch, false)?;
            if value.linked != expected {
                return Err(denied());
            }
            guard::linked(&value.main, &value.linked)?;
            Ok(value)
        })
        .await
        .map_err(|_| busy())?
    }
}
// plan-20261216-86：建议权与提交权分离；本人会话仅接收所属工程的进度。
pub(super) async fn suggest_scope(
    db: &Db,
    i: &Input,
    session: Option<i64>,
) -> Result<(PathBuf, PathBuf)> {
    if !cfg!(windows) || std::env::var("CHATCODER_WORKTREE_SUGGEST").as_deref() != Ok("1") {
        return Err(denied());
    }
    let owner = Scope::matching(db, i).await?;
    if let Some(sid) = session {
        let (main, work) = (owner.parent, owner.id);
        let owned=db.run(false,move|c|{
            Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=? AND project_id IN (?,?) AND status!='archived')",
                params![sid,main,work],|r|r.get::<_,bool>(0))?)
        }).await?;
        if !owned {
            return Err(denied());
        }
    }
    Ok((owner.main, owner.linked))
}
pub(super) fn enabled(db: &Db) -> bool {
    cfg!(windows)
        && db.writable()
        && std::env::var("CHATCODER_WORKTREE_MERGE").as_deref() == Ok("1")
}
struct Required {
    old: Option<Hash>,
    source: Option<Hash>,
    empty: bool,
    deletion: bool,
}
struct Receipt {
    token: String,
    start: Instant,
    owner: Scope,
    target: State,
    source: State,
    base: String,
    items: BTreeMap<String, Required>,
}
static RECEIPTS: Mutex<VecDeque<Receipt>> = Mutex::new(VecDeque::new());

pub(super) struct Candidate {
    owner: Scope,
    target: State,
    source: State,
    base: String,
}
pub(super) async fn begin(
    db: &Db,
    i: &Input,
    pair: (&Path, &Path),
    sides: (&State, &State),
    base: &str,
) -> Result<Candidate> {
    let owner = Scope::load(db, i).await?;
    let main = PathBuf::from(files::plain(pair.0));
    let linked = PathBuf::from(files::plain(pair.1));
    let (common, work) = sides;
    if (main, linked) != (owner.main.clone(), owner.linked.clone())
        || work.branch != owner.branch
        || !guard::valid_branch(&common.branch)
        || common.branch == work.branch
    {
        return Err(denied());
    }
    let (target, source) = if owner.to_main {
        (common, work)
    } else {
        (work, common)
    };
    Ok(Candidate {
        owner,
        target: target.clone(),
        source: source.clone(),
        base: base.into(),
    })
}

fn bytes(root: &Path, name: &str) -> Result<Option<Vec<u8>>> {
    frames::path_ok(name)?;
    let mut path = root.to_owned();
    for part in name.split('/') {
        if part.eq_ignore_ascii_case(".gitattributes") || part.eq_ignore_ascii_case(".gitmodules") {
            return Err(unsupported());
        }
        path.push(part);
        match path.symlink_metadata() {
            Ok(meta) => {
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    if meta.file_attributes() & 0x400 != 0 {
                        return Err(denied());
                    }
                }
                if meta.is_symlink()
                    || !path
                        .canonicalize()
                        .is_ok_and(|p| Path::new(&files::plain(&p)) == path)
                {
                    return Err(denied());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            _ => return Err(invalid()),
        }
    }
    let reader = std::fs::File::open(&path).map_err(|_| invalid())?;
    let info = reader.metadata().map_err(|_| invalid())?;
    if !info.is_file() || info.len() > SINGLE as u64 {
        return Err(unsupported());
    }
    let mut out = Vec::new();
    reader
        .take(SINGLE as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|_| invalid())?;
    if out.len() as u64 != info.len() || out.contains(&0) || std::str::from_utf8(&out).is_err() {
        return Err(unsupported());
    }
    Ok(Some(out))
}
fn exact(root: &Path, name: &str, shown: Option<&[u8]>) -> Result<Option<Hash>> {
    let current = bytes(root, name)?;
    if current.as_deref() != shown {
        let left = std::str::from_utf8(current.as_deref().ok_or_else(invalid)?)
            .map_err(|_| unsupported())?;
        let right = std::str::from_utf8(shown.ok_or_else(invalid)?).map_err(|_| unsupported())?;
        if left.replace("\r\n", "\n") != right.replace("\r\n", "\n") {
            return Err(invalid());
        }
    }
    Ok(current.as_deref().map(hash))
}
async fn current(target: &Path, source: &Path, base: &str, paths: &[String]) -> Result<()> {
    let mut status = vec![
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--",
    ];
    status.extend(paths.iter().map(String::as_str));
    let diff = [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
        "--find-copies",
        "--name-status",
        "-z",
        base,
        "--",
    ];
    let (a, b) = tokio::try_join!(
        git::worktree_local(target, &status),
        git::worktree_local(source, &diff)
    )?;
    if a.0 != 0 || b.0 != 0 || !a.1.is_empty() {
        return Err(fail(409, "目标文件已有未提交的更改，请先处理"));
    }
    let mut rows = b.1.split_terminator('\0');
    while let Some(code) = rows.next() {
        if !matches!(code, "A" | "M" | "D") || rows.next().is_none() {
            return Err(unsupported());
        }
    }
    Ok(())
}
pub(super) async fn issue(candidate: Candidate, frames: Frames, rows: &[V]) -> Result<String> {
    if frames.is_empty() || frames.len() > LIMIT || frames.len() != rows.len() {
        return Err(unsupported());
    }
    let mut seen = BTreeSet::new();
    let mut names = Vec::new();
    let mut entries = Vec::new();
    for row in rows {
        let name = row["path"].as_str().ok_or_else(invalid)?;
        if name.len() > 800
            || !seen.insert(name.to_lowercase())
            || row["needs_manual"] != false
            || row["binary"] != false
            || (row["conflict"] == true && row["status"] == "deleted")
        {
            return Err(unsupported());
        }
        let status = row["status"].as_str().ok_or_else(invalid)?;
        let [_, incoming, old] = frames.get(name).ok_or_else(invalid)?;
        if !matches!(status, "added" | "modified" | "deleted")
            || (status == "added") != old.is_none()
            || (status == "deleted") != incoming.is_none()
        {
            return Err(unsupported());
        }
        names.push(name.to_owned());
        entries.push((
            name.to_owned(),
            status == "deleted",
            row["merged"] == "" && incoming.as_ref().is_some_and(Vec::is_empty),
        ));
    }
    if names.iter().map(String::len).sum::<usize>() > 12_000 {
        return Err(unsupported());
    }
    let (a, b) = candidate.owner.pair();
    current(a, b, &candidate.base, &names).await?;
    let scope = candidate.owner.clone();
    let items = tokio::task::spawn_blocking(move || {
        let (target, source) = scope.pair();
        let mut items = BTreeMap::new();
        for (name, deletion, empty) in entries {
            let [_, incoming, old] = frames.get(&name).ok_or_else(invalid)?;
            let old = exact(target, &name, old.as_deref())?;
            let source = exact(source, &name, incoming.as_deref())?;
            items.insert(
                name,
                Required {
                    old,
                    source,
                    empty,
                    deletion,
                },
            );
        }
        Ok::<_, Fault>(items)
    })
    .await
    .map_err(|_| busy())??;
    let mut bytes = [0; 32];
    SystemRandom::new().fill(&mut bytes).map_err(|_| busy())?;
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let token = URL_SAFE_NO_PAD.encode(bytes);
    let mut q = RECEIPTS.lock().map_err(|_| busy())?;
    while q.len() >= 32 {
        q.pop_front();
    }
    q.push_back(Receipt {
        token: token.clone(),
        start: Instant::now(),
        owner: candidate.owner,
        target: candidate.target,
        source: candidate.source,
        base: candidate.base,
        items,
    });
    Ok(token)
}

fn take(key: &str, owner: &Scope) -> Result<Receipt> {
    let mut q = RECEIPTS.lock().map_err(|_| busy())?;
    q.retain(|record| record.start.elapsed() < LIFE);
    let at = q
        .iter()
        .position(|r| r.token == key && &r.owner == owner)
        .ok_or_else(expired)?;
    q.remove(at).ok_or_else(expired)
}
fn marker(text: &str) -> bool {
    text.split(['\n', '\r']).any(|line| {
        ["<<<<<<<", "|||||||", "=======", ">>>>>>>"]
            .iter()
            .any(|p| line.trim_start_matches('\u{feff}').starts_with(p))
    })
}
fn result(row: &V, want: &Required, old: Option<&[u8]>) -> Result<Option<Vec<u8>>> {
    let obj = row.as_object().ok_or_else(malformed)?;
    let flag = |key: &str| match obj.get(key) {
        None => Ok(false),
        Some(v) => v.as_bool().ok_or_else(malformed),
    };
    if obj
        .keys()
        .any(|k| !matches!(k.as_str(), "path" | "deleted" | "content" | "allow_empty"))
        || flag("deleted")? != want.deletion
    {
        return Err(malformed());
    }
    if want.deletion {
        return if obj.contains_key("content") || obj.contains_key("allow_empty") {
            Err(malformed())
        } else {
            Ok(None)
        };
    }
    let explicit = flag("allow_empty")?;
    let text = row["content"].as_str().ok_or_else(malformed)?;
    if text.len() > SINGLE
        || text.contains('\0')
        || marker(text)
        || (text.is_empty() && !want.empty && !explicit)
    {
        return Err(malformed());
    }
    let out = if old.is_some_and(|b| b.windows(2).any(|w| w == b"\r\n")) {
        text.replace("\r\n", "\n")
            .replace('\n', "\r\n")
            .into_bytes()
    } else {
        text.as_bytes().to_vec()
    };
    if out.len() > SINGLE {
        return Err(unsupported());
    }
    Ok(Some(out))
}
fn edits(batch: &Receipt, payload: &V) -> Result<Vec<Edit>> {
    let (target, source) = batch.owner.pair();
    let rows = payload["files"].as_array().ok_or_else(malformed)?;
    if batch.items.len() != rows.len() {
        return Err(malformed());
    }
    let mut seen = BTreeSet::new();
    let mut changes = Vec::new();
    let mut total = 0;
    for row in rows {
        let name = row["path"].as_str().ok_or_else(malformed)?;
        let item = batch.items.get(name).ok_or_else(malformed)?;
        if !seen.insert(name) {
            return Err(malformed());
        }
        let old = bytes(target, name)?;
        let incoming = bytes(source, name)?;
        if old.as_deref().map(hash) != item.old || incoming.as_deref().map(hash) != item.source {
            return Err(expired());
        }
        let result = result(row, item, old.as_deref())?;
        total += result.as_ref().map_or(0, Vec::len);
        if total > TOTAL {
            return Err(unsupported());
        }
        changes.push(Edit {
            name: name.to_owned(),
            old,
            incoming,
            result,
        });
    }
    Ok(changes)
}

async fn submit(db: &Db, i: Input) -> Result {
    if !enabled(db) {
        return Err(denied());
    }
    let token = i.body["preview_id"]
        .as_str()
        .filter(|s| s.len() == 43)
        .ok_or_else(expired)?;
    let owner = Scope::load(db, &i).await?;
    let batch = take(token, &owner)?;
    let (batch, i, changes) = tokio::task::spawn_blocking(move || {
        let changes = edits(&batch, &i.body)?;
        Ok::<_, Fault>((batch, i, changes))
    })
    .await
    .map_err(|_| busy())??;
    let (a, b) = owner.pair();
    let (left, right) = tokio::try_join!(state(a), state(b))?;
    if batch.target != left || batch.source != right {
        return Err(expired());
    }
    let paths = batch.items.keys().cloned().collect::<Vec<_>>();
    current(a, b, &batch.base, &paths).await?;
    let fresh = Scope::load(db, &i).await?;
    if fresh != owner {
        return Err(expired());
    }
    drop(i);
    let name = format!("工作树 {}", owner.name);
    let (src, dst) = if owner.to_main {
        (name.as_str(), "主工作区")
    } else {
        ("主工作区", name.as_str())
    };
    let message = format!("merge(worktree): {src} → {dst}（{} 个文件）", changes.len());
    publish::apply(
        a.to_owned(),
        b.to_owned(),
        left.branch,
        right.branch,
        left.head,
        right.head,
        changes,
        message,
    )
    .await
}
pub(crate) const BODY_LIMIT: usize = TOTAL + 1024 * 1024;

// A text payload can be large. Cap JSON structure independently so that the
// transport allowance cannot become millions of individual serde allocations.
fn body(raw: &[u8]) -> Result<V> {
    let (mut string, mut escaped, mut delimiters) = (false, false, 0usize);
    for ch in raw {
        if escaped {
            escaped = false;
            continue;
        }
        if string && *ch == b'\\' {
            escaped = true;
            continue;
        }
        if *ch == b'"' {
            string = !string;
            continue;
        }
        if !string && matches!(*ch, b',' | b'[' | b'{' | b':') {
            delimiters += 1;
            if delimiters > 2048 {
                return Err(malformed());
            }
        }
    }
    let data: V = serde_json::from_slice(raw).map_err(|_| fail(422, "无法解析请求体"))?;
    if !data.as_object().is_some_and(|map| {
        map.keys()
            .all(|key| matches!(key.as_str(), "files" | "repo" | "direction" | "preview_id"))
    }) {
        return Err(malformed());
    }
    Ok(data)
}
pub(crate) async fn receive(
    app: &App,
    mut i: Input,
    req: axum::extract::Request,
) -> Result<axum::response::Response> {
    use axum::{http::HeaderValue, response::IntoResponse};
    if !enabled(&app.db) {
        return Err(denied());
    }
    let admission = guard::MUTATION.try_acquire().map_err(|_| busy())?;
    let bytes = tokio::time::timeout(
        Duration::from_secs(10),
        axum::body::to_bytes(req.into_body(), BODY_LIMIT),
    )
    .await
    .map_err(|_| fail(408, "接收合并请求超时"))?
    .map_err(|_| fail(413, "合并请求过大或传输不完整"))?;
    let db = app.db.clone();
    let disk = app.disk.clone();
    let outcome = tokio::spawn(async move {
        let _permit = admission;
        i.body = tokio::task::spawn_blocking(move || body(&bytes))
            .await
            .map_err(|_| busy())??;
        let result = submit(&db, i).await;
        disk.clear();
        result
    })
    .await
    .map_err(|_| fail(500, "合并服务中断，请核对工作树后再操作"))?;
    match outcome {
        Ok(value) => Ok(axum::Json(value).into_response()),
        Err(error) => {
            let flag = match error.1["merge_state"].as_str() {
                Some("commit-uncertain") => "commit-uncertain",
                Some("recovery-required") => "recovery-required",
                _ => return Err(error),
            };
            let mut response = error.into_response();
            response
                .headers_mut()
                .insert("x-chatcoder-merge-state", HeaderValue::from_static(flag));
            Ok(response)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn want(deletion: bool) -> Required {
        Required {
            old: None,
            source: None,
            empty: false,
            deletion,
        }
    }
    #[test]
    fn structural_budget_is_independent_from_text() {
        let data = json!({"files":[{"content":"{}[]:,\\\"".repeat(4096)}]});
        assert_eq!(body(&serde_json::to_vec(&data).unwrap()).unwrap(), data);
        assert!(body(&serde_json::to_vec(&json!({"files":vec![0;4096]})).unwrap()).is_err());
        assert!(body(br#"{"files":[],"other":null}"#).is_err());
    }
    #[test]
    fn require_explicit_intent() {
        for bad in [
            json!({}),
            json!({"content":""}),
            json!({"content":null}),
            json!({"content":"x","deleted":1}),
            json!({"content":"x","allow_empty":"yes"}),
            json!({"content":"a\r<<<<<<< unfinished"}),
            json!({"content":"\u{feff}=======\n"}),
            json!({"content":"x","unknown":true}),
        ] {
            assert!(result(&bad, &want(false), None).is_err());
        }
        assert_eq!(
            result(
                &json!({"content":"","allow_empty":true}),
                &want(false),
                None
            )
            .unwrap(),
            Some(vec![])
        );
        assert!(result(&json!({"deleted":true,"content":null}), &want(true), None).is_err());
        assert!(
            result(&json!({"deleted":true}), &want(true), None)
                .unwrap()
                .is_none()
        );
        assert_eq!(
            result(&json!({"content":"a\nb\r\n"}), &want(false), Some(b"c\r\n")).unwrap(),
            Some(b"a\r\nb\r\n".to_vec())
        );
    }
}
