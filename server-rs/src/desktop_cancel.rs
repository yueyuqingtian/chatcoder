//! plan-core4-1228：管道可能正在等待画面或菜单。只给持有当前轮次的子进程发急停，不排队抢管道。
use crate::store::*;
use std::sync::Mutex;
use windows_sys::Win32::{
    Foundation::CloseHandle,
    System::Threading::{EVENT_MODIFY_STATE, OpenEventW, ResetEvent, SetEvent},
};

#[derive(Default)]
struct Owner {
    key: (i64, i64),
    pid: Option<u32>,
    stopped: bool,
}
static ACTIVE: Mutex<Option<Owner>> = Mutex::new(None);
tokio::task_local! { static CURRENT:(i64,i64); }

fn event(pid: u32, stop: bool) -> bool {
    let name: Vec<u16> = format!("Local\\cc_desktop_cancel_{pid}")
        .encode_utf16()
        .chain([0])
        .collect();
    // 事件名只从本服务已核验的子进程 PID 产生。只申请改状态权限，调用结束就关闭句柄。
    unsafe {
        let handle = OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr());
        if handle.is_null() {
            return false;
        }
        let ok = if stop {
            SetEvent(handle)
        } else {
            ResetEvent(handle)
        };
        CloseHandle(handle);
        ok != 0
    }
}

pub(super) struct Lease;
impl Drop for Lease {
    fn drop(&mut self) {
        if let Ok(mut slot) = ACTIVE.lock()
            && let Some(owner) = slot.take()
            && let Some(pid) = owner.pid
        {
            event(pid, true);
        }
    }
}

impl Lease {
    pub(super) fn begin(sid: i64, tid: i64) -> Option<Self> {
        let mut slot = ACTIVE.lock().ok()?;
        if slot.is_some() {
            return None;
        }
        *slot = Some(Owner {
            key: (sid, tid),
            ..Owner::default()
        });
        Some(Self)
    }
    pub(super) async fn run<T>(
        &self,
        sid: i64,
        tid: i64,
        job: impl std::future::Future<Output = T>,
    ) -> T {
        CURRENT.scope((sid, tid), job).await
    }
}

pub(crate) fn interrupt(sid: i64, tid: i64) {
    if let Ok(mut slot) = ACTIVE.lock()
        && let Some(owner) = slot.as_mut().filter(|o| o.key == (sid, tid))
    {
        owner.stopped = true;
        if let Some(pid) = owner.pid {
            event(pid, true);
        }
    }
}

pub(super) fn arm(pid: u32, required: bool) -> Result<()> {
    let Ok(key) = CURRENT.try_with(|v| *v) else {
        return Ok(());
    };
    let mut slot = ACTIVE
        .lock()
        .map_err(|_| fail(409, "无法核对桌面操控任务"))?;
    let Some(owner) = slot.as_mut().filter(|o| o.key == key && !o.stopped) else {
        return Err(fail(409, "已收到新的用户指令，未派发后续桌面动作"));
    };
    if !event(pid, false) && required {
        return Err(fail(409, "无法连接桌面急停事件，未派发批量操作"));
    }
    owner.pid = Some(pid);
    Ok(())
}

pub(super) fn disarm() {
    if let Ok(key) = CURRENT.try_with(|v| *v)
        && let Ok(mut slot) = ACTIVE.lock()
        && let Some(owner) = slot.as_mut().filter(|o| o.key == key)
    {
        owner.pid = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn only_exact_active_turn_can_interrupt_queued_input() {
        let lease = Lease::begin(-401, 12).unwrap();
        assert!(Lease::begin(-402, 12).is_none());
        lease
            .run(-401, 12, async {
                interrupt(-401, 13);
                interrupt(-402, 12);
                arm(0, false).unwrap();
                disarm();
                interrupt(-401, 12);
                assert!(arm(0, false).is_err());
            })
            .await;
        drop(lease);
        assert!(Lease::begin(-401, 13).is_some());
    }
}
