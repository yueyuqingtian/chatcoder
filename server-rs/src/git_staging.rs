//! 93：受管匿名读取的共用暂存区；仅当前进程新建的独占子目录能被回收。
use crate::{git, store::*, worktree_guard as guard};
use std::{
    env, fs,
    path::{Path, PathBuf},
};
use tokio::process::Command;
fn denied() -> Fault {
    fail(403, "仅允许宿主指定的匿名 HTTPS 来源和本机暂存目录")
}
fn changed() -> Fault {
    fail(409, "暂存目录状态已改变，请核对")
}
use crate::addon_tasks::random;
pub(crate) struct Scratch {
    base: PathBuf,
    active: bool,
    pub path: PathBuf,
}
impl Scratch {
    pub fn disarm(&mut self) {
        self.active = false;
    }
    pub fn new(base: &Path) -> Result<Self> {
        if !guard::local(base, true) {
            return Err(denied());
        }
        let path = base.join(format!(".chatcoder-snapshot-{}", random()?));
        fs::create_dir(&path).map_err(|_| changed())?;
        Ok(Self {
            base: base.to_owned(),
            path,
            active: true,
        })
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        // 路径由当前进程独占创建；回收前重新核对完整的实际路径和父目录，不跟随链接。
        if self.active
            && self.path.parent() == Some(&self.base)
            && guard::local(&self.base, true)
            && guard::local(&self.path, true)
            && self
                .path
                .file_name()
                .and_then(|v| v.to_str())
                .is_some_and(|v| {
                    v.starts_with(".chatcoder-snapshot-")
                        && v.len() == ".chatcoder-snapshot-".len() + 32
                })
        {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

pub(crate) fn protocol(url: &str, loopback: bool) -> Result<&'static str> {
    if url.len() > 1024
        || url.chars().any(|c| c.is_whitespace() || c.is_control())
        || url.contains(['@', '?', '#', '\\'])
    {
        return Err(denied());
    }
    let u = reqwest::Url::parse(url).map_err(|_| denied())?;
    if u.password().is_some()
        || !u.username().is_empty()
        || u.query().is_some()
        || u.fragment().is_some()
        || u.host_str().is_none()
        || u.as_str() != url
    {
        return Err(denied());
    }
    let protocol = match u.scheme() {
        "https" => "https",
        "http" if u.host_str() == Some("127.0.0.1") && u.port().is_some() && loopback => "http",
        _ => return Err(denied()),
    };
    Ok(protocol)
}

pub(crate) fn command(scratch: &Scratch, protocol: &str) -> Result<Command> {
    let exe = git::git_program()?;
    if !exe.is_absolute() || !matches!(protocol, "http" | "https") {
        return Err(denied());
    }
    let mut cmd = Command::new(exe);
    cmd.env_clear();
    for k in [
        "PATH",
        "PATHEXT",
        "SYSTEMROOT",
        "SYSTEMDRIVE",
        "WINDIR",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
    ] {
        if let Some(v) = env::var_os(k) {
            cmd.env(k, v);
        }
    }
    cmd.current_dir(&scratch.path)
        .env("HOME", &scratch.path)
        .env("USERPROFILE", &scratch.path)
        .env("TMP", &scratch.path)
        .env("TEMP", &scratch.path)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_ALLOW_PROTOCOL", protocol)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .args([
            "--no-pager",
            "-c",
            "credential.helper=",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "protocol.allow=never",
            "-c",
            "http.followRedirects=false",
            "-c",
            "http.sslVerify=true",
            "-c",
            "http.lowSpeedLimit=1024",
            "-c",
            "http.lowSpeedTime=12",
            "-c",
            "transfer.fsckObjects=true",
            "-c",
            "gc.auto=0",
            "-c",
            "maintenance.auto=false",
        ]);
    Ok(cmd)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn anonymous_or_test_transport_only() {
        assert_eq!(
            protocol("https://example.invalid/repo", false).unwrap(),
            "https"
        );
        assert_eq!(protocol("http://127.0.0.1:31337/x", true).unwrap(), "http");
        for url in [
            "http://127.0.0.1:31337/x",
            "http://example.invalid/x",
            "file:///sample",
            "https://user@example.invalid/x",
            "https://example.invalid/x?y",
        ] {
            assert!(protocol(url, false).is_err());
        }
    }
}
