//! 本地 Git 查询。限制子进程生命周期、并发和输出上限，不占用数据库连接。
use crate::history;
use crate::{
    files::{inside, relative, required},
    input::Input,
    store::*,
};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command};
const NOT_REPO: &str = "当前项目不是 Git 仓库（可在终端执行 git init 后再使用）";
const CAP: u64 = 16 * 1024 * 1024;
static LIMIT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
#[path = "git_pair.rs"]
mod pair;
#[path = "git_status.rs"]
mod status_mod;
pub(crate) use pair::metadata_then_objects;
pub(crate) use status_mod::{scan, status};

enum Payload<'a> {
    Plain(Option<&'a [u8]>),
    Delayed(tokio::sync::oneshot::Receiver<Vec<u8>>),
}

use std::sync::atomic::{AtomicU64, Ordering};
static STARTS: AtomicU64 = AtomicU64::new(0);
pub fn diagnostics() -> V {
    json!({"process_starts":STARTS.load(Ordering::Relaxed)})
}

pub(crate) fn git_program() -> Result<&'static Path> {
    if let Some(pinned) = crate::desktop_git::current() {
        return pinned;
    }

    static GIT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    Ok(GIT.get_or_init(|| {
        let exe = if cfg!(windows) { "git.exe" } else { "git" };
        std::env::var_os("PATH")
            .and_then(|paths| {
                std::env::split_paths(&paths)
                    .filter(|p| p.is_absolute())
                    .map(|p| p.join(exe))
                    .find(|p| p.is_file())
            })
            .unwrap_or_else(|| PathBuf::from(exe))
    }))
}
pub(crate) async fn run(root: &Path, args: &[&str]) -> Result<String> {
    exec(root, args, None).await
}
pub(crate) async fn exec(root: &Path, args: &[&str], input: Option<&[u8]>) -> Result<String> {
    let bytes = bounded(root, args, input, CAP).await?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}
pub(crate) async fn bounded(
    root: &Path,
    args: &[&str],
    input: Option<&[u8]>,
    max: u64,
) -> Result<Vec<u8>> {
    let (code, data) = capture(root, args, input, max).await?;
    if code != 0 {
        return Err(fail(400, "Git 查询失败"));
    }
    Ok(data)
}
// merge-file 的 1..=127 代表冲突数量，不能把第 2 个冲突误当成无冲突。
pub(crate) async fn merge_text(scratch: &Path) -> Result<(i32, Vec<u8>)> {
    let pair = capture(
        scratch,
        &[
            "merge-file",
            "--diff3",
            "-p",
            "-L",
            "主工作区(ours)",
            "-L",
            "base",
            "-L",
            "工作树(theirs)",
            "ours",
            "base",
            "theirs",
        ],
        None,
        2 * 1024 * 1024,
    )
    .await?;
    if !(0..=127).contains(&pair.0) {
        return Err(fail(409, "本机 Git 无法合并此文件，请手动比较"));
    }
    Ok(pair)
}
pub(crate) async fn worktree_local(root: &Path, args: &[&str]) -> Result<(i32, String)> {
    let (code, data) = worktree_indexed(root, args, None, None, 2 * 1024 * 1024).await?;
    let value = String::from_utf8(data).map_err(|_| fail(409, "仅支持 UTF-8 仓库元数据"))?;
    Ok((code, value))
}
pub(crate) async fn worktree_indexed(
    root: &Path,
    args: &[&str],
    input: Option<&[u8]>,
    index: Option<&Path>,
    max: u64,
) -> Result<(i32, Vec<u8>)> {
    if index.is_some_and(|p| !p.is_absolute() || p.parent().is_none())
        || input.is_some_and(|s| s.len() > CAP as usize)
    {
        return Err(fail(409, "合并索引或输入不符合工作树约束"));
    }
    capture_mode(root, args, input, max, true, index).await
}
async fn capture(
    root: &Path,
    args: &[&str],
    input: Option<&[u8]>,
    max: u64,
) -> Result<(i32, Vec<u8>)> {
    capture_mode(root, args, input, max, false, None).await
}
async fn capture_mode(
    root: &Path,
    args: &[&str],
    input: Option<&[u8]>,
    max: u64,
    isolated: bool,
    index: Option<&Path>,
) -> Result<(i32, Vec<u8>)> {
    // 多仓库查询和多个窗口共用同一上限；取消时 permit 随子进程句柄释放。
    let permit = LIMIT
        .acquire()
        .await
        .map_err(|_| fail(503, "Git 操作已结束"))?;
    capture_reserved(
        root,
        args,
        Payload::Plain(input),
        max,
        isolated,
        index,
        &permit,
    )
    .await
}
async fn capture_reserved(
    root: &Path,
    args: &[&str],
    input: Payload<'_>,
    max: u64,
    isolated: bool,
    index: Option<&Path>,
    _permit: &tokio::sync::SemaphorePermit<'_>,
) -> Result<(i32, Vec<u8>)> {
    let max = max.min(CAP);
    let exe = git_program()?;
    let mut cmd = Command::new(exe);
    cmd.env_remove("CHATCODER_DESKTOP_TOKEN")
        .env_remove("CHATCODER_DESKTOP_GIT")
        .env_remove("CHATCODER_DESKTOP_GIT_SHA256");
    if isolated {
        if !exe.is_absolute() {
            return Err(fail(503, "找不到本机 Git"));
        }
        cmd.env_clear();
        if let Some(p) = index {
            cmd.env("GIT_INDEX_FILE", p);
        }
        for k in [
            "PATH",
            "PATHEXT",
            "SYSTEMROOT",
            "SYSTEMDRIVE",
            "WINDIR",
            "TEMP",
            "TMP",
            "TMPDIR",
            "PROGRAMFILES",
            "PROGRAMFILES(X86)",
        ] {
            if let Some(v) = std::env::var_os(k) {
                cmd.env(k, v);
            }
        }
        cmd.env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.symlinks=false",
            "-c",
            "maintenance.auto=false",
            "-c",
            "gc.auto=0",
            "-c",
            "submodule.recurse=false",
            "-c",
            "protocol.allow=never",
            "-c",
            "branch.autoSetupMerge=false",
        ]);
    }
    // check-ignore 不支持 literal magic，仅对固定命令、已校验的库内相对目录例外。
    if !isolated || args.first() != Some(&"check-ignore") {
        cmd.arg("--literal-pathspecs");
    }
    crate::git_state::apply_safe_directory(&mut cmd, root);
    cmd.current_dir(root)
        .args([
            "--no-pager",
            "--no-optional-locks",
            "-c",
            "core.quotepath=off",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "color.ui=never",
        ])
        .args(args);
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .stdin(if !matches!(&input, Payload::Plain(None)) {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd.spawn().map_err(|_| fail(400, "无法启动本机 Git"))?;
    STARTS.fetch_add(1, Ordering::Relaxed);
    let mut output = child
        .stdout
        .take()
        .ok_or_else(|| fail(500, "Git 输出不可用"))?
        .take(max + 1);
    let mut bytes = vec![];
    let operation = async {
        let send = async {
            use tokio::io::AsyncWriteExt;
            let owned;
            let bytes = match input {
                Payload::Plain(value) => value,
                Payload::Delayed(rx) => {
                    owned = rx.await.map_err(|_| fail(400, "Git 请求已取消"))?;
                    Some(owned.as_slice())
                }
            };
            if let Some(data) = bytes {
                child
                    .stdin
                    .take()
                    .ok_or_else(|| fail(400, "Git 输入不可用"))?
                    .write_all(data)
                    .await
                    .map_err(|_| fail(400, "写入 Git 输入失败"))?;
            }
            Ok::<_, Fault>(())
        };
        let receive = async {
            output
                .read_to_end(&mut bytes)
                .await
                .map_err(|_| fail(400, "读取 Git 输出失败"))
        };
        tokio::try_join!(send, receive)?;
        if bytes.len() > max as usize {
            return Err(fail(413, "Git 数据量过大，请缩小查询范围"));
        }
        let status = child.wait().await.map_err(|_| fail(400, "Git 状态异常"))?;
        Ok::<_, Fault>((status.code().unwrap_or(-1), bytes))
    };
    tokio::time::timeout(Duration::from_secs(30), operation)
        .await
        .map_err(|_| fail(504, "Git 查询超时"))?
}
pub(crate) async fn top(root: &Path) -> Result<PathBuf> {
    if root.join(".git").exists() {
        return Ok(root.to_owned());
    }
    let out = run(root, &["rev-parse", "--show-toplevel"])
        .await
        .map_err(|_| fail(400, NOT_REPO))?;
    let p = PathBuf::from(out.trim());
    p.canonicalize().map_err(|_| fail(400, NOT_REPO))
}

pub async fn handle(root: PathBuf, i: &Input) -> Result {
    let Ok(root) = root.canonicalize() else {
        return Err(fail(400, "项目目录不存在"));
    };
    let action = i.route.rsplit('/').next().unwrap_or_default();
    if matches!(
        action,
        "repos" | "status-all" | "diff-stat" | "repo-candidates"
    ) {
        let resolved = status_mod::discover(root.clone(), action).await?;
        return match action {
            "status-all" => status_mod::aggregate(&root, &resolved),
            "diff-stat" => status_mod::stats(resolved).await,
            _ => Ok(V::Array(
                resolved
                    .into_iter()
                    .map(|(rel, p, st)| status_mod::summary(&p, &rel, &st, action == "repo-candidates"))
                    .collect(),
            )),
        };
    }
    let repo = if let Some(name) = i
        .query
        .get("repo")
        .map(|s| s.trim().trim_matches('/'))
        .filter(|s| !s.is_empty() && *s != ".")
    {
        let path = inside(&root, name)?;
        if !path.join(".git").exists() {
            return Err(fail(400, format!("仓库不存在：{name}")));
        }
        path
    } else {
        top(&root).await?
    };
    if i.method == "POST" || i.route == "/api/git/stash/show" {
        if !repo.starts_with(&root) {
            return Err(fail(403, "目标不属于当前项目"));
        }
        return crate::git_edits::handle(repo, i).await;
    }
    match action {
        "status" => status(&repo, false).await,
        "diff" => {
            relative(required(i, "path")?)?;
            history::diff(&repo, i).await
        }
        _ => history::handle(&repo, i).await,
    }
}
