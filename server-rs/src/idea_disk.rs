//! plan-20261216-85：只交换 .idea/workspace.xml，避免重写无关配置和覆写旧备份。
use super::*;

#[cfg(windows)]
pub(super) fn publish(root: &Path, old: &[u8], updated: &[u8]) -> Result<PathBuf> {
    use ring::rand::{SecureRandom, SystemRandom};
    use std::{
        io::Write,
        os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
    };
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_SHARE_DELETE, FILE_SHARE_READ, GetFileInformationByHandle, ReplaceFileW,
    };
    fn conflict() -> Fault {
        fail(409, "IDEA 配置被占用或已变更，请重新读取")
    }
    fn locked(path: &Path, expected: &[u8]) -> Result<fs::File> {
        let f = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .map_err(|_| conflict())?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // 句柄由 f 持有，输出结构为相同平台定义；不跟随重解析点和多链接文件。
        if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) } == 0
            || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || info.nNumberOfLinks != 1
            || f.metadata()
                .map_err(|_| conflict())?
                .permissions()
                .readonly()
        {
            return Err(denied());
        }
        let mut data = Vec::new();
        (&f).take(MAX + 1)
            .read_to_end(&mut data)
            .map_err(|_| conflict())?;
        if data != expected {
            return Err(conflict());
        }
        Ok(f)
    }
    let ws = entries::resolve(root, FILE)?;
    let _original = locked(&ws, old)?;
    let mut key = [0u8; 16];
    SystemRandom::new().fill(&mut key).map_err(|_| conflict())?;
    let tag = u128::from_be_bytes(key);
    let backup = ws.with_file_name(format!("workspace.xml.chatcoder-{tag:032x}.bak"));
    let stage = ws.with_file_name(format!("workspace.xml.chatcoder-{tag:032x}.tmp"));
    let mut temp = fs::File::create_new(&stage).map_err(|_| conflict())?;
    temp.write_all(updated)
        .and_then(|_| temp.sync_all())
        .map_err(|_| conflict())?;
    drop(temp);
    let clean = backup
        .symlink_metadata()
        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
    if !clean
        || entries::resolve(root, FILE)? != ws
        || read(&ws)?.as_deref() != Some(old)
        || read(&stage)?.as_deref() != Some(updated)
    {
        return Err(conflict());
    }
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let (target, after, before) = (wide(&ws), wide(&stage), wide(&backup));
    // 同目录独占临时文件；使用仍存活的 UTF-16 零结尾缓冲区，交换时为旧文件保留唯一备份。
    let swapped = unsafe {
        ReplaceFileW(
            target.as_ptr(),
            after.as_ptr(),
            before.as_ptr(),
            0,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if swapped == 0
        || read(&backup)?.as_deref() != Some(old)
        || read(&ws)?.as_deref() != Some(updated)
    {
        return Err(fail(
            409,
            format!(
                "请先核对 IDEA 配置及本次备份 workspace.xml.chatcoder-{tag:032x}.bak，不要重复写入"
            ),
        ));
    }
    Ok(backup)
}

#[cfg(not(windows))]
pub(super) fn publish(_: &Path, _: &[u8], _: &[u8]) -> Result<PathBuf> {
    Err(denied())
}
