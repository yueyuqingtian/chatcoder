//! plan-20261217-kernel：宿主只按完整路径和指纹提供可执行文件，避免从项目目录或 PATH 误加载同名程序。
use ring::digest::{Context, SHA256};
use std::{
    fs::{File, OpenOptions},
    io::Read,
    path::PathBuf,
};

pub(crate) struct Installed {
    pub(crate) path: PathBuf,
    // 在 Windows 进程内保持只读共享句柄；安装文件不能被边用边改。
    _lock: File,
}
pub(crate) fn pin(path: PathBuf, expected: &str, exe: &str, max: u64) -> Option<Installed> {
    if !path.is_absolute()
        || !path.file_name()?.eq(exe)
        || expected.len() != 64
        || !expected
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        || !crate::desktop_profile::ordinary(&path)
    {
        return None;
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1); // FILE_SHARE_READ, 不共享写入或删除
    }
    let mut file = options.open(&path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > max {
        return None;
    }
    let mut digest = Context::new(&SHA256);
    let mut buf = [0u8; 32768];
    let mut total = 0;
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > max {
            return None;
        }
        digest.update(&buf[..n]);
    }
    if total != meta.len() {
        return None;
    }
    let hash = digest.finish();
    if !expected
        .as_bytes()
        .chunks_exact(2)
        .zip(hash.as_ref())
        .all(|(chars, expected)| {
            std::str::from_utf8(chars)
                .ok()
                .and_then(|s| u8::from_str_radix(s, 16).ok())
                .as_ref()
                == Some(expected)
        })
    {
        return None;
    }
    Some(Installed { path, _lock: file })
}
