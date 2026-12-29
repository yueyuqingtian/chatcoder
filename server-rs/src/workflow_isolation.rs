//! plan-ui08-1 工作流 git 工作树隔离：干净基线快进合并，脏工作区采用临时索引快照与无损补丁应用。
use crate::{files::plain, store::*};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{process::Command, time::timeout};

pub(crate) const WORKTREE_REL: &str = ".chatcoder/worktrees";
const APP_OWNED: &[&str] = &[
    ".chatcoder/worktrees/",
    ".chatcoder/index_state.db",
    ".chatcoder/index_state.db-journal",
    ".chatcoder/index_state.db-wal",
    ".chatcoder/index_state.db-shm",
];

#[derive(Clone, Debug)]
pub(crate) struct Worktree {
    pub path: PathBuf,
    pub root: PathBuf,
    pub branch: String,
    pub baseline: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct Integration {
    pub status: &'static str, // merged | conflict | blocked
    pub files: Vec<String>,
    pub message: String,
    pub committed: bool,
}

pub(crate) fn branch_name(run_id: i64, flow_key: &str) -> String {
    let clean: String = flow_key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '-'
            }
        })
        .collect();
    format!("chatcoder/wf-{run_id}-{clean}")
}

fn baseline_key(branch: &str) -> String {
    format!("branch.{branch}.chatcoderBaseline")
}

async fn git(cwd: &Path, args: &[&str], extra_env: &[(&str, &str)]) -> (i32, String) {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let Ok(Ok(out)) = timeout(Duration::from_secs(120), cmd.output()).await else {
        return (1, "git 执行失败或超时".into());
    };
    let mut combined = String::from_utf8_lossy(&out.stdout).into_owned();
    let err = String::from_utf8_lossy(&out.stderr);
    if !err.trim().is_empty() {
        if !combined.is_empty() && !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str(&err);
    }
    (out.status.code().unwrap_or(1), combined.trim().to_owned())
}

async fn identity_args(cwd: &Path) -> Vec<&'static str> {
    let mut args = Vec::new();
    if git(cwd, &["config", "user.email"], &[]).await.0 != 0 {
        args.push("-c");
        args.push("user.email=chatcoder@localhost");
    }
    if git(cwd, &["config", "user.name"], &[]).await.0 != 0 {
        args.push("-c");
        args.push("user.name=chatcoder");
    }
    args
}

fn ensure_excluded(top: &Path, exclude_path: &str) {
    let p = if Path::new(exclude_path).is_absolute() {
        PathBuf::from(exclude_path)
    } else {
        top.join(exclude_path)
    };
    let current = fs::read_to_string(&p).unwrap_or_default();
    let existing: Vec<&str> = current.lines().collect();
    let missing: Vec<&str> = APP_OWNED
        .iter()
        .copied()
        .filter(|item| !existing.contains(item))
        .collect();
    if missing.is_empty() {
        return;
    }
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut next = current;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    for line in missing {
        next.push_str(line);
        next.push('\n');
    }
    let _ = fs::write(&p, next);
}

async fn snapshot_commit(main: &Path, head: &str) -> Option<String> {
    let tmp = tempfile::Builder::new()
        .prefix("chatcoder-wf-snap-")
        .tempdir()
        .ok()?;
    let idx = plain(&tmp.path().join("index"));
    let env = [("GIT_INDEX_FILE", idx.as_str())];
    if git(main, &["read-tree", head], &env).await.0 != 0 {
        return None;
    }
    if git(main, &["add", "-A"], &env).await.0 != 0 {
        return None;
    }
    let (rc, tree) = git(main, &["write-tree"], &env).await;
    if rc != 0 || tree.is_empty() {
        return None;
    }
    let ident = identity_args(main).await;
    let mut args = ident;
    args.extend(["commit-tree", &tree, "-p", head, "-m", "chatcoder: 子工作流基线（主工作区快照）"]);
    let (rc, oid) = git(main, &args, &[]).await;
    (rc == 0 && !oid.is_empty()).then_some(oid)
}

pub(crate) async fn prepare(main_workspace: &Path, run_id: i64, flow_key: &str) -> Result<Worktree> {
    let (rc, top_raw) = git(main_workspace, &["rev-parse", "--show-toplevel"], &[]).await;
    if rc != 0 || top_raw.is_empty() {
        return Err(fail(409, "当前项目不是 Git 仓库，无法启用工作树隔离"));
    }
    let top = PathBuf::from(&top_raw);
    let (rc, head) = git(&top, &["rev-parse", "HEAD"], &[]).await;
    if rc != 0 || head.is_empty() {
        return Err(fail(409, "仓库尚无提交，无法创建工作树"));
    }
    let (rc_exc, exc_path) = git(&top, &["rev-parse", "--git-path", "info/exclude"], &[]).await;
    if rc_exc == 0 && !exc_path.is_empty() {
        ensure_excluded(&top, &exc_path);
    }
    let branch = branch_name(run_id, flow_key);
    let wt_dir_name = format!("wf-{run_id}-{}", flow_key.replace(['/', '\\', ':', ' '], "-"));
    let wt_root = top.join(WORKTREE_REL).join(&wt_dir_name);
    let rel_sub = main_workspace
        .canonicalize()
        .ok()
        .zip(top.canonicalize().ok())
        .and_then(|(w, t)| w.strip_prefix(&t).ok().map(Path::to_path_buf))
        .unwrap_or_default();
    let wt_path = if rel_sub.as_os_str().is_empty() {
        wt_root.clone()
    } else {
        wt_root.join(rel_sub)
    };

    if wt_root.is_dir() {
        let (_, base_out) = git(&top, &["config", "--get", &baseline_key(&branch)], &[]).await;
        let baseline = (!base_out.is_empty()).then_some(base_out);
        return Ok(Worktree {
            path: wt_path,
            root: wt_root,
            branch,
            baseline,
        });
    }

    if let Some(parent) = wt_root.parent() {
        fs::create_dir_all(parent).map_err(|_| fail(500, "无法创建工作树目录"))?;
    }
    let (_, status) = git(&top, &["status", "--porcelain"], &[]).await;
    let baseline = if !status.is_empty() {
        snapshot_commit(&top, &head).await
    } else {
        None
    };
    let start_ref = baseline.as_deref().unwrap_or(&head);
    let wt_root_str = plain(&wt_root);
    let (rc, msg) = git(
        &top,
        &["worktree", "add", "-B", &branch, &wt_root_str, start_ref],
        &[],
    )
    .await;
    if rc != 0 {
        return Err(fail(409, format!("创建工作树失败：{msg}")));
    }
    if let Some(b) = &baseline {
        let key = baseline_key(&branch);
        let _ = git(&top, &["config", &key, b], &[]).await;
    }
    Ok(Worktree {
        path: wt_path,
        root: wt_root,
        branch,
        baseline,
    })
}

pub(crate) async fn integrate(main_workspace: &Path, wt: &Worktree) -> Integration {
    let (rc, top_raw) = git(main_workspace, &["rev-parse", "--show-toplevel"], &[]).await;
    if rc != 0 || top_raw.is_empty() {
        return Integration {
            status: "blocked",
            files: vec![],
            message: "主工作区不再是 Git 仓库".into(),
            committed: false,
        };
    }
    let top = PathBuf::from(&top_raw);
    if let Some(baseline) = &wt.baseline {
        let _ = git(&wt.root, &["add", "-A"], &[]).await;
        let (rc, diff) = git(&wt.root, &["diff", "--cached", "--name-only", baseline], &[]).await;
        if rc != 0 {
            return Integration {
                status: "blocked",
                files: vec![],
                message: "无法计算工作树改动".into(),
                committed: false,
            };
        }
        let changed: Vec<String> = diff
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        if changed.is_empty() {
            return Integration {
                status: "merged",
                files: vec![],
                message: "子工作流没有产生文件改动".into(),
                committed: false,
            };
        }
        let Ok(tmp) = tempfile::Builder::new().prefix("chatcoder-wf-patch-").tempdir() else {
            return Integration {
                status: "blocked",
                files: changed,
                message: "无法创建临时补丁目录".into(),
                committed: false,
            };
        };
        let patch_path = tmp.path().join("changes.patch");
        let patch_str = plain(&patch_path);
        let (rc, _) = git(
            &wt.root,
            &["diff", "--cached", "--binary", baseline, "--output", &patch_str],
            &[],
        )
        .await;
        if rc != 0 || !patch_path.is_file() {
            return Integration {
                status: "blocked",
                files: changed,
                message: "生成补丁失败".into(),
                committed: false,
            };
        }
        let (chk_rc, chk_msg) = git(&top, &["apply", "--check", "--3way", &patch_str], &[]).await;
        if chk_rc != 0 {
            return Integration {
                status: "conflict",
                files: changed,
                message: format!("补丁与主工作区存在冲突，未写入：{chk_msg}"),
                committed: false,
            };
        }
        let (app_rc, app_msg) = git(&top, &["apply", "--3way", &patch_str], &[]).await;
        if app_rc != 0 {
            return Integration {
                status: "conflict",
                files: changed,
                message: format!("应用补丁失败：{app_msg}"),
                committed: false,
            };
        }
        return Integration {
            status: "merged",
            files: changed,
            message: "已将工作树改动无损应用到主工作区（未自动提交）".into(),
            committed: false,
        };
    }

    // 无快照基线（干净 HEAD 起步）：工作树内提交，再尝试主工作区快进合并
    let (_, wt_status) = git(&wt.root, &["status", "--porcelain"], &[]).await;
    if !wt_status.is_empty() {
        let _ = git(&wt.root, &["add", "-A"], &[]).await;
        let ident = identity_args(&wt.root).await;
        let mut args = ident;
        args.extend(["commit", "-m", "chatcoder: 子工作流完成改动"]);
        let (c_rc, c_msg) = git(&wt.root, &args, &[]).await;
        if c_rc != 0 {
            return Integration {
                status: "blocked",
                files: vec![],
                message: format!("工作树提交失败：{c_msg}"),
                committed: false,
            };
        }
    }
    let (ff_rc, ff_msg) = git(&top, &["merge", "--ff-only", &wt.branch], &[]).await;
    if ff_rc != 0 {
        let (_, files_raw) = git(&wt.root, &["diff", "--name-only", "HEAD~1", "HEAD"], &[]).await;
        let files = files_raw
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        return Integration {
            status: "conflict",
            files,
            message: format!("主分支已分叉，无法快进合并：{ff_msg}"),
            committed: false,
        };
    }
    Integration {
        status: "merged",
        files: vec![],
        message: "已快进合并子工作流分支到主工作区".into(),
        committed: true,
    }
}

pub(crate) async fn remove(main_workspace: &Path, wt: &Worktree, delete_branch: bool) {
    let wt_str = plain(&wt.root);
    let _ = git(main_workspace, &["worktree", "remove", "--force", &wt_str], &[]).await;
    if delete_branch {
        let _ = git(main_workspace, &["branch", "-D", &wt.branch], &[]).await;
    }
}
