//! 93：只把宿主已确认来源的普通分支快进写到 origin 的同名远端跟踪引用。
//! 网络阶段只使用新建的裸仓，工作区的配置、索引、远端和本地分支均不参与传输。
use super::Ticket;
use crate::{
    git,
    git_staging::{self, Scratch},
    store::*,
    worktree_guard as guard,
};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::io::{AsyncRead, AsyncReadExt};
const PACK: u64 = 16 * 1024 * 1024;

fn denied() -> Fault {
    fail(
        403,
        "仅允许宿主指定的公开来源与受管仓库；其他仓库请使用原服务",
    )
}
fn changed() -> Fault {
    fail(
        409,
        "上游或本机分支状态已变化，不能安全快进；未改动工作区，请刷新后核对",
    )
}
fn unavailable() -> Fault {
    fail(400, "无法读取指定来源的当前分支，请检查仓库和网络")
}
fn too_large() -> Fault {
    fail(413, "本次抓取增量过大，请使用原服务")
}
fn touched() -> Fault {
    fail(409, "上游引用更新未确认，请刷新仓库状态，不要自动重试")
}
fn cancel() -> Fault {
    fail(409, "已取消同步操作")
}

fn oid(s: &str) -> bool {
    s.len() == 40
        && s.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
async fn read(root: &Path, args: &[&str]) -> Result<String> {
    let (code, value) = git::worktree_local(root, args).await?;
    if code != 0 {
        return Err(denied());
    }
    Ok(value.trim_end_matches(['\r', '\n']).into())
}
fn regular_if_present(p: &Path, dir: bool) -> bool {
    match p.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
        _ => guard::local(p, dir),
    }
}
fn check_paths(root: &Path, tracking: &str) -> Result<()> {
    let meta = root.join(".git");
    for name in ["objects/pack", "objects/info", "logs", "logs/refs"] {
        if !regular_if_present(&meta.join(name), true) {
            return Err(denied());
        }
    }
    if !regular_if_present(&meta.join("packed-refs"), false) {
        return Err(denied());
    }
    for parent in [meta.clone(), meta.join("logs")] {
        let file = parent.join(tracking);
        if file
            .ancestors()
            .skip(1)
            .take_while(|d| *d != parent)
            .any(|d| !regular_if_present(d, true))
            || !regular_if_present(&file, false)
        {
            return Err(denied());
        }
    }
    let raw = meta.join(tracking);
    if raw.exists() {
        let info = raw.metadata().map_err(|_| denied())?;
        if info.len() > 48 || !fs::read_to_string(&raw).is_ok_and(|v| oid(v.trim_end())) {
            return Err(denied());
        }
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
struct Scope {
    root: PathBuf,
    stage: PathBuf,
    source: String,
    protocol: &'static str,
    branch: String,
    tracking: String,
    old: String,
    local: String,
    configuration: [u8; 32],
}
impl Scope {
    async fn registration(db: &Db, pid: i64, sid: Option<i64>) -> Result<PathBuf> {
        if !db.writable() || env::var("CHATCODER_GIT_FETCH").as_deref() != Ok("1") {
            return Err(denied());
        }
        let root = db.run(false,move|c|{
            let row=c.query_row("SELECT path,archived,is_worktree FROM projects WHERE id=?",[pid],
                |r|Ok((r.get::<_,String>(0)?,r.get::<_,bool>(1)?,r.get::<_,bool>(2)?))).optional()?
                .ok_or_else(||fail(404,"项目不存在"))?;
            if row.1 || row.2{return Err(denied());}
            if let Some(n)=sid &&
               !c.query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=? AND project_id=? AND coalesce(worktree_path,'')='')",
                      [n,pid],|r|r.get::<_,bool>(0))?{return Err(denied());}
            Ok(PathBuf::from(row.0))
        }).await?;
        guard::authorized(&root, &db.path)?;
        Ok(root)
    }

    fn signature(root: &Path) -> Result<[u8; 32]> {
        use std::io::Read;
        let p = root.join(".git/config");
        if !guard::local(&p, false) {
            return Err(denied());
        }
        let mut body = Vec::new();
        fs::File::open(p)
            .map_err(|_| denied())?
            .take(131073)
            .read_to_end(&mut body)
            .map_err(|_| denied())?;
        if body.len() > 131072 {
            return Err(denied());
        }
        let hash = ring::digest::digest(&ring::digest::SHA256, &body);
        hash.as_ref().try_into().map_err(|_| denied())
    }
    fn head(root: &Path) -> Result<String> {
        let p = root.join(".git/HEAD");
        if !guard::local(&p, false) || p.metadata().map_err(|_| denied())?.len() > 1024 {
            return Err(denied());
        }
        let text = fs::read_to_string(p).map_err(|_| denied())?;
        let name = text
            .trim_end_matches(['\r', '\n'])
            .strip_prefix("ref: ")
            .ok_or_else(denied)?;
        Ok(name.into())
    }

    async fn approved(db: &Db, pid: i64, sid: Option<i64>) -> Result<Self> {
        let root = Self::registration(db, pid, sid).await?;
        let stage = env::var_os("CHATCODER_GIT_FETCH_ROOT")
            .map(PathBuf::from)
            .ok_or_else(denied)?;
        if !guard::local(&stage, true)
            || stage.starts_with(&root)
            || root.starts_with(&stage)
            || stage.ancestors().any(|d| d.join(".git").exists())
        {
            return Err(denied());
        }
        let source = env::var("CHATCODER_GIT_FETCH_URL").map_err(|_| denied())?;
        let protocol = git_staging::protocol(
            &source,
            env::var("CHATCODER_GIT_FETCH_LOOPBACK").as_deref() == Ok("1"),
        )?;
        let configuration = Self::signature(&root)?;
        let head = Self::head(&root)?;
        let (_, config) = tokio::try_join!(
            guard::check_config(&root),
            read(
                &root,
                &[
                    "config",
                    "--local",
                    "--no-includes",
                    "-z",
                    "--get-regexp",
                    r"^(remote\.origin\.(url|fetch)|branch\..*\.(merge|remote))$"
                ]
            )
        )?;
        let one = |name: &str| -> Result<&str> {
            let mut matches = config
                .split_terminator('\0')
                .filter_map(|field| field.split_once('\n'))
                .filter(|(key, _)| *key == name);
            let (_, value) = matches.next().ok_or_else(denied)?;
            if matches.next().is_some() {
                return Err(denied());
            }
            Ok(value)
        };
        let actual = one("remote.origin.url")?;
        let spec = one("remote.origin.fetch")?;
        let branch = head
            .strip_prefix("refs/heads/")
            .filter(|b| guard::valid_branch(b))
            .ok_or_else(denied)?
            .to_owned();
        let tracking = format!("refs/remotes/origin/{branch}");
        if actual != source
            || ![
                format!("+{head}:{tracking}"),
                format!("{head}:{tracking}"),
                "+refs/heads/*:refs/remotes/origin/*".to_string(),
            ]
            .iter()
            .any(|s| s == spec)
        {
            return Err(denied());
        }
        check_paths(&root, &head)?;
        check_paths(&root, &tracking)?;
        let r = one(&format!("branch.{branch}.remote"))?;
        let m = one(&format!("branch.{branch}.merge"))?;
        let ids = read(&root, &["rev-parse", &head, &tracking]).await?;
        let Some((local, old)) = ids.split_once('\n') else {
            return Err(denied());
        };
        if r != "origin" || m != head || !oid(local) || !oid(old) {
            return Err(denied());
        }
        if Self::signature(&root)? != configuration || Self::head(&root)? != head {
            return Err(changed());
        }
        Ok(Self {
            configuration,
            root,
            stage,
            source,
            protocol,
            branch,
            tracking,
            local: local.into(),
            old: old.into(),
        })
    }
    // 只在本次抓取事务内复用配置解释，原始内容、根目录、会话归属和准确引用值均须重新核对。
    async fn recheck(&self, db: &Db, pid: i64, sid: Option<i64>) -> Result<()> {
        let root = Self::registration(db, pid, sid).await?;
        let head = format!("refs/heads/{}", self.branch);
        if self.root != root
            || Self::signature(&root)? != self.configuration
            || Self::head(&root)? != head
        {
            return Err(changed());
        }
        check_paths(&root, &head)?;
        check_paths(&root, &self.tracking)?;
        let ids = read(&root, &["rev-parse", &head, &self.tracking]).await?;
        if ids != format!("{}\n{}", self.local, self.old)
            || Self::signature(&root)? != self.configuration
            || Self::head(&root)? != head
        {
            return Err(changed());
        }
        Ok(())
    }
}

fn progress(line: &[u8]) -> Option<(&'static str, Option<u8>)> {
    let raw = std::str::from_utf8(line).ok()?.trim();
    let raw = raw.strip_prefix("remote:").unwrap_or(raw).trim();
    let (stage, msg) = raw.split_once(':')?;
    let phase = match stage.to_ascii_lowercase().as_str() {
        "counting objects" | "enumerating objects" => "counting",
        "compressing objects" => "compressing",
        "receiving objects" => "receiving",
        "resolving deltas" => "resolving",
        "writing objects" => "writing",
        _ => return None,
    };
    let percent = msg
        .split_once('%')
        .and_then(|(n, _)| n.trim().parse::<u16>().ok())
        .map(|n| n.min(100) as u8);
    Some((phase, percent))
}

async fn consume(reader: &mut (impl AsyncRead + Unpin), ticket: &Ticket) -> Result<()> {
    let mut chunk = [0u8; 4096];
    let mut line = Vec::with_capacity(160);
    loop {
        let n = reader.read(&mut chunk).await.map_err(|_| unavailable())?;
        if n == 0 {
            return Ok(());
        }
        for &b in &chunk[..n] {
            if b == b'\r' || b == b'\n' {
                if let Some((phase, pct)) = progress(&line) {
                    ticket.update(phase, pct);
                }
                line.clear();
            } else if line.len() < 160 {
                line.push(b);
            }
        }
    }
}

async fn transfer(scope: &Scope, scratch: &Scratch, ticket: &Ticket) -> Result<()> {
    let bare = &scratch.path;
    read(
        bare,
        &[
            "init",
            "--quiet",
            "--bare",
            "--template=",
            "--initial-branch=base",
            ".",
        ],
    )
    .await?;
    let storage = scope.root.join(".git/objects");
    if !guard::local(&storage, true) || !guard::local(&bare.join("objects/info"), true) {
        return Err(denied());
    }
    let source = crate::files::display(&storage);
    if source.chars().any(char::is_control) {
        return Err(denied());
    }
    let alt = bare.join("objects/info/alternates");
    use std::io::Write;
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&alt)
        .and_then(|mut f| writeln!(f, "{source}"))
        .map_err(|_| changed())?;
    // 仅向已授权上游声明上一次由它提供的跟踪版本；不传本地未推送的分支或文件。
    // 纯临时裸仓内只创建一个用于协商的指针；不写工作区 refs。
    let heads = bare.join("refs/heads");
    if !guard::local(&heads, true) {
        return Err(denied());
    }
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(heads.join("previous"))
        .and_then(|mut f| writeln!(f, "{}", scope.old))
        .map_err(|_| changed())?;
    if ticket.cancelled() {
        return Err(cancel());
    }
    let target = format!("refs/heads/{}:refs/heads/incoming", scope.branch);
    let mut cmd = git_staging::command(scratch, scope.protocol)?;
    cmd.env("LC_ALL", "C")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .args([
            "fetch",
            "--progress",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--no-auto-maintenance",
            "--no-write-commit-graph",
            "--negotiation-tip=refs/heads/previous",
            "--",
            &scope.source,
            &target,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd.spawn().map_err(|_| unavailable())?;
    let mut err = child.stderr.take().ok_or_else(unavailable)?;
    let operation = async {
        let (exit, ()) = tokio::try_join!(
            async { child.wait().await.map_err(|_| unavailable()) },
            consume(&mut err, ticket)
        )?;
        if exit.success() {
            Ok(())
        } else {
            Err(unavailable())
        }
    };
    let answer = tokio::time::timeout(Duration::from_secs(45), operation).await;
    if ticket.cancelled() {
        return Err(cancel());
    }
    match answer {
        Ok(v) => v,
        Err(_) => {
            let _ = child.kill().await;
            Err(fail(504, "抓取超时，请使用原服务"))
        }
    }
}

async fn staged(scope: &Scope, ticket: &Ticket) -> Result<(String, Vec<u8>)> {
    let scratch = Scratch::new(&scope.stage)?;
    transfer(scope, &scratch, ticket).await?;
    let bare = &scratch.path;
    let next = read(
        bare,
        &["rev-parse", "--verify", "refs/heads/incoming^{commit}"],
    )
    .await?;
    if !oid(&next) {
        return Err(changed());
    }
    if next == scope.old {
        return Ok((next, Vec::new()));
    }
    if git::worktree_local(bare, &["merge-base", "--is-ancestor", &scope.old, &next])
        .await?
        .0
        != 0
    {
        return Err(changed());
    }
    if ticket.cancelled() {
        return Err(cancel());
    }
    let input = format!("{next}\n^{}\n", scope.old);
    let (status, pack) = git::worktree_indexed(
        bare,
        &["pack-objects", "--revs", "--stdout", "--quiet"],
        Some(input.as_bytes()),
        None,
        PACK,
    )
    .await
    .map_err(|e| if e.0.as_u16() == 413 { too_large() } else { e })?;
    if status != 0 || !pack.starts_with(b"PACK") {
        return Err(unavailable());
    }
    Ok((next, pack))
}

pub(super) async fn fetch(db: &Db, pid: i64, sid: Option<i64>, ticket: &Ticket) -> Result<()> {
    let scope = Scope::approved(db, pid, sid).await?;
    if ticket.cancelled() {
        return Err(cancel());
    }
    let (next, pack) = staged(&scope, ticket).await?;
    if ticket.cancelled() {
        return Err(cancel());
    }
    let _permit = guard::MUTATION
        .try_acquire()
        .map_err(|_| fail(409, "仓库正在处理其他操作，请稍后重试"))?;
    scope.recheck(db, pid, sid).await?;
    if !pack.is_empty() {
        if ticket.cancelled() {
            return Err(cancel());
        }
        // Git 校验通过后导入不可变对象，不借用用户工作区索引。只有下方 CAS 能使跟踪分支可见。
        let (status, _) = git::worktree_indexed(
            &scope.root,
            &[
                "index-pack",
                "--stdin",
                "--strict",
                "--max-input-size=16777216",
            ],
            Some(&pack),
            None,
            8192,
        )
        .await?;
        if status != 0 {
            return Err(changed());
        }
        scope.recheck(db, pid, sid).await?;
    }
    if !ticket.publish() {
        return Err(cancel());
    }
    if next != scope.old {
        let (status, _) = git::worktree_local(
            &scope.root,
            &[
                "update-ref",
                "--no-deref",
                "-m",
                "chatcoder: fetch",
                &scope.tracking,
                &next,
                &scope.old,
            ],
        )
        .await
        .map_err(|_| touched())?;
        if status != 0 {
            return Err(changed());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_parse_known_git_progress() {
        assert_eq!(
            progress(b"remote: Counting objects:  21% (3/14)"),
            Some(("counting", Some(21)))
        );
        assert_eq!(
            progress(b"Receiving objects: 102%"),
            Some(("receiving", Some(100)))
        );
        assert_eq!(
            progress(b"Enumerating objects: 10"),
            Some(("counting", None))
        );
        assert_eq!(progress(b"unknown: 0%"), None);
        assert_eq!(progress(&[255u8, 0]), None);
    }
}
