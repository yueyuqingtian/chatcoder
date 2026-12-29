//! plan-core4-1228：整包预览会被截断，单文件始终从贮藏对象读取，避免误读工作区或变化后的索引。
use crate::{git::run, input::Input, store::*};
use std::path::Path;

pub(super) struct Pinned {
    pub sha: String,
    base: String,
    untracked: Option<String>,
}

pub(super) async fn pin(root: &Path, reference: &str, i: &Input) -> Result<Option<Pinned>> {
    let Some(expected) = i.query.get("sha") else {
        return Ok(None);
    };
    let revs = run(root, &["rev-list", "-1", "--parents", reference, "--"]).await?;
    let ids: Vec<&str> = revs.split_ascii_whitespace().collect();
    if !(3..=4).contains(&ids.len()) || ids[0] != expected {
        return Err(fail(409, "贮藏顺序已变化，请刷新后重试。"));
    }
    Ok(Some(Pinned {
        sha: ids[0].into(),
        base: ids[1].into(),
        untracked: ids.get(3).map(|s| s.to_string()),
    }))
}

pub(super) async fn file(root: &Path, pin: &Pinned, path: &str) -> Result {
    if path.is_empty() || super::name(path)? != path.trim() {
        return Err(fail(422, "请选择贮藏中的文件"));
    }
    let mut text = run(
        root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "-U3",
            &pin.base,
            &pin.sha,
            "--",
            path,
        ],
    )
    .await?;
    if text.is_empty() {
        if let Some(extra) = &pin.untracked {
            text = run(
                root,
                &[
                    "show",
                    "--root",
                    "--format=",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--no-renames",
                    "-U3",
                    extra,
                    "--",
                    path,
                ],
            )
            .await?;
        }
    }
    if text.is_empty()
        || text
            .lines()
            .filter(|l| l.starts_with("diff --git "))
            .count()
            != 1
    {
        return Err(fail(404, "无法定位该贮藏文件的差异，请刷新后重试。"));
    }
    let binary = text.lines().any(|l| l.starts_with("Binary files "));
    if binary {
        text.clear();
    }
    let truncated = text.len() > 400_000;
    text.truncate(text.floor_char_boundary(400_000));
    Ok(json!({"path":path,"text":text,"binary":binary,"new":false,"truncated":truncated}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, process::Command};
    #[tokio::test]
    async fn reads_pinned_tracked_and_untracked_without_directory_or_stale_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let git = |args: &[&str]| {
            let output = Command::new("git")
                .current_dir(root)
                .env("GIT_CONFIG_GLOBAL", root.join("unused"))
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .args([
                    "-c",
                    "core.hooksPath=unused",
                    "-c",
                    "user.name=fixture",
                    "-c",
                    "user.email=test@example.invalid",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{:?}", output.stderr);
            String::from_utf8(output.stdout).unwrap().trim().to_owned()
        };
        git(&["init", "-q"]);
        fs::write(root.join("a.txt"), "first\n").unwrap();
        git(&["add", "a.txt"]);
        git(&["commit", "-qm", "start"]);
        fs::write(root.join("a.txt"), "second\n").unwrap();
        fs::write(root.join("未跟踪 [1].txt"), "第三行\n").unwrap();
        fs::write(root.join("other.dat"), [0, 1, 0, 2]).unwrap();
        git(&["stash", "push", "-qu", "-m", "draft"]);
        let sha = git(&["rev-parse", "stash@{0}"]);
        let mut i = Input {
            route: "/api/git/stash/show",
            method: "GET".into(),
            ids: Default::default(),
            query: [
                ("sha".to_owned(), sha),
                ("files_only".to_owned(), "true".to_owned()),
            ]
            .into(),
            body: V::Null,
        };
        let inspect = super::super::inspect;
        let list = inspect(root, &i).await.unwrap();
        assert_eq!(list["patch"], "");
        assert_eq!(list["files"].as_array().unwrap().len(), 3);
        i.query.remove("files_only");
        let all = inspect(root, &i).await.unwrap();
        assert!(all["patch"].as_str().unwrap().contains("第三行"));
        for (path, expected) in [("a.txt", "+second"), ("未跟踪 [1].txt", "+第三行")] {
            i.query.insert("path".into(), path.into());
            let f = inspect(root, &i).await.unwrap();
            assert_eq!(f["path"], path);
            let text = f["text"].as_str().unwrap();
            assert!(text.contains(expected));
            assert_eq!(text.matches("diff --git ").count(), 1);
        }
        i.query.insert("path".into(), "other.dat".into());
        assert_eq!(inspect(root, &i).await.unwrap()["binary"], true);
        i.query.insert("path".into(), "../a.txt".into());
        assert!(inspect(root, &i).await.is_err());
        fs::write(root.join("a.txt"), "third\n").unwrap();
        git(&["stash", "push", "-q"]);
        i.query.insert("path".into(), "a.txt".into());
        assert_eq!(inspect(root, &i).await.unwrap_err().0.as_u16(), 409);
    }
}
