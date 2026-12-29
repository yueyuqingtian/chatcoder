//! plan-20261217-kernel：仅约束本服务刚刚创建的同程序索引子进程。
//! 不接受外部进程号或命令行。
#[cfg(windows)]
mod imp {
    use std::{
        io,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        ptr::null,
    };
    use tokio::process::Child;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
    };

    pub(crate) const USER_STOP: i32 = 0x2a11;
    pub(in crate::symbols) struct ChildJob(OwnedHandle);
    impl ChildJob {
        fn new() -> io::Result<Self> {
            // 匿名句柄不传给子进程，避免其他调用方控制任务。
            let job = unsafe { CreateJobObjectW(null(), null()) };
            if job.is_null() { return Err(io::Error::last_os_error()); }
            let handle = unsafe { OwnedHandle::from_raw_handle(job) };
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            limits.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            limits.BasicLimitInformation.ActiveProcessLimit = 1;
            let ok = unsafe { SetInformationJobObject(
                handle.as_raw_handle(), JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of_val(&limits) as u32,
            ) };
            if ok == 0 { return Err(io::Error::last_os_error()); }
            Ok(Self(handle))
        }
        pub(in crate::symbols) fn bind(child: &Child) -> io::Result<Self> {
            // Tokio 仍持有刚创建的子进程句柄。
            let raw = child.raw_handle().ok_or_else(|| io::Error::new(io::ErrorKind::NotFound,"child closed"))?;
            let job = Self::new()?;
            if unsafe { AssignProcessToJobObject(job.0.as_raw_handle(),raw) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(job)
        }
        pub(in crate::symbols) fn cancel(&self) -> bool {
            unsafe { TerminateJobObject(self.0.as_raw_handle(), USER_STOP as u32) != 0 }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::{process::Stdio, time::Duration};
        use tokio::{time::timeout,io::{AsyncBufReadExt,BufReader}};
        #[test]
        fn wait_fixture() {
            if std::env::var_os("CC_ISOLATED_SYMBOL_JOB_FIXTURE").is_some() {
                // 测试子进程只等待，不读文件或打开端口。
                use std::io::Write;
                println!("SYMBOL_JOB_FIXTURE_READY");
                std::io::stdout().flush().unwrap();
                std::thread::sleep(Duration::from_secs(60));
            }
        }
        fn probe() -> Child {
            tokio::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact","symbols::managed_job::imp::tests::wait_fixture","--nocapture"])
                .env_clear().env("CC_ISOLATED_SYMBOL_JOB_FIXTURE","1")
                .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
                .kill_on_drop(true).creation_flags(0x08000000).spawn().unwrap()
        }
        async fn ready(child:&mut Child) {
            let mut lines=BufReader::new(child.stdout.take().unwrap()).lines();
            let seen=timeout(Duration::from_secs(8),async{
                while let Some(line)=lines.next_line().await.unwrap(){
                    if line.ends_with("SYMBOL_JOB_FIXTURE_READY"){return true;}
                }
                false
            }).await.unwrap();
            assert!(seen,"child must be waiting, not just entering the test harness");
        }
        #[tokio::test]
        async fn explicit_stop_and_last_handle_close_reap_real_owned_workers() {
            let mut child=probe();
            let job=ChildJob::bind(&child).unwrap();
            ready(&mut child).await;
            assert!(child.try_wait().unwrap().is_none());
            assert!(job.cancel());
            let status=timeout(Duration::from_secs(5),child.wait()).await.unwrap().unwrap();
            assert_eq!(status.code(),Some(USER_STOP));
            let mut child=probe();
            let job=ChildJob::bind(&child).unwrap();
            ready(&mut child).await;
            assert!(child.try_wait().unwrap().is_none());
            drop(job);
            // Windows 可能在句柄关闭时返回零，按退出时限判断回收。
            // 测试进程原本需等待一分钟，五秒内退出才算通过。
            timeout(Duration::from_secs(5),child.wait()).await.unwrap().unwrap();
        }
    }
}
#[cfg(windows)]
pub(super) use imp::{ChildJob,USER_STOP};
#[cfg(not(windows))]
pub(super) use other::{ChildJob,USER_STOP};

#[cfg(not(windows))]
mod other {
    use std::io;
    pub(in crate::symbols) const USER_STOP:i32=0x2a11;
    pub(in crate::symbols) struct ChildJob;
    impl ChildJob {
        pub(in crate::symbols) fn bind(_: &tokio::process::Child)->io::Result<Self>{
            Err(io::Error::new(io::ErrorKind::Unsupported,"managed worker host"))
        }
        pub(in crate::symbols) fn cancel(&self)->bool{false}
    }
}
