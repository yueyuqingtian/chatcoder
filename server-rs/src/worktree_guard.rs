//! 受限本机单仓 worktree add。边界是宿主明确选出的可信仓库和其数据库，
//! 不是浏览器提交的路径。未明确授权、会调用外部服务的仓库都拒绝。
use crate::{
    files::{display, plain},
    git,
    store::*,
};
use std::{
    env, fs,
    path::{Component, Path, PathBuf},
};

// 同一受管仓库的创建、退役、确认合并必须互斥；队列已满时直接拒绝，避免过期操作重放。
pub(crate) static MUTATION: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
fn denied() -> Fault {
    fail(403, "仅允许宿主明确授权的本机单仓工作树和数据库")
}
fn occupied() -> Fault {
    fail(409, "工作树路径、分支或仓库状态已变，请核对后再操作")
}
fn direct(p: &Path, dir: bool) -> bool {
    let Ok(m) = p.symlink_metadata() else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    !m.is_symlink() && if dir { m.is_dir() } else { m.is_file() }
}
fn absent(p: &Path) -> bool {
    p.symlink_metadata()
        .is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound)
}
pub(crate) fn local(p: &Path, dir: bool) -> bool {
    #[cfg(windows)]
    {
        use std::path::Prefix;
        if !matches!(p.components().next(),Some(Component::Prefix(k)) if matches!(k.kind(),Prefix::Disk(_)))
            || p.components()
                .any(|p| matches!(p,Component::Normal(v) if v.to_string_lossy().contains(':')))
        {
            return false;
        }
    }
    p.is_absolute()
        && p.file_name().is_some()
        && !p.components().any(|c| matches!(c, Component::ParentDir))
        && p.ancestors().skip(1).all(|f| direct(f, true))
        && direct(p, dir)
        && p.canonicalize().is_ok_and(|n| Path::new(&plain(&n)) == p)
}
fn fixed(key: &str) -> Result<PathBuf> {
    env::var_os(key).map(PathBuf::from).ok_or_else(denied)
}
pub fn authorized(root: &Path, db: &Path) -> Result<()> {
    let repository = fixed("CHATCODER_WORKTREE_ROOT")?;
    let known_db = fixed("CHATCODER_WORKTREE_DATABASE")?;
    if root != repository
        || Path::new(&plain(db)) != known_db
        || known_db.starts_with(&repository)
        || !local(&repository, true)
        || !local(&known_db, false)
    {
        return Err(denied());
    }
    self::repository(root)
}
pub(crate) fn repository(root: &Path) -> Result<()> {
    let meta = root.join(".git");
    if !direct(&meta, true)
        || !direct(&meta.join("HEAD"), false)
        || !direct(&meta.join("config"), false)
        || !direct(&meta.join("objects"), true)
        || !direct(&meta.join("refs"), true)
        || [
            "worktrees",
            "logs",
            "refs/heads",
            "logs/refs",
            "logs/refs/heads",
        ]
        .iter()
        .map(|p| meta.join(p))
        .any(|p| !absent(&p) && !direct(&p, true))
        || [
            "MERGE_HEAD",
            "config.worktree",
            "rebase-merge",
            "rebase-apply",
            "objects/info/alternates",
            "commondir",
            "shallow",
        ]
        .iter()
        .any(|p| !absent(&meta.join(p)))
    {
        return Err(denied());
    }
    Ok(())
}
pub fn valid_name(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 120
        || name.starts_with(['.', '-'])
        || name.ends_with('.')
        || name.contains("..")
        || name.trim() != name
        || name.to_ascii_lowercase().ends_with(".lock")
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || "-_ .".contains(c))
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    !matches!(stem.as_str(), "NUL" | "CON" | "AUX" | "PRN")
        && !(stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit())
}
pub fn valid_branch(name: &str) -> bool {
    name.len() <= 160
        && !name.contains(' ')
        && !name.eq_ignore_ascii_case("HEAD")
        && name.split('/').all(valid_name)
        && name.split('/').count() <= 8
}
pub fn parents(root: &Path, name: &str, branch: &str, create: bool) -> Result<PathBuf> {
    if !valid_name(name) || !valid_branch(branch) {
        return Err(denied());
    }
    let mut base = root.to_owned();
    for component in [".chatcoder", "worktrees"] {
        base.push(component);
        if create && absent(&base) {
            fs::create_dir(&base).map_err(|_| occupied())?
        }
        if (!absent(&base) || create) && !direct(&base, true) {
            return Err(denied());
        }
    }
    for prefix in ["refs/heads", "logs/refs/heads"] {
        let mut p = root.join(".git").join(prefix);
        for item in branch.split('/').take(branch.split('/').count() - 1) {
            p.push(item);
            if absent(&p) {
                break;
            }
            if !direct(&p, true) {
                return Err(occupied());
            }
        }
    }
    let target = base.join(name);
    if plain(&target).len() > 510 {
        return Err(fail(400, "工作树路径过长"));
    }
    Ok(target)
}
async fn checked(p: &Path, a: &[&str]) -> Result<String> {
    let (code, s) = git::worktree_local(p, a).await?;
    if code != 0 {
        return Err(occupied());
    }
    Ok(s.trim_end().to_owned())
}
pub(crate) struct Inspected<'a>(&'a Path);
pub(crate) async fn check_config(root: &Path) -> Result<Inspected<'_>> {
    let keys = checked(
        root,
        &[
            "config",
            "--local",
            "--no-includes",
            "--name-only",
            "--list",
        ],
    )
    .await?;
    for key in keys.lines() {
        let key = key.trim().to_ascii_lowercase();
        if [
            "include.",
            "includeif.",
            "filter.",
            "extensions.",
            "submodule.",
            "maintenance.",
        ]
        .iter()
        .any(|s| key.starts_with(s))
            || key.ends_with(".promisor")
            || key.ends_with(".partialclonefilter")
            || matches!(
                key.as_str(),
                "core.worktree" | "core.sparsecheckout" | "core.alternaterefscommand"
            )
        {
            return Err(denied());
        }
    }
    Ok(Inspected(root))
}
pub async fn preflight(root: &Path, name: &str, branch: &str) -> Result<(String, bool)> {
    check_config(root).await?.preflight(name, branch).await
}
impl Inspected<'_> {
    pub(crate) async fn preflight(self, name: &str, branch: &str) -> Result<(String, bool)> {
        let root = self.0;
        // 已先校验工作目录和本地配置。独立读取并发执行，共用整个进程的 4 个槽。
        let ignored = format!(".chatcoder/worktrees/{name}/");
        let reference = format!("refs/heads/{branch}");
        let location = ["rev-parse", "--show-toplevel", "HEAD^{commit}"];
        let check = ["check-ignore", "-q", "--no-index", "--", &ignored];
        let refs = ["show-ref", "--quiet", "--verify", &reference];
        let (source, ignore, found) = tokio::join!(
            checked(root, &location),
            checked(root, &check),
            git::worktree_local(root, &refs)
        );
        let source = source.map_err(|_| fail(400, "仓库至少需要一次提交"))?;
        let (top, oid) = source.split_once('\n').ok_or_else(denied)?;
        if top.trim_end_matches('\r') != display(root) {
            return Err(denied());
        }
        if ignore.is_err() {
            return Err(fail(
                409,
                "请先在主仓忽略 .chatcoder/worktrees/，本操作不改写忽略配置",
            ));
        }
        let taken = match found?.0 {
            0 => true,
            1 => false,
            _ => return Err(occupied()),
        };
        let oid = oid.to_owned();
        if !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(occupied());
        }
        let listing = checked(root, &["ls-tree", "-r", "-l", "-z", "--full-tree", &oid]).await?;
        inspect_tree(&listing)?;
        Ok((oid, taken))
    }
}
pub(crate) fn inspect_tree(listing: &str) -> Result<()> {
    let mut total = 0u64;
    for (n, raw) in listing.split_terminator('\0').enumerate() {
        let (head, name) = raw.split_once('\t').ok_or_else(occupied)?;
        let parts: Vec<_> = head.split_ascii_whitespace().collect();
        if !matches!(parts.as_slice(), ["100644" | "100755", "blob", _, _])
            || name
                .split('/')
                .any(|v| v.eq_ignore_ascii_case(".git") || v.eq_ignore_ascii_case(".chatcoder"))
            || name.contains('\\')
            || name.contains(':')
        {
            return Err(fail(409, "当前单仓工作树不接收链接、子模块或保留目录"));
        }
        let bytes = parts[3].parse::<u64>().map_err(|_| occupied())?;
        total = total.saturating_add(bytes);
        if n >= 16384 || total > 256 * 1024 * 1024 {
            return Err(fail(413, "工作树内容超过本机创建额度"));
        }
    }
    Ok(())
}
pub fn unused(target: &Path, branch: &str, taken: bool) -> Result<()> {
    if !absent(target) {
        return Err(fail(400, format!("工作树目录已存在: {}", plain(target))));
    }
    if taken {
        return Err(fail(
            400,
            format!("仓库已存在分支 {branch}，请另填分支名或先删除该分支"),
        ));
    }
    Ok(())
}
pub async fn add(root: &Path, target: &Path, branch: &str, oid: &str) -> Result<()> {
    if !absent(target) {
        return Err(occupied());
    }
    checked(
        root,
        &[
            "worktree",
            "add",
            "--no-track",
            "-b",
            branch,
            "--",
            &plain(target),
            oid,
        ],
    )
    .await?;
    Ok(())
}
pub fn linked(root: &Path, target: &Path) -> Result<()> {
    if !local(target, true) || !direct(&target.join(".git"), false) {
        return Err(occupied());
    }
    // 在目标目录调用 Git 前核对双向指针和公共元数据位置。未确认不接管。
    use crate::git_state::pointer;
    let link = target.join(".git");
    let private = pointer(&link, "gitdir: ").ok_or_else(occupied)?;
    let meta = root.join(".git").canonicalize().map_err(|_| occupied())?;
    if private.parent() != Some(meta.join("worktrees").as_path())
        || !direct(&private, true)
        || !direct(&private.join("commondir"), false)
        || !direct(&private.join("gitdir"), false)
        || pointer(&private.join("commondir"), "").as_ref() != Some(&meta)
        || pointer(&private.join("gitdir"), "")
            != Some(link.canonicalize().map_err(|_| occupied())?)
    {
        return Err(occupied());
    }
    Ok(())
}
pub async fn verify(root: &Path, target: &Path, branch: &str, oid: &str) -> Result<()> {
    linked(root, target)?;
    let status = checked(
        target,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=all",
        ],
    )
    .await?;
    let mut lines = status.lines();
    if lines.next() != Some(format!("# branch.oid {oid}").as_str())
        || lines.next() != Some(format!("# branch.head {branch}").as_str())
        || lines.any(|s| !s.starts_with("# "))
    {
        return Err(occupied());
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn name_and_branch_limits() {
        assert!(valid_name("用户 功能"));
        assert!(valid_branch("chatcoder/开发-4"));
        for s in [
            "",
            "con",
            "nul.txt",
            "AUX",
            "LPT3",
            "/absolute",
            "--other",
            "a..b",
            "a.",
            "x/.hidden",
            "a\\b",
            "z.lock",
            "A:",
            "a//b",
            "HEAD",
        ] {
            assert!(!valid_branch(s), "{s}")
        }
    }
    #[test]
    fn tree_must_have_only_bounded_regular_files() {
        assert!(inspect_tree("100644 blob a 100\tw/文件.txt\0").is_ok());
        for raw in [
            "120000 blob a 4\tlink\0",
            "160000 commit a -\tmodule\0",
            "100644 blob a 268435457\tlarge\0",
            "100644 blob a 1\t.ChatCoder/x\0",
        ] {
            assert!(inspect_tree(raw).is_err())
        }
    }
}
