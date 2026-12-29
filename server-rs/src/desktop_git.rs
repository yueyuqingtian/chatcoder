//! 桌面 Git 是宿主主动提供的可选能力。不得从 PATH、工作区或用户输入发现程序。
//! 仅信任由桌面宿主核过的本地 Git 安装；旧 CLI 自己的查找规则不变。
use crate::desktop_binary::{Installed, pin};
use crate::store::{Result, fail};
use std::{
    env,
    path::{Path, PathBuf},
    sync::OnceLock,
};
static PIN: OnceLock<Option<Installed>> = OnceLock::new();
fn check(path: PathBuf, expected: &str) -> Option<Installed> {
    let exe = if cfg!(windows) { "git.exe" } else { "git" };
    pin(path, expected, exe, 64 * 1024 * 1024)
}
pub(super) fn current() -> Option<Result<&'static Path>> {
    env::var_os("CHATCODER_DESKTOP_PROFILE")?;
    let entry = PIN.get_or_init(|| {
        let path = env::var_os("CHATCODER_DESKTOP_GIT")?;
        let digest = env::var("CHATCODER_DESKTOP_GIT_SHA256").ok()?;
        check(path.into(), &digest)
    });
    Some(
        entry
            .as_ref()
            .map(|v| v.path.as_path())
            .ok_or_else(|| fail(503, "此桌面版本未配置可信 Git，无法读取仓库或工作树。")),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_absolute_file_or_lowercase_fingerprint_is_rejected() {
        assert!(check(PathBuf::from("git.exe"), &"a".repeat(64)).is_none());
        assert!(check(std::env::current_exe().unwrap(), &"a".repeat(64)).is_none());
        assert!(check(PathBuf::from("git.exe"), &"A".repeat(64)).is_none());
    }
}
