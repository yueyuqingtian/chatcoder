//! linked worktree 的状态标记属于私有 Git 目录。仅解析小型双向链接，不依赖 mtime，不读取提交内容。
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};
pub(super) fn pointer(path: &Path, prefix: &str) -> Option<PathBuf> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > 32 * 1024 {
        return None;
    }
    let mut raw = String::new();
    fs::File::open(path)
        .ok()?
        .take(32769)
        .read_to_string(&mut raw)
        .ok()?;
    if raw.len() > 32768 {
        return None;
    }
    let text = raw.strip_prefix(prefix)?.trim_end_matches(['\n', '\r']);
    if text.is_empty()
        || text.contains(['\n', '\r', '\0'])
        || text.starts_with("//")
        || text.starts_with(r"\\")
    {
        return None;
    }
    let target = Path::new(text);
    if target.is_absolute() {
        target.canonicalize().ok()
    } else {
        path.parent()?.join(target).canonicalize().ok()
    }
}
fn meta(root: &Path) -> Option<PathBuf> {
    let git = root.join(".git");
    let info = fs::symlink_metadata(&git).ok()?;
    if info.is_dir() {
        return Some(git);
    }
    let private = pointer(&git, "gitdir: ")?;
    if private.parent()?.file_name()? != "worktrees" {
        return None;
    }
    let source = pointer(&private.join("gitdir"), "")?;
    if source != git.canonicalize().ok()? {
        return None;
    }
    Some(private)
}
pub fn activity(root: &Path) -> &'static str {
    let Some(directory) = meta(root) else {
        return "normal";
    };
    if directory.join("MERGE_HEAD").is_file() {
        "merging"
    } else if directory.join("rebase-merge").is_dir() || directory.join("rebase-apply").is_dir() {
        "rebasing"
    } else {
        "normal"
    }
}
pub fn direct_dir(entry: &fs::DirEntry) -> bool {
    if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // DirEntry 由 FindFirstFile 取得属性；检查目录联接点时不必为每个普通目录单独打开句柄。
        entry
            .metadata()
            .is_ok_and(|m| m.file_attributes() & 0x400 == 0)
    }
    #[cfg(not(windows))]
    {
        true
    }
}
pub(crate) fn safe_directories(root: &Path) -> Vec<String> {
    // plan-fix24-10：桌面隔离环境将 HOME/USERPROFILE 指向空白目录，读不到用户 ~/.gitconfig 的 safe.directory；
    // 仅对宿主已校验的工作区及其最近含 .git 的祖先目录（含 linked worktree 主仓库）注入 safe.directory，
    // 修复 Windows 跨用户 SID 仓库报 dubious ownership (exit 128) 被吞成空列表的问题。
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    let mut push = |p: &Path| {
        let norm = crate::files::display(p);
        if seen.insert(norm.clone()) {
            out.push(norm);
        }
    };
    for dir in root.ancestors() {
        let dot = dir.join(".git");
        if dot.exists() {
            push(dir);
            if dot.is_file()
                && let Some(gitdir) = pointer(&dot, "gitdir: ")
                && let Some(common) = gitdir.parent().and_then(|p| p.parent())
            {
                push(common);
                if common.file_name().is_some_and(|n| n == ".git")
                    && let Some(main_worktree) = common.parent()
                {
                    push(main_worktree);
                }
            }
            break;
        }
    }
    out
}
pub(crate) fn apply_safe_directory(cmd: &mut tokio::process::Command, root: &Path) {
    for dir in safe_directories(root) {
        cmd.args(["-c", &format!("safe.directory={dir}")]);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn check_reverse_link_and_isolation() {
        let root = std::env::temp_dir().join(format!(
            "chatcoder-git-state-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let private = root.join(".git/worktrees/qa");
        let a = root.join("qa");
        fs::create_dir_all(&private).unwrap();
        fs::create_dir(&a).unwrap();
        fs::write(a.join(".git"), "gitdir: ../.git/worktrees/qa\n").unwrap();
        fs::write(private.join("MERGE_HEAD"), "synthetic").unwrap();
        assert_eq!(activity(&a), "normal");
        fs::write(private.join("gitdir"), "../../../qa/.git\n").unwrap();
        assert_eq!(activity(&a), "merging");
        assert_eq!(activity(&root), "normal");
        let sub = root.join("nested/dir");
        fs::create_dir_all(&sub).unwrap();
        let sub_safe = safe_directories(&sub);
        assert_eq!(sub_safe, vec![crate::files::display(&root)]);
        let canon_root = root.canonicalize().unwrap();
        let wt_safe = safe_directories(&a);
        assert!(wt_safe.contains(&crate::files::display(&a)));
        assert!(wt_safe.contains(&crate::files::display(&canon_root.join(".git"))));
        assert!(wt_safe.contains(&crate::files::display(&canon_root)));
        fs::remove_dir_all(&sub).unwrap();
        fs::remove_dir(root.join("nested")).unwrap();
        fs::remove_file(private.join("MERGE_HEAD")).unwrap();
        fs::create_dir(private.join("rebase-apply")).unwrap();
        assert_eq!(activity(&a), "rebasing");
        fs::remove_file(a.join(".git")).unwrap();
        fs::remove_file(private.join("gitdir")).unwrap();
        for dir in [
            a,
            private.join("rebase-apply"),
            private,
            root.join(".git/worktrees"),
            root.join(".git"),
            root,
        ] {
            fs::remove_dir(dir).unwrap()
        }
    }
}
