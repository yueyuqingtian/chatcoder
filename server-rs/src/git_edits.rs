//! 本地版本操作。只接受预定义命令；同一服务内串行写，Git 运行时不占数据库连接。
//! 远程同步、认证与网络不走此入口。路径只作字面参数，补丁/提交说明经 stdin。
use crate::{
    files,
    git::{exec, run, status},
    input::{Input, invalid},
    store::*,
};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::Semaphore;
fn name(s: &str) -> Result<String> {
    let value = s.trim().replace('\\', "/");
    let illegal = || fail(400, format!("非法路径：{s}"));
    if value.len() > 1000
        || files::relative(&value).is_err()
        || value.split('/').any(|p| p.eq_ignore_ascii_case(".git"))
    {
        return Err(illegal());
    }
    Ok(value)
}
fn paths(i: &Input, key: &str) -> Result<Vec<String>> {
    let Some(value) = i.body.get(key) else {
        return Ok(vec![]);
    };
    if value.is_null() && i.route.ends_with("stash/push") {
        return Ok(vec![]);
    }
    let paths = value
        .as_array()
        .ok_or_else(|| invalid("body", key, "list_type", value.clone()))?;
    if paths.len() > 500 {
        return Err(fail(422, "所选路径太多"));
    }
    paths
        .iter()
        .map(|v| name(v.as_str().ok_or_else(|| fail(422, "路径类型不正确"))?))
        .collect()
}
async fn with_files(root: &Path, args: &[&str], files: &[String]) -> Result<String> {
    if files.is_empty() {
        return Err(fail(400, "请先选择文件"));
    }
    let mut cmd = args.to_vec();
    cmd.push("--");
    cmd.extend(files.iter().map(String::as_str));
    run(root, &cmd).await
}
async fn head(root: &Path) -> bool {
    run(root, &["rev-parse", "--verify", "-q", "HEAD"])
        .await
        .is_ok()
}
fn names(state: &V, key: &str) -> Vec<String> {
    state[key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| r["path"].as_str().map(str::to_string))
        .collect()
}
async fn discard(root: &Path, i: &Input, files: Vec<String>) -> Result {
    if files.is_empty() {
        return Err(fail(400, "请先选择文件"));
    }
    let fresh = paths(i, "untracked")?.into_iter().collect::<HashSet<_>>();
    let prior = status(root, false).await?;
    let untracked = names(&prior, "untracked");
    if fresh
        .iter()
        .any(|f| !untracked.contains(f) || !files.contains(f))
    {
        return Err(fail(409, "未跟踪路径已变化，请刷新后重试"));
    }
    let preserve = i.boolean("preserve_index")?.unwrap_or(false);
    let (new, tracked): (Vec<_>, Vec<_>) = files.into_iter().partition(|f| fresh.contains(f));
    for name in &new {
        let p = files::inside(root, name)?;
        if !p.is_file() {
            return Err(fail(409, "仅允许逐文件放弃未跟踪内容"));
        }
    }
    if !tracked.is_empty() {
        if preserve {
            with_files(root, &["restore", "--worktree"], &tracked).await?;
        } else if head(root).await {
            with_files(
                root,
                &["restore", "--staged", "--worktree", "--source=HEAD"],
                &tracked,
            )
            .await?;
        } else {
            with_files(root, &["rm", "--quiet"], &tracked).await?;
        }
    }
    if !new.is_empty() {
        // 未跟踪目录不递归；Git 自身拒绝嵌套仓库和忽略项。
        with_files(root, &["clean", "-f"], &new).await?;
    }
    Ok(json!({"ok":true}))
}
async fn staged(root: &Path, i: &Input, action: &str) -> Result {
    let files = paths(i, "paths")?;
    match action {
        "stage" => {
            with_files(root, &["add", "-A"], &files).await?;
        }
        "unstage" => {
            let args: &[&str] = if head(root).await {
                &["reset", "-q", "HEAD"]
            } else {
                &["rm", "-r", "--cached", "-f", "-q"]
            };
            with_files(root, args, &files).await?;
        }
        "discard" => return discard(root, i, files).await,
        "stage-hunk" | "unstage-hunk" => {
            let mut patch = i.required("patch")?.to_owned();
            if patch.trim().is_empty() {
                return Err(fail(400, "补丁内容不能为空"));
            }
            if !patch.ends_with('\n') {
                patch.push('\n')
            }
            if patch.len() > 200 * 1024 {
                return Err(fail(400, "补丁内容过大，请改用整文件暂存"));
            }
            let mut args = vec!["apply", "--cached", "--unidiff-zero"];
            if action == "unstage-hunk" {
                args.push("--reverse")
            }
            exec(root, &args, Some(patch.as_bytes())).await?;
        }
        _ => return Err(fail(404, "未知暂存操作")),
    }
    Ok(json!({"ok":true}))
}
async fn commit(root: &Path, i: &Input) -> Result {
    let text = i.text("message")?.unwrap_or("").trim();
    let amend = i.boolean("amend")?.unwrap_or(false);
    if text.chars().count() > 20_000 {
        return Err(fail(422, "提交信息过长"));
    }
    if text.is_empty() && !amend {
        return Err(fail(400, "提交信息不能为空"));
    }
    if !amend && run(root, &["diff", "--cached", "--quiet"]).await.is_ok() {
        return Err(fail(400, "没有已暂存的改动，请先暂存要提交的文件"));
    }
    if text.is_empty() {
        run(root, &["commit", "--amend", "--no-edit"]).await?;
    } else {
        let mut args = vec!["commit", "-F", "-"];
        if amend {
            args.push("--amend")
        }
        exec(root, &args, Some(text.as_bytes())).await?;
    }
    Ok(json!({"ok":true,"sha":run(root,&["rev-parse","--short","HEAD"]).await?.trim()}))
}
async fn soft(root: &Path) -> Result {
    if !head(root).await {
        return Err(fail(400, "当前仓库尚无任何提交，无法撤销"));
    }
    if run(root, &["rev-parse", "--verify", "-q", "HEAD~1"])
        .await
        .is_err()
    {
        return Err(fail(400, "当前为首次提交，无法撤销"));
    }
    let previous = run(root, &["rev-parse", "--short", "HEAD"]).await?;
    let message = run(root, &["log", "-1", "--pretty=%B"]).await?;
    run(root, &["reset", "--soft", "HEAD~1"]).await?;
    Ok(json!({"ok":true,"previous_sha":previous.trim(),"message":message.trim_matches('\n')}))
}
#[path = "git_stash_read.rs"]
mod stash_read;
async fn inspect(root: &Path, i: &Input) -> Result {
    let n = i.inclusive("index", 0, i64::MAX)?.unwrap_or_default();
    let reference = format!("stash@{{{n}}}");
    let pinned = stash_read::pin(root, &reference, i).await?;
    if let Some(path) = i.query.get("path") {
        let sha = pinned.as_ref().ok_or_else(|| fail(422, "请选择具体贮藏"))?;
        return stash_read::file(root, sha, path).await;
    }
    let revision = pinned.as_ref().map(|p| p.sha.as_str()).unwrap_or(&reference);
    let show = async |mode: &str, names: bool| {
        let mut args = vec![
            "stash",
            "show",
            mode,
            "--include-untracked",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
        ];
        if names {
            args.push("--no-renames")
        }
        args.push(revision);
        run(root, &args).await
    };
    let render = async {
        if i.flag("files_only")? {
            return Ok((String::new(), String::new()));
        }
        let pair = run(
            root,
            &[
                "stash",
                "show",
                "--stat",
                "--patch",
                "--include-untracked",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                revision,
            ],
        )
        .await;
        match pair {
            Ok(raw) => {
                if let Some(pos) = raw.find("\n\ndiff --git ") {
                    let (stat, patch) = raw.split_at(pos + 2);
                    if !stat.contains("\x1b[") && !patch.contains("\x1b[") {
                        return Ok((stat.to_owned(), patch.to_owned()));
                    }
                }
            }
            Err(e) if !matches!(e.0.as_u16(), 400 | 413) => return Err(e),
            Err(_) => {}
        }
        tokio::try_join!(show("--stat", false), show("--patch", false))
    };
    let stats = async {
        let pair = run(
            root,
            &[
                "stash",
                "show",
                "--raw",
                "--numstat",
                "--no-renames",
                "--include-untracked",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                revision,
            ],
        )
        .await;
        match pair {
            Ok(raw) => {
                if let Some(data) = crate::history::detail::combined(&raw) {
                    return Ok(data);
                }
            }
            Err(e) if !matches!(e.0.as_u16(), 400 | 413) => return Err(e),
            Err(_) => {}
        }
        let (names, counts) =
            tokio::try_join!(show("--name-status", true), show("--numstat", true))?;
        Ok(crate::history::detail::split(&names, &counts))
    };
    let ((stat, patch), data) = tokio::try_join!(render, stats)?;
    let mut chars = patch.chars();
    let patch = chars.by_ref().take(250_000).collect::<String>();
    Ok(
        json!({"ref":reference,"index":n,"stat":stat.trim(),"patch":patch,
      "truncated":chars.next().is_some(),"files":data.files,
      "additions":data.additions,"deletions":data.deletions}),
    )
}
async fn stash(root: &Path, i: &Input, action: &str) -> Result {
    if action == "show" {
        return inspect(root, i).await;
    }
    if action == "push" {
        let st = status(root, false).await?;
        if st["clean"] == true {
            return Err(fail(400, "当前没有可贮藏的改动"));
        }
        let include = i.boolean("include_untracked")?.unwrap_or(true);
        if !include
            && ["staged", "unstaged", "conflicts"]
                .iter()
                .all(|k| names(&st, k).is_empty())
        {
            return Err(fail(400, "当前没有可贮藏的已跟踪改动"));
        }
        if !head(root).await {
            return Err(fail(400, "当前仓库尚无任何提交，无法创建贮藏"));
        }
        let mut args = vec!["stash", "push"];
        if include {
            args.push("-u")
        }
        let msg = i.text("message")?.unwrap_or("").trim();
        if !msg.is_empty() {
            args.extend(["-m", msg])
        }
        let files = paths(i, "paths")?;
        let out = if files.is_empty() {
            run(root, &args).await?
        } else {
            with_files(root, &args, &files).await?
        };
        if out.contains("No local changes to save") {
            return Err(fail(400, "当前没有可贮藏的改动"));
        }
        return Ok(
            json!({"ok":true,"output":if out.trim().is_empty(){"已创建贮藏"}else{out.trim()}}),
        );
    }
    let index = i.number("index")?.unwrap_or(0);
    if index < 0 {
        return Err(fail(422, "贮藏索引无效"));
    }
    let reference = format!("stash@{{{index}}}");
    let out = run(root, &["stash", action, &reference]).await;
    if action == "drop" {
        return Ok(json!({"ok":true,"output":out?.trim()}));
    }
    let after = status(root, false).await?;
    let conflicts = names(&after, "conflicts");
    let output = match out {
        Ok(msg) => msg,
        Err(_) if !conflicts.is_empty() => "恢复贮藏存在冲突".to_owned(),
        Err(e) => return Err(e),
    };
    Ok(
        json!({"ok":true,"output":output.trim(),"conflict":!conflicts.is_empty(),"conflicts":conflicts,"state":after["state"]}),
    )
}
fn ref_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 200
        && !s.starts_with('-')
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._/-".contains(&c))
}
async fn branch(root: &Path, i: &Input) -> Result {
    let action = i.required("action")?;
    let name = i.required("name")?.trim();
    if !ref_name(name) {
        return Err(fail(400, "分支名格式不正确"));
    }
    let base = i.text("base")?;
    if base.is_some_and(|b| !ref_name(b)) {
        return Err(fail(400, "基于的分支或提交格式不正确"));
    }
    if action == "create" {
        let mut args = vec!["checkout", "-b", name];
        args.extend(base);
        let out = run(root, &args).await?;
        let output = if out.trim().is_empty() {
            format!("已创建并切换到 {name}")
        } else {
            out.trim().to_owned()
        };
        return Ok(json!({"ok":true,"switched":true,"created":true,"output":output}));
    }
    let before = status(root, false).await?;
    if action == "delete" {
        if before["branch"] == name {
            return Err(fail(400, "不能删除当前分支，请先切换到其他分支"));
        }
        let flag = if i.boolean("force")?.unwrap_or(false) {
            "-D"
        } else {
            "-d"
        };
        let out = run(root, &["branch", flag, name]).await?;
        return Ok(json!({"ok":true,"deleted":true,"output":out.trim()}));
    }
    if action != "checkout" {
        return Err(fail(422, "未知分支操作"));
    }
    let dirty = i.text("on_dirty")?;
    let stashed = before["clean"] == false && dirty == Some("stash");
    if before["clean"] == false && dirty == Some("discard") {
        return Err(fail(409, "请先在文件列表明确处理待放弃的改动"));
    }
    let local = if let Some((_, local)) = name.split_once('/')
        && run(
            root,
            &[
                "show-ref",
                "--verify",
                "-q",
                &format!("refs/remotes/{name}"),
            ],
        )
        .await
        .is_ok()
    {
        Some(local)
    } else {
        None
    };
    let args = if let Some(local) = local {
        if !ref_name(local) {
            return Err(fail(400, "分支名格式不正确"));
        }
        if run(
            root,
            &["show-ref", "--verify", "-q", &format!("refs/heads/{local}")],
        )
        .await
        .is_ok()
        {
            vec!["switch", local]
        } else {
            vec!["switch", "--track", name]
        }
    } else {
        vec!["switch", name]
    };
    let stash_id = async || {
        run(root, &["rev-parse", "--verify", "-q", "refs/stash"])
            .await
            .ok()
    };
    let mine = if stashed {
        let old = stash_id().await;
        run(
            root,
            &["stash", "push", "-u", "-m", "chatcoder: 切换分支前自动暂存"],
        )
        .await?;
        let next = stash_id().await;
        if old == next || next.is_none() {
            return Err(fail(409, "未创建新的贮藏，已取消分支切换"));
        }
        next
    } else {
        None
    };
    let result = run(root, &args).await;
    let restored = if stashed {
        stash_id().await == mine && run(root, &["stash", "pop"]).await.is_ok()
    } else {
        true
    };
    let after = status(root, false).await?;
    let out = match result {
        Ok(msg) => msg,
        Err(_) if before["clean"] == false => {
            let files = ["staged", "unstaged", "untracked"]
                .iter()
                .flat_map(|k| names(&after, k))
                .collect::<Vec<_>>();
            return Ok(
                json!({"ok":true,"switched":false,"reason":"dirty","files":files,"output":"未切换分支，请核对本地改动和分支名称"}),
            );
        }
        Err(e) => return Err(e),
    };
    let conflicts = names(&after, "conflicts");
    let output = if !restored {
        "已切换分支，但暂存的改动未能自动恢复。".into()
    } else if out.trim().is_empty() {
        format!("已切换到 {name}")
    } else {
        out.trim().to_owned()
    };
    Ok(
        json!({"ok":true,"switched":true,"stashed":stashed,"conflict":!conflicts.is_empty(),"conflicts":conflicts,"state":after["state"],"output":output}),
    )
}
pub async fn handle(root: PathBuf, i: &Input) -> Result {
    static WRITER: Semaphore = Semaphore::const_new(1);
    let _slot = tokio::time::timeout(Duration::from_millis(1500), WRITER.acquire())
        .await
        .map_err(|_| fail(503, "版本操作繁忙"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
    let action = i.route.rsplit('/').next().unwrap_or_default();
    if i.route.starts_with("/api/git/stash/") {
        return stash(&root, i, action).await;
    }
    match action {
        "branch" => branch(&root, i).await,
        "commit" => commit(&root, i).await,
        "reset-soft" => soft(&root).await,
        "resolve" => {
            let path = name(i.required("path")?)?;
            let side = match i.required("side")? {
                "ours" => "--ours",
                "theirs" => "--theirs",
                _ => return Err(fail(422, "未知冲突处理方向")),
            };
            run(&root, &["checkout", side, "--", &path]).await?;
            run(&root, &["add", "--", &path]).await?;
            Ok(json!({"ok":true}))
        }
        "abort" => {
            if run(&root, &["rev-parse", "--verify", "-q", "MERGE_HEAD"])
                .await
                .is_err()
            {
                return Err(fail(400, "当前没有进行中的合并"));
            }
            run(&root, &["merge", "--abort"]).await?;
            Ok(json!({"ok":true}))
        }
        _ => staged(&root, i, action).await,
    }
}
