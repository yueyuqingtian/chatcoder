//! Injection harness. Invoked only by tools/bench-addon-merge.py.
//! Real storage errors and isolated Git adapter are inserted in a private test copy.
mod store {
    use axum::http::StatusCode;
    pub use serde_json::{Value as V, json};
    // INSERT_STORE_TYPES
}
mod git {
    use crate::store::*;
    use std::{
        path::{Path, PathBuf},
        process::Stdio,
        sync::atomic::{AtomicU64, Ordering},
        time::Duration,
    };
    use tokio::{io::AsyncReadExt, process::Command};
    // INSERT_ISOLATED_ADAPTER

    static ENTERED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    pub(crate) async fn worktree_indexed(
        root: &Path,
        args: &[&str],
        input: Option<&[u8]>,
        index: Option<&Path>,
        max: u64,
    ) -> Result<(i32, Vec<u8>)> {
        crate::checked_root(root);
        let case = root
            .parent()
            .unwrap()
            .file_name()
            .unwrap()
            .to_str()
            .unwrap();
        if args.first() == Some(&"add") && index.is_some() {
            if case == "edit-while-apply" {
                crate::write(root, "notes.txt", "editor\n");
            }
            if case == "cancel" {
                ENTERED.store(true, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(250)).await
            }
        }
        if args.first() == Some(&"update-ref") && case == "changed-source-head" {
            let src = root.parent().unwrap().join("side");
            crate::checked_root(&src);
            let value = raw(
                &src,
                &[
                    "-c",
                    "user.name=synthetic",
                    "-c",
                    "user.email=synthetic@local",
                    "commit",
                    "--allow-empty",
                    "-m",
                    "source moved",
                ],
                None,
                None,
                1 << 20,
            )
            .await?;
            assert_eq!(value.0, 0)
        }
        let answer = raw(root, args, input, index, max).await?;
        if args.first() == Some(&"update-ref") && case == "post-ref" && answer.0 == 0 {
            crate::write(root, "notes.txt", "editor\n");
        }
        Ok(answer)
    }
    pub(crate) fn entered() -> bool {
        ENTERED.load(Ordering::SeqCst)
    }
}
#[path = "addon_merge/addon_merge_publish.rs"]
mod publish;

use publish::Edit;
use std::{
    fs,
    path::{Path, PathBuf},
};
struct Fixture {
    base: PathBuf,
    main: PathBuf,
    side: PathBuf,
    head: String,
}
fn checked_root(root: &Path) {
    let base = std::env::var("CHATCODER_SYNTHETIC_MERGE").unwrap();
    let allowed = Path::new(&base);
    assert!(
        allowed
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("chatcoder-synth-merge-")
    );
    assert!(root.starts_with(allowed) && root != allowed);
    assert!(
        root.canonicalize()
            .unwrap()
            .starts_with(allowed.canonicalize().unwrap())
    );
}
async fn git_cmd(root: &Path, cmd: &[&str]) -> Vec<u8> {
    checked_root(root);
    let (code, data) = git::worktree_indexed(root, cmd, None, None, 2 << 20)
        .await
        .unwrap();
    assert_eq!(code, 0, "fixture command {}", cmd[0]);
    data
}
async fn txt(root: &Path, cmd: &[&str]) -> String {
    String::from_utf8(git_cmd(root, cmd).await)
        .unwrap()
        .trim()
        .to_string()
}
fn write(base: &Path, name: &str, text: &str) {
    checked_root(base);
    assert!(!name.contains("..") && !Path::new(name).is_absolute());
    let p = base.join(name);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap()
}
async fn setup(label: &str) -> Fixture {
    let base = PathBuf::from(std::env::var("CHATCODER_SYNTHETIC_MERGE").unwrap()).join(label);
    assert!(!base.exists());
    fs::create_dir(&base).unwrap();
    checked_root(&base);
    let main = base.join("main");
    let side = base.join("side");
    fs::create_dir(&main).unwrap();
    git_cmd(&main, &["init", "-q", "-b", "main"]).await;
    git_cmd(&main, &["config", "--local", "core.autocrlf", "false"]).await;
    write(&main, "keep.txt", "before\n");
    write(&main, "notes.txt", "base\n");
    write(&main, "gone.txt", "delete\n");
    git_cmd(&main, &["add", "--", "notes.txt", "keep.txt", "gone.txt"]).await;
    git_cmd(
        &main,
        &[
            "-c",
            "user.name=synthetic",
            "-c",
            "user.email=synthetic@local",
            "commit",
            "-qm",
            "fixture",
        ],
    )
    .await;
    let head = txt(&main, &["rev-parse", "HEAD"]).await;
    git_cmd(
        &main,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "side",
            side.to_str().unwrap(),
        ],
    )
    .await;
    write(&side, "notes.txt", "next\n");
    write(&side, "新建/plain.txt", "added\n");
    fs::remove_file(side.join("gone.txt")).unwrap();
    write(&main, "keep.txt", "staged\n");
    git_cmd(&main, &["add", "--", "keep.txt"]).await;
    write(&main, "keep.txt", "draft\n");
    Fixture {
        base,
        main,
        side,
        head,
    }
}
impl Fixture {
    fn edits(&self) -> Vec<Edit> {
        vec![
            Edit {
                name: "notes.txt".to_owned(),
                old: Some(b"base\n".to_vec()),
                incoming: Some(b"next\n".to_vec()),
                result: Some(b"next\n".to_vec()),
            },
            Edit {
                name: "新建/plain.txt".to_owned(),
                old: None,
                incoming: Some(b"added\n".to_vec()),
                result: Some(b"added\n".to_vec()),
            },
            Edit {
                name: "gone.txt".to_owned(),
                old: Some(b"delete\n".to_vec()),
                incoming: None,
                result: None,
            },
        ]
    }
    fn tx(&self) -> impl Future<Output = store::Result> + use<> {
        publish::apply(
            self.main.clone(),
            self.side.clone(),
            "main".into(),
            "side".into(),
            self.head.clone(),
            self.head.clone(),
            self.edits(),
            "merge fixture".into(),
        )
    }
    async fn preserved(&self) {
        assert_eq!(txt(&self.main, &["show", ":keep.txt"]).await, "staged");
        assert_eq!(txt(&self.main, &["show", "HEAD:keep.txt"]).await, "before");
        assert_eq!(fs::read(self.main.join("keep.txt")).unwrap(), b"draft\n");
        assert_eq!(
            txt(&self.main, &["diff", "--cached", "--name-only"]).await,
            "keep.txt"
        );
        assert_eq!(txt(&self.side, &["rev-parse", "HEAD"]).await, self.head);
        assert!(
            self.base
                .starts_with(std::env::var("CHATCODER_SYNTHETIC_MERGE").unwrap())
        );
    }
    async fn clean(&self) {
        self.preserved().await;
        assert_eq!(txt(&self.main, &["rev-parse", "HEAD"]).await, self.head);
        assert_eq!(fs::read(self.main.join("notes.txt")).unwrap(), b"base\n");
        assert_eq!(fs::read(self.main.join("gone.txt")).unwrap(), b"delete\n");
        assert!(!self.main.join("新建").exists());
        assert!(!self.main.join(".git/index.lock").exists());
    }
}
#[tokio::test]
async fn batch_keeps_unrelated_staging() {
    let f = setup("good").await;
    let out = f.tx().await.unwrap();
    assert_eq!(out["committed"], true);
    assert_eq!(out["written"].as_array().unwrap().len(), 3);
    assert_eq!(txt(&f.main, &["show", "HEAD:notes.txt"]).await, "next");
    assert_eq!(
        txt(&f.main, &["show", "HEAD:新建/plain.txt"]).await,
        "added"
    );
    assert_eq!(txt(&f.main, &["rev-parse", "HEAD^"]).await, f.head);
    assert!(!f.main.join("gone.txt").exists());
    assert!(!f.main.join(".git/index.lock").exists());
    f.preserved().await;
}
#[tokio::test]
async fn stale_source_and_occupied_index_are_not_overwritten() {
    let f = setup("old").await;
    write(&f.side, "notes.txt", "late\n");
    let err = f.tx().await.unwrap_err();
    assert!(err.0.as_u16() >= 400 && err.1.is_object());
    f.clean().await;
    write(&f.side, "notes.txt", "next\n");
    write(&f.main, ".git/index.lock", "busy");
    assert!(f.tx().await.is_err());
    assert_eq!(fs::read(f.main.join(".git/index.lock")).unwrap(), b"busy");
}
#[tokio::test]
async fn staging_failure_restores_every_path() {
    let f = setup("rollback").await;
    write(&f.main, ".git/info/exclude", "/新建/\n");
    assert!(f.tx().await.is_err());
    f.clean().await
}
#[tokio::test]
async fn non_regular_input_refused() {
    let f = setup("guard").await;
    fs::hard_link(f.side.join("notes.txt"), f.side.join("duplicate.txt")).unwrap();
    assert!(f.tx().await.is_err());
    f.clean().await;
    fs::remove_file(f.side.join("duplicate.txt")).unwrap();
    git_cmd(&f.main, &["config", "--local", "commit.gpgSign", "true"]).await;
    assert!(f.tx().await.is_err());
    f.clean().await;
}

fn recovery_dir(root: &Path) -> PathBuf {
    let entries = fs::read_dir(root.join(".git"))
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("chatcoder-merge-")
        })
        .collect::<Vec<_>>();
    assert_eq!(entries.len(), 1);
    entries[0].path()
}
#[tokio::test]
async fn concurrent_editor_is_preserved_and_backups_identified() {
    let f = setup("edit-while-apply").await;
    let err = f.tx().await.unwrap_err();
    assert_eq!(err.1["merge_state"], "recovery-required");
    assert_eq!(fs::read(f.main.join("notes.txt")).unwrap(), b"editor\n");
    assert_eq!(fs::read(f.main.join("gone.txt")).unwrap(), b"delete\n");
    assert!(!f.main.join("新建").exists());
    assert!(!f.main.join(".git/index.lock").exists());
    let journal = recovery_dir(&f.main);
    let plan: serde_json::Value =
        serde_json::from_slice(&fs::read(journal.join("plan.json")).unwrap()).unwrap();
    assert_eq!(plan["entries"][0]["name"], "notes.txt");
    assert_eq!(fs::read(journal.join("before-0")).unwrap(), b"base\n");
    assert_eq!(txt(&f.main, &["rev-parse", "HEAD"]).await, f.head);
    f.preserved().await;
}
#[tokio::test]
async fn confirmed_ref_then_editor_means_reconcile_not_rollback() {
    let f = setup("post-ref").await;
    let err = f.tx().await.unwrap_err();
    assert_eq!(err.1["merge_state"], "commit-uncertain");
    assert!(f.main.join(".git/index.lock").is_file());
    assert_eq!(fs::read(f.main.join("notes.txt")).unwrap(), b"editor\n");
    assert_eq!(
        fs::read(recovery_dir(&f.main).join("before-0")).unwrap(),
        b"base\n"
    );
    assert_eq!(txt(&f.main, &["rev-parse", "HEAD^"]).await, f.head);
}
#[tokio::test]
async fn source_cas_refuses_concurrent_commit() {
    let f = setup("changed-source-head").await;
    let err = f.tx().await.unwrap_err();
    assert_eq!(err.0, 409);
    assert_ne!(txt(&f.side, &["rev-parse", "HEAD"]).await, f.head);
    assert_eq!(txt(&f.main, &["rev-parse", "HEAD"]).await, f.head);
    assert_eq!(fs::read(f.main.join("notes.txt")).unwrap(), b"base\n");
    assert_eq!(fs::read(f.main.join("gone.txt")).unwrap(), b"delete\n");
    assert!(!f.main.join("新建").exists());
    assert!(!f.main.join(".git/index.lock").exists());
}
#[tokio::test]
async fn cancelling_http_waiter_still_finishes_one_transaction() {
    use tokio::time::{Duration, sleep, timeout};
    let f = setup("cancel").await;
    let waiting = tokio::spawn(f.tx());
    timeout(Duration::from_secs(20), async {
        while !git::entered() {
            sleep(Duration::from_millis(25)).await
        }
    })
    .await
    .unwrap();
    waiting.abort();
    assert_eq!(f.tx().await.unwrap_err().0, 503);
    timeout(Duration::from_secs(20), async {
        while f.main.join(".git/index.lock").exists() {
            sleep(Duration::from_millis(25)).await
        }
    })
    .await
    .unwrap();
    assert_eq!(txt(&f.main, &["show", "HEAD:notes.txt"]).await, "next");
    f.preserved().await;
}
#[tokio::test]
async fn can_apply_in_reverse_to_linked_worktree() {
    let f = setup("reverse").await;
    write(&f.side, "notes.txt", "base\n");
    write(&f.main, "notes.txt", "next\n");
    let result = publish::apply(
        f.side.clone(),
        f.main.clone(),
        "side".into(),
        "main".into(),
        f.head.clone(),
        f.head.clone(),
        vec![f.edits().remove(0)],
        "reverse".into(),
    )
    .await
    .unwrap();
    assert_eq!(result["committed"], true);
    assert_eq!(txt(&f.side, &["show", "HEAD:notes.txt"]).await, "next");
    assert_eq!(txt(&f.side, &["rev-parse", "HEAD^"]).await, f.head);
    assert_eq!(txt(&f.main, &["rev-parse", "HEAD"]).await, f.head);
}
#[tokio::test]
async fn normalized_paths_and_noop() {
    let f = setup("noop").await;
    let apply = |edits| {
        publish::apply(
            f.main.clone(),
            f.side.clone(),
            "main".into(),
            "side".into(),
            f.head.clone(),
            f.head.clone(),
            edits,
            "noop".into(),
        )
    };
    for (first, second) in [
        ("CAFÉ.txt", "cafe\u{301}.txt"),
        ("x.txt", "X.txt"),
        ("lib", "lib/path"),
        ("CON", "test"),
    ] {
        let mut edits = f.edits();
        edits[0].name = first.to_owned();
        edits[1].name = second.to_owned();
        assert_eq!(apply(edits).await.unwrap_err().0, 403);
    }
    let mut edit = f.edits().remove(0);
    edit.result.clone_from(&edit.old);
    let r = apply(vec![edit]).await.unwrap();
    assert_eq!(r["committed"], false);
    f.clean().await;
}

#[tokio::test]
async fn exactly_128_files_and_all_limits_checked() {
    let f = setup("batch-limit").await;
    let apply = |edits| {
        publish::apply(
            f.main.clone(),
            f.side.clone(),
            "main".into(),
            "side".into(),
            f.head.clone(),
            f.head.clone(),
            edits,
            "batch".into(),
        )
    };
    let entry = |name: String, text: &[u8]| Edit {
        name,
        old: None,
        incoming: Some(text.to_vec()),
        result: Some(text.to_vec()),
    };
    let too_many = (0..129)
        .map(|n| entry(format!("many/{n:03}.txt"), b"text"))
        .collect();
    assert_eq!(apply(too_many).await.unwrap_err().0, 413);
    let too_big = vec![entry("large.txt".into(), &vec![b'a'; 2 * 1024 * 1024 + 1])];
    assert_eq!(apply(too_big).await.unwrap_err().0, 413);
    let bytes = vec![b'z'; 2 * 1024 * 1024];
    let too_much = (0..9)
        .map(|n| entry(format!("capacity/{n}.txt"), &bytes))
        .collect();
    assert_eq!(apply(too_much).await.unwrap_err().0, 413);
    let too_long = (0..128)
        .map(|n| entry(format!("{}-{n}.txt", "a".repeat(100)), b"x"))
        .collect();
    assert_eq!(apply(too_long).await.unwrap_err().0, 413);
    let mut batch = vec![];
    for n in 0..128 {
        let name = format!("docs/file-{n:03}.txt");
        let text = format!("line-{n}\n");
        write(&f.side, &name, &text);
        batch.push(entry(name, text.as_bytes()));
    }
    let out = apply(batch).await.unwrap();
    assert_eq!(out["written"].as_array().unwrap().len(), 128);
    assert_eq!(
        txt(&f.main, &["show", "HEAD:docs/file-127.txt"]).await,
        "line-127"
    );
    f.preserved().await;
}
#[tokio::test]
async fn unsupported_mode_and_unfinished_index_do_not_change_worktree() {
    let f = setup("modes").await;
    git_cmd(&f.side, &["update-index", "--chmod=+x", "--", "notes.txt"]).await;
    assert!(f.tx().await.is_err());
    f.clean().await;
    git_cmd(&f.side, &["update-index", "--chmod=-x", "--", "notes.txt"]).await;
    write(&f.main, ".git/MERGE_HEAD", &f.head);
    assert!(f.tx().await.is_err());
    assert!(!f.main.join(".git/index.lock").exists());
    assert_eq!(fs::read(f.main.join("notes.txt")).unwrap(), b"base\n");
}
