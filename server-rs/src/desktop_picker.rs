//! plan-20261216-native-qa：专用 STA 线程持有窗口与独占许可，断开的 HTTP 请求不能导致第二个窗口叠开。
use super::{local, unsupported};
use crate::store::*;
use std::{path::PathBuf, time::Duration};
use tokio::sync::{Semaphore, oneshot};
use windows::{
    Win32::{
        Foundation::ERROR_CANCELLED,
        System::Com::{
            CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
            CoTaskMemFree, CoUninitialize,
        },
        UI::Shell::{
            FOS_DONTADDTORECENT, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST,
            FOS_PICKFOLDERS, FileOpenDialog, IFileOpenDialog, IShellItem,
            SHCreateItemFromParsingName, SIGDN_FILESYSPATH,
        },
    },
    core::{HRESULT, HSTRING},
};

static DIALOG: Semaphore = Semaphore::const_new(1);
struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        // 仅当本线程成功初始化 COM 后创建；在所有窗口接口释放之后配对调用。
        unsafe { CoUninitialize() };
    }
}
fn native(title: &str, initial: Option<PathBuf>) -> windows::core::Result<Option<String>> {
    // COM 对象只存在于本 STA；返回值先转换为 Rust 字符串并按 Shell 契约释放。
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let _apartment = Apartment;
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        dialog.SetOptions(
            dialog.GetOptions()?
                | FOS_PICKFOLDERS
                | FOS_FORCEFILESYSTEM
                | FOS_PATHMUSTEXIST
                | FOS_NOCHANGEDIR
                | FOS_DONTADDTORECENT,
        )?;
        dialog.SetTitle(&HSTRING::from(title))?;
        if let Some(p) = initial.filter(|p| local(p) && p.is_dir())
            && let Ok(folder) =
                SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(p.as_os_str()), None)
        {
            let _ = dialog.SetFolder(&folder);
        }
        if let Err(e) = dialog.Show(None) {
            if e.code() == HRESULT::from_win32(ERROR_CANCELLED.0) {
                return Ok(None);
            }
            return Err(e);
        }
        let path = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
        let value = path.to_string();
        CoTaskMemFree(Some(path.0.cast()));
        value
            .map(Some)
            .map_err(|_| windows::core::Error::from(windows::Win32::Foundation::E_INVALIDARG))
    }
}
async fn drive(f: impl FnOnce() -> Option<Option<String>> + Send + 'static) -> Result {
    let slot = DIALOG
        .try_acquire()
        .map_err(|_| fail(409, "已有一个选择窗口打开，请先在那里完成选择"))?;
    let (tx, rx) = oneshot::channel();
    let started = std::thread::Builder::new()
        .name("chatcoder-folder".into())
        .spawn(move || {
            let picked = f();
            drop(slot);
            let _ = tx.send(picked);
        });
    if started.is_err() {
        return Ok(unsupported("系统选择窗口不可用"));
    }
    match tokio::time::timeout(Duration::from_secs(600), rx).await {
        Ok(Ok(Some(path))) => {
            Ok(json!({"path":path,"canceled":path.is_none(),"unsupported":false,"reason":""}))
        }
        _ => Ok(unsupported("系统选择窗口不可用或已超时，请使用目录浏览器")),
    }
}
pub(super) async fn pick(title: String, initial: Option<PathBuf>) -> Result {
    drive(move || native(&title, initial).ok()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn selected_cancel_failed_busy() {
        assert_eq!(
            drive(|| Some(Some("合成".into()))).await.unwrap(),
            json!({"path":"合成","canceled":false,"unsupported":false,"reason":""})
        );
        assert_eq!(
            drive(|| Some(None)).await.unwrap(),
            json!({"path":null,"canceled":true,"unsupported":false,"reason":""})
        );
        assert_eq!(drive(|| None).await.unwrap()["unsupported"], true);
        let _slot = DIALOG.acquire().await.unwrap();
        assert_eq!(drive(|| panic!("不可启动")).await.unwrap_err().0, 409);
    }
}
