//! 已登记项目的 linked worktree 探测；不执行 checkout、合并或更新索引。
//! 先释放 SQLite，才访问文件和 Git。Git 的全局进程上限与其他只读请求共享。
use crate::{files::display, git, input::Input, store::*};
use std::path::Path;
use std::time::Duration;
use tokio::sync::Semaphore;

fn local_changes(state: &V) -> bool {
    ["staged", "unstaged", "untracked", "conflicts"]
        .into_iter()
        .any(|group| {
            state[group].as_array().into_iter().flatten().any(|v| {
                let p = v["path"].as_str().unwrap_or("").trim_matches('"');
                p != ".chatcoder" && !p.starts_with(".chatcoder/")
            })
        })
}
// 只对已核对 common-dir 的同仓独立工作树计数；成员必须来自该工作树的完整 OID。
fn checked_id(value: &str) -> Option<&str> {
    let oid = value.trim();
    if !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(oid)
}

fn comparison(member: &str) -> Option<String> {
    Some(format!("HEAD...{}", checked_id(member)?))
}

async fn counts(src: &Path, member: &str) -> (i64, i64) {
    let Some(range) = comparison(member) else {
        return (0, 0);
    };
    // 在源仓一次解析它自己的 HEAD 与已锁定的成员 OID。绝不在成员目录解析 HEAD。
    let Ok(data) = git::run(
        src,
        &[
            "rev-list",
            "--left-right",
            "--count",
            "--end-of-options",
            &range,
        ],
    )
    .await
    else {
        return (0, 0);
    };
    let mut nums = data
        .split_whitespace()
        .filter_map(|s| s.parse::<i64>().ok());
    (
        nums.next().unwrap_or_default(),
        nums.next().unwrap_or_default(),
    )
}

#[derive(Debug, PartialEq)]
struct Card<'a> {
    branch: Option<&'a str>,
    oid: &'a str,
    dirty: bool,
}

// Git ref syntax for an observed branch, not the stricter worktree-create policy.
fn observed_branch(name: &str) -> bool {
    !name.is_empty() && name != "@" && !name.ends_with('.') && !name.contains("..") && !name.contains("@{")
        && !name.chars().any(|c| c.is_ascii_control() || " ~^:?*[\\".contains(c))
        && name.split('/').all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

// 只取当前分支、OID、是否有用户修改。-z 保留空格和换行，重命名的第二段是旧文件名。
fn card(raw: &str) -> Option<Card<'_>> {
    if !raw.ends_with('\0') { return None; }
    let mut branch = None;
    let mut oid = None;
    let mut dirty = false;
    let mut lines = raw.split_terminator('\0');
    while let Some(row) = lines.next() {
        if row.is_empty() || matches!(row, "# branch.head" | "# branch.oid") { return None; }
        if let Some(head) = row.strip_prefix("# branch.head ") {
            if branch.is_some() || (head != "(detached)" && !observed_branch(head)) { return None; }
            // Outer Some records that the header has been seen even on a detached worktree.
            branch = Some((head != "(detached)").then_some(head));
            continue;
        }
        if let Some(rev) = row.strip_prefix("# branch.oid ") {
            if oid.is_some() { return None; }
            oid = Some(if rev == "(initial)" { "" } else { checked_id(rev).filter(|whole| *whole == rev)? });
            continue;
        }
        let name = match row.as_bytes().first() {
            Some(b'#' | b'!') => continue,
            Some(b'?') => row.strip_prefix("? "),
            Some(b'1') => row.splitn(9, ' ').nth(8),
            Some(b'2') => {
                if lines.next()?.is_empty() { return None; }
                row.splitn(10, ' ').nth(9)
            }
            Some(b'u') => row.splitn(11, ' ').nth(10),
            _ => None,
        };
        // 不认识的变动保守算脏；绝不据此授权落盘、合并或清理。
        if name.is_none_or(|p| p != ".chatcoder" && !p.starts_with(".chatcoder/")) {
            dirty = true;
        }
    }
    let (branch, oid) = (branch?, oid?);
    if branch.is_none() && oid.is_empty() { return None; }
    Some(Card { branch, oid, dirty })
}

#[derive(Clone, Copy, PartialEq)]
enum Projection {
    Merge,
    Repos,
    Counts,
}

// Only dedicated projections may retain a positively identified member when
// porcelain is unavailable. On Windows, pin the two registered local trees,
// and inspect only the fixed small Git link files, never a reported foreign root.
#[cfg(windows)]
mod fallback {
    use super::*;
    use crate::room_relay_owner::PinnedProjectRoot;
    use std::{
        fs::{File, OpenOptions},
        io::Read,
        os::windows::{fs::{MetadataExt, OpenOptionsExt}, io::AsRawHandle},
        path::{Component, PathBuf, Prefix},
    };
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_SHARE_READ, GetFileInformationByHandle,
    };

    fn line(value: &str) -> Option<&str> {
        let value = value.strip_suffix("\r\n").or_else(|| value.strip_suffix('\n')).unwrap_or(value);
        (!value.is_empty() && value.len() <= 4096 && value.trim() == value
            && !value.chars().any(char::is_control)).then_some(value)
    }

    // No filesystem lookup for a pointer's target. Relative pointers may ascend
    // from their already selected base, but not go through name/.. or an alias.
    fn dos(value: &str, base: Option<&Path>) -> Option<PathBuf> {
        let value = line(value)?;
        let raw = Path::new(value);
        let mut parts = raw.components();
        let mut named = false;
        let mut result = if raw.is_absolute() {
            let (Some(Component::Prefix(prefix)), Some(Component::RootDir)) = (parts.next(), parts.next()) else { return None };
            let Prefix::Disk(letter) = prefix.kind() else { return None };
            named = true;
            PathBuf::from(format!("{}:\\", char::from(letter.to_ascii_uppercase())))
        } else {
            base?.to_owned()
        };
        for part in parts {
            match part {
                Component::CurDir => {}
                Component::ParentDir if !named && result.file_name().is_some() => { result.pop(); }
                Component::Normal(s) => {
                    let name = s.to_str()?;
                    if name.ends_with(['.', ' ']) || name.contains([':', '/', '\\', '"', '<', '>', '|', '?', '*']) {
                        return None;
                    }
                    result.push(s);
                    named = true;
                }
                _ => return None,
            }
        }
        result.file_name()?;
        Some(result)
    }

    fn source_for(project: &Path, worktree: &Path, member: &Path, common: &Path) -> Option<PathBuf> {
        let relative = member.strip_prefix(worktree).ok()?;
        let source = common.parent()?;
        if common.file_name()? != ".git" || !source.starts_with(project) || source == member {
            return None;
        }
        // Old groups keep the original relative repository path. Old single
        // nested repositories instead register their worktree as the root row.
        let matches = if relative.as_os_str().is_empty() {
            source == project || worktree.parent()? == source.join(".chatcoder").join("worktrees")
        } else {
            source == project.join(relative)
        };
        matches.then(|| source.to_owned())
    }

    fn pin(path: &Path) -> Option<PinnedProjectRoot> {
        PinnedProjectRoot::open(path.to_str()?)
    }

    fn pointer(file: &Path, prefix: &str) -> Option<(File, String)> {
        let mut file = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(file).ok()?;
        let meta = file.metadata().ok()?;
        let mut identity = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: the owned handle and initialized storage are valid for the call.
        if !meta.is_file() || meta.len() > 4096 || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut identity) } == 0
            || identity.nNumberOfLinks != 1
        {
            return None;
        }
        let mut value = String::new();
        (&mut file).take(4097).read_to_string(&mut value).ok()?;
        Some((file, line(&value)?.strip_prefix(prefix)?.to_owned()))
    }

    pub(super) fn read(rel: &str, dir: &Path, common: &str, registered: (&str, &str), projection: Projection) -> Option<V> {
        let (worktree, project) = (dos(registered.0, None)?, dos(registered.1, None)?);
        let dir = dir.to_str()?;
        let member = dos(dir.strip_prefix(r"\\?\").unwrap_or(dir), None)?;
        let common = dos(common, Some(&member))?;
        let source = source_for(&project, &worktree, &member, &common)?;
        let _member_pin = pin(&member)?;
        let _common_pin = pin(&common)?;
        let link_path = member.join(".git");
        let (_link, link_text) = pointer(&link_path, "gitdir: ")?;
        let private = dos(&link_text, Some(&member))?;
        if private.parent()? != common.join("worktrees") { return None; }
        let _private_pin = pin(&private)?;
        let (_forward, forward) = pointer(&private.join("commondir"), "")?;
        let (_back, back) = pointer(&private.join("gitdir"), "")?;
        if dos(&forward, Some(&private))? != common || dos(&back, Some(&private))? != link_path {
            return None;
        }
        // The three open links and their pinned containing directories jointly
        // prove this member. Do not reopen or resolve pointer text via Git.
        let mut row = json!({"rel":rel,"name":source.file_name()?.to_str()?,"branch":null,
            "dirty":true,"status_unavailable":true});
        if projection == Projection::Counts {
            // Legacy numeric shape: zero is a placeholder for this unknown
            // member, not a verified divergence or a proof of cleanliness.
            row["ahead"] = json!(0);
            row["behind"] = json!(0);
        } else {
            row["source"] = json!(display(&source));
        }
        Some(row)
    }

    #[cfg(test)]
    #[test]
    fn untrusted_common_paths_do_not_select_another_repository() {
        let project = Path::new(r"D:\projects\main");
        let tree = project.join(r".chatcoder\worktrees\qa");
        let member = tree.join(r"modules\app");
        let source = project.join(r"modules\app");
        let common = source.join(".git");
        assert_eq!(source_for(project, &tree, &member, &common), Some(source));
        assert!(source_for(project, &tree, &member, &project.join(r"modules\other\.git")).is_none());
        assert!(source_for(project, &tree, &member, Path::new(r"D:\unregistered\.git")).is_none());
        assert!(dos(r"\\share\project\.git", Some(&member)).is_none());
        assert!(dos(r"side\..\.git", Some(&member)).is_none());
        assert_eq!(dos(r"..\..\..\..\..\modules\app\.git", Some(&member)), Some(common));
    }
}

async fn inspect(rel: &str, dir: &Path, projection: Projection, registered: Option<(&str, &str)>) -> Option<V> {
    let view = projection != Projection::Merge;
    let status = async {
        if view {
            git::run(
                dir,
                &[
                    "status",
                    "--porcelain=v2",
                    "--branch",
                    "--untracked-files=normal",
                    "-z",
                ],
            )
            .await
            .map(V::String)
        } else {
            // 原合并入口继续使用完整状态，不把摘要当作修改依据。
            git::status(dir, false).await
        }
    };
    let (common, state) = tokio::join!(git::run(dir, &["rev-parse", "--git-common-dir"]), status);
    let common = common.ok()?;
    let page_card = if view { state.as_ref().ok().and_then(V::as_str).and_then(card) } else { None };
    if view && page_card.is_none() {
        #[cfg(windows)]
        {
            let (worktree, project) = registered?;
            let (worktree, project, rel, dir) = (worktree.to_owned(), project.to_owned(), rel.to_owned(), dir.to_owned());
            return tokio::task::spawn_blocking(move || fallback::read(&rel, &dir, &common, (&worktree, &project), projection))
                .await.ok().flatten();
        }
        #[cfg(not(windows))]
        {
            let _ = registered;
            return None;
        }
    }
    let parent = dir.join(common.trim()).canonicalize().ok()?;
    if parent.file_name()? != ".git" {
        return None;
    }
    let src = parent.parent()?;
    if src == dir {
        return None;
    }
    let name = src.file_name()?.to_str()?;
    let (branch, dirty, oid) = if view {
        let item = page_card?;
        (item.branch, item.dirty, item.oid)
    } else {
        let state = state.as_ref().ok()?;
        (state["branch"].as_str(), local_changes(state), "")
    };
    let mut output = json!({"rel":rel,"branch":branch,"name":name,"dirty":dirty});
    if projection == Projection::Counts {
        let (behind, ahead) = counts(src, oid).await;
        output["ahead"] = json!(ahead);
        output["behind"] = json!(behind);
    } else {
        output["source"] = json!(display(src))
    }
    Some(output)
}
pub(crate) async fn members(path: String, with_counts: bool) -> Result<Vec<V>> {
    collect(
        path,
        if with_counts {
            Projection::Counts
        } else {
            Projection::Merge
        },
        None,
    )
    .await
}

async fn collect(path: String, projection: Projection, parent: Option<&str>) -> Result<Vec<V>> {
    if path.is_empty() {
        return Ok(vec![]);
    }
    let registered_path = path.clone();
    let registered = parent.map(|parent| (registered_path.as_str(), parent));
    let candidates = tokio::task::spawn_blocking(move || {
        let Ok(root) = Path::new(&path).canonicalize() else {
            return vec![];
        };
        git::scan(&root)
            .into_iter()
            .filter(|(_, dir)| dir.join(".git").is_file())
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|_| fail(500, "工作树扫描失败"))?;
    let mut out = Vec::new();
    // 仅页面读取并发两项，顺序仍由原扫描决定；全进程另有四个 Git 子进程上限。
    for unit in candidates.chunks(if projection != Projection::Merge {
        2
    } else {
        1
    }) {
        let read = |n: usize| async move {
            let (rel, dir) = unit.get(n)?;
            inspect(rel, dir, projection, registered).await
        };
        let (first, second) = tokio::join!(read(0), read(1));
        out.extend(first);
        out.extend(second);
    }
    Ok(out)
}
async fn fill(row: &mut V) -> Result<()> {
    let repos = collect(row["path"].as_str().unwrap_or("").into(), Projection::Counts, row["parent_path"].as_str()).await?;
    row["dirty"] = V::Bool(repos.iter().any(|r| r["dirty"] == true));
    if repos.iter().any(|r| r["status_unavailable"] == true) {
        row["status_unavailable"] = json!(true);
    }
    for field in ["ahead", "behind"] {
        row[field] = json!(repos.iter().filter_map(|r| r[field].as_i64()).sum::<i64>())
    }
    row["repos"] = V::Array(repos);
    Ok(())
}

async fn query(db: &Db, i: &Input) -> Result {
    let list = i.ids.contains_key("project_id");
    let id = i.id(if list {
        "project_id"
    } else {
        "worktree_project_id"
    })?;
    let mut projects=db.run(false,move|c|{
        let condition=if list{"p.parent_project_id=?"}else{"p.id=?"};
        rows(c,&format!("SELECT p.id,p.name,p.path,p.worktree_branch AS branch,p.parent_project_id,parent.path AS parent_path
            FROM projects p LEFT JOIN projects parent ON parent.id=p.parent_project_id
            WHERE p.is_worktree=1 AND {condition} ORDER BY p.id"),[id])
    }).await?;
    if !list {
        let row = projects.first().ok_or_else(|| fail(400, "工作树不存在"))?;
        return Ok(V::Array(
            collect(row["path"].as_str().unwrap_or("").into(), Projection::Repos, row["parent_path"].as_str()).await?,
        ));
    }
    // 只读列表按项目成对探测；保持项目顺序和原全局进程、并发请求上限。
    for unit in projects.chunks_mut(2) {
        match unit {
            [left, right] => {
                let (a, b) = tokio::join!(fill(left), fill(right));
                a?;
                b?;
            }
            [row] => fill(row).await?,
            _ => unreachable!(),
        }
    }
    Ok(V::Array(projects))
}
pub async fn handle(db: &Db, input: &Input) -> Result {
    // plan-ui9fix23：提升只读查询并发上限并排队等待，避免打开含 ≥3 个项目的工作树页时抢占报 429「状态查询失败」。
    static GATE: Semaphore = Semaphore::const_new(4);
    let _slot = tokio::time::timeout(Duration::from_secs(12), GATE.acquire())
        .await
        .map_err(|_| fail(429, "工作树查询繁忙"))?
        .map_err(|_| fail(503, "工作树查询暂不可用"))?;
    tokio::time::timeout(Duration::from_secs(20), query(db, input))
        .await
        .map_err(|_| fail(504, "工作树查询超时"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_hex_commit_ids_are_compared() {
        for len in [8, 39, 40, 41, 63, 64, 65] {
            assert_eq!(
                checked_id(&"f".repeat(len)).is_some(),
                matches!(len, 40 | 64)
            );
        }
        assert!(checked_id(&"g".repeat(40)).is_none());
    }
    #[test]
    fn only_compare_against_verified_member() {
        for bad in [
            "",
            "HEAD",
            "HEAD...",
            "refs/heads/main",
            "--count",
            "(initial)",
        ] {
            assert_eq!(comparison(bad), None);
        }
        for len in [40, 64] {
            let target = "a".repeat(len);
            assert_eq!(comparison(&target), Some(format!("HEAD...{target}")));
        }
    }
    #[test]
    fn incomplete_or_ambiguous_porcelain_is_not_a_clean_card() {
        let oid = "a".repeat(40);
        for raw in [
            format!("# branch.oid {oid}\0"),
            format!("# branch.oid {oid}\0# branch.head main"),
            format!("# branch.oid {oid}\0# branch.head main\0? incomplete"),
            format!("# branch.oid {oid}\0# branch.oid {oid}\0# branch.head main\0"),
            format!("# branch.oid {oid}\0# branch.head (detached)\0# branch.head (detached)\0"),
            format!("# branch.oid {oid}\0# branch.head \0"),
            format!("# branch.oid {oid}\0# branch.head stale..name\0"),
            format!("# branch.oid  {oid}\0# branch.head main\0"),
            "# branch.head main\0".to_owned(),
        ] {
            assert!(card(&raw).is_none(), "{raw:?}");
        }
    }

    #[test]
    fn complete_unborn_and_detached_porcelain_remain_valid() {
        let unborn = card("# branch.oid (initial)\0# branch.head 发布/修复\0").unwrap();
        assert_eq!((unborn.branch, unborn.oid, unborn.dirty), (Some("发布/修复"), "", false));
        let oid = "a".repeat(64);
        let raw = format!("# branch.oid {oid}\0# branch.head (detached)\0");
        let detached = card(&raw).unwrap();
        assert_eq!((detached.branch, detached.oid, detached.dirty), (None, oid.as_str(), false));
    }

    #[test]
    fn ignores_only_tool_files_in_the_root() {
        let start = format!("# branch.oid {}\0# branch.head feature/a\0", "a".repeat(40));
        let info = card(&start).unwrap();
        assert!(!info.dirty);
        assert_eq!(info.branch, Some("feature/a"));
        for change in [
            "? .chatcoder/\0",
            "1 .M N... m m m h h .chatcoder/logs/data x\0",
            "2 R. N... m m m h h R100 .chatcoder/a\0? not-a-status\0",
        ] {
            assert!(!card(&format!("{start}{change}")).unwrap().dirty);
        }
        for change in [
            "? .chatcoder-extra\0",
            "? x/.chatcoder/a\0",
            "u UU N... m m m m h h h path x\0",
            "1 .M N... m m m h h file\nname\0",
            "x unknown\0",
        ] {
            assert!(card(&format!("{start}{change}")).unwrap().dirty);
        }
        assert_eq!(
            card(&start.replace("feature/a", "(detached)"))
                .unwrap()
                .branch,
            None
        );
        assert!(card(&start.replace(&"a".repeat(40), "HEAD")).is_none());
    }
}
