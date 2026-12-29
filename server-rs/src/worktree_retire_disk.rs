//! 不删除目录、忽略文件、分支或 Git 登记。仅将干净的已管理工作树原子移至
//! 同一父目录下独立留存位；Git 操作前、后均核对原始归属。失败保留意图以便复核。
use super::{Plan, changed, denied};
use crate::{
    files::{display, plain},
    git,
    store::*,
    worktree_guard as guard,
};
use std::path::Path;

pub(super) fn missing(p: &Path) -> bool {
    p.symlink_metadata()
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}
async fn run(root: &Path, args: &[&str]) -> Result<String> {
    let (code, value) = git::worktree_local(root, args).await?;
    if code != 0 {
        return Err(changed());
    }
    Ok(value)
}
fn verify_location(p: &Plan, db: &Path) -> Result<()> {
    guard::authorized(&p.root, db)?;
    if guard::parents(&p.root, &p.name, &p.branch, false)? != p.target {
        return Err(denied());
    }
    Ok(())
}
fn key(p: &Path) -> String {
    display(p).trim_end_matches('/').to_lowercase()
}
fn includes(registry: &str, p: &Plan) -> bool {
    let wanted = key(&p.target);
    let branch = format!("branch refs/heads/{}", p.branch);
    registry.split('\0').any(|field| {
        if field == branch {
            return true;
        }
        let Some(path) = field.strip_prefix("worktree ") else {
            return false;
        };
        let path = key(Path::new(path));
        path == wanted
            || path
                .strip_prefix(&wanted)
                .is_some_and(|tail| tail.starts_with('/'))
    })
}
async fn registry(root: &Path) -> Result<String> {
    let data = run(root, &["worktree", "list", "--porcelain", "-z"]).await?;
    if !data.starts_with("worktree ")
        || !data.ends_with("\0\0")
        || !data.split('\0').any(|f| {
            f.strip_prefix("worktree ")
                .is_some_and(|v| key(Path::new(v)) == key(root))
        })
    {
        return Err(changed());
    }
    Ok(data)
}
async fn clean(p: &Plan, target: &Path) -> Result<String> {
    guard::linked(&p.root, target)?;
    let private =
        crate::git_state::pointer(&target.join(".git"), "gitdir: ").ok_or_else(changed)?;
    for name in [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "BISECT_LOG",
        "index.lock",
        "HEAD.lock",
        "locked",
        "rebase-merge",
        "rebase-apply",
        "config.worktree",
        "sequencer",
    ] {
        if !missing(&private.join(name)) {
            return Err(changed());
        }
    }
    let output = run(
        target,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "--ignored=matching",
            "--untracked-files=all",
        ],
    )
    .await?;
    let mut fields = output.split_terminator('\0');
    let oid = fields
        .next()
        .and_then(|s| s.strip_prefix("# branch.oid "))
        .ok_or_else(changed)?;
    if !matches!(oid.len(), 40 | 64)
        || !oid.bytes().all(|b| b.is_ascii_hexdigit())
        || fields.next() != Some(format!("# branch.head {}", p.branch).as_str())
    {
        return Err(changed());
    }
    if fields.any(|s| !s.starts_with("# ")) {
        return Err(fail(
            400,
            "工作树存在未提交、未跟踪或被忽略的文件，请先保留并处理",
        ));
    }
    // 同时拒绝子模块、符号链接、超大目录与跳过工作区检查的索引条目。
    let listing = run(target, &["ls-tree", "-r", "-l", "-z", "--full-tree", oid]).await?;
    guard::inspect_tree(&listing)?;
    if run(target, &["ls-files", "-v", "-z"])
        .await?
        .split_terminator('\0')
        .any(|row| !row.starts_with("H "))
    {
        return Err(changed());
    }
    Ok(oid.to_owned())
}
pub(super) async fn retire(db: &Db, plan: Plan, previous: Option<(i64, V)>) -> Result {
    verify_location(&plan, &db.path)?;
    let backup = plan.archive()?;
    let old_missing = missing(&plan.target);
    if old_missing == missing(&backup) || old_missing && previous.is_none() {
        return Err(changed());
    }
    let (main, taken) = guard::preflight(&plan.root, &plan.name, &plan.branch).await?;
    if !taken {
        return Err(changed());
    }
    let rel = format!(".chatcoder/worktrees/.retired-{}/", plan.receipt);
    run(
        &plan.root,
        &["check-ignore", "-q", "--no-index", "--", &rel],
    )
    .await?;
    let source = if old_missing { &backup } else { &plan.target };
    let oid = clean(&plan, source).await?;
    let detail = json!({"receipt":plan.receipt,"row":plan.detail(),"retained":plain(&backup),
        "head":oid,"main":main});
    if previous.as_ref().is_some_and(|(_, d)| d != &detail) {
        return Err(changed());
    }
    let (saved, info) = (plan.clone(), detail.clone());
    let id = db.run(true, move |c| saved.prepare(c, &info)).await?;
    let recovery = plan.clone();
    let saved_path = backup.clone();
    let outcome = async move {
        if !old_missing {
            verify_location(&plan, &db.path)?;
            if !missing(&backup) || clean(&plan, &plan.target).await? != oid {
                return Err(changed());
            }
            run(
                &plan.root,
                &[
                    "worktree",
                    "move",
                    "--",
                    &plain(&plan.target),
                    &plain(&backup),
                ],
            )
            .await?;
        }
        verify_location(&plan, &db.path)?;
        if !missing(&plan.target)
            || clean(&plan, &backup).await? != oid
            || run(&plan.root, &["rev-parse", "--verify", "HEAD^{commit}"])
                .await?
                .trim()
                != main
        {
            return Err(changed());
        }
        db.run(true, move |c| {
            if !missing(&plan.target) || !guard::local(&backup, true) {
                return Err(changed());
            }
            plan.finish(c, id, &detail)
        })
        .await
    }
    .await;
    if outcome.is_err()
        && verify_location(&recovery, &db.path).is_ok()
        && missing(&recovery.target)
        && guard::linked(&recovery.root, &saved_path).is_ok()
    {
        let mut fault = fail(
            409,
            "原工作树已留存，登记尚未完成。请核对留存目录并重试退役，勿重新创建",
        );
        fault.1["recovery_required"] = json!(true);
        fault.1["retired_path"] = json!(plain(&saved_path));
        return Err(fault);
    }
    outcome
}

pub(super) async fn clean_missing(
    db: &Db,
    root: std::path::PathBuf,
    rows: Vec<Plan>,
    mut skipped: usize,
) -> Result {
    guard::authorized(&root, &db.path)?;
    let mut candidates = Vec::new();
    for p in rows {
        if verify_location(&p, &db.path).is_err() {
            skipped += 1;
            continue;
        }
        if !missing(&p.target) {
            continue;
        }
        if !missing(&p.archive()?) {
            skipped += 1;
            continue;
        }
        candidates.push(p);
    }
    if candidates.is_empty() {
        return Ok(json!({"ok":true,"cleaned":0,"stale":[],"skipped":skipped}));
    }
    // 外部移动、失效登记和分支重新签出均不能算作可清理。取两次完整清单确认状态稳定。
    let probe = &candidates[0];
    guard::preflight(&root, &probe.name, &probe.branch).await?;
    let list = registry(&root).await?;
    let eligible: Vec<_> = candidates
        .into_iter()
        .filter(|p| {
            let keep = !includes(&list, p);
            if !keep {
                skipped += 1;
            }
            keep
        })
        .collect();
    if !eligible.is_empty() && registry(&root).await? != list {
        return Err(changed());
    }
    db.run(true, move |c| {
        let mut stale = Vec::new();
        for p in eligible {
            stale.push(p.stale(c)?);
        }
        Ok(
            json!({"ok":true,"cleaned":stale.len(),"stale":stale,"skipped":skipped,
            "detail":{"sessions":0,"purged":{},"purged_sessions":[]}}),
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree_retire::Key;
    fn fixture() -> Plan {
        Plan {
            key: Key::Project(3),
            receipt: 42,
            parent: 2,
            root: "C:/repo".into(),
            target: "C:/repo/.chatcoder/worktrees/two".into(),
            name: "two".into(),
            branch: "local/two".into(),
            stamp: "s".into(),
            created: "c".into(),
        }
    }
    #[test]
    fn stale_matching_is_component_based() {
        let p = fixture();
        for item in [
            "worktree c:/REPO/.chatcoder/worktrees/TWO\0HEAD x\0\0",
            "worktree C:/repo/.chatcoder/worktrees/two/sub\0\0",
            "worktree C:/elsewhere\0branch refs/heads/local/two\0\0",
        ] {
            assert!(includes(item, &p));
        }
        assert!(!includes(
            "worktree C:/repo/.chatcoder/worktrees/two-end\0branch refs/heads/local/two-more\0\0",
            &p
        ));
    }
    #[test]
    fn archive_cannot_be_a_client_selected_name() {
        let p = fixture();
        let archive = p.archive().unwrap();
        assert_eq!(archive.parent(), p.target.parent());
        assert!(!guard::valid_name(
            archive.file_name().unwrap().to_str().unwrap()
        ));
        assert_eq!(p.detail()["child"], 3);
        assert_eq!(p.detail()["session_id"], V::Null);
    }
}
