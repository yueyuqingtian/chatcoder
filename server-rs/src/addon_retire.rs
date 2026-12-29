//! Last phase only: bounded retire batches, no moving live objects or journal repair.
use super::{FileInfo, Proof, changed, disk, io_error, local};
use crate::store::*;
use std::{
    fs::{self, File},
    sync::Arc,
    time::{Duration, Instant},
};
const BATCH: usize = 16;
const SLOT: Duration = Duration::from_millis(25);

pub(super) fn open(info: &FileInfo) -> Result<File> {
    local(&info.path)?;
    let mut opts = fs::OpenOptions::new();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            DELETE, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
        };
        // Keep the exact target stable and deny conflicting moves/writes until disposition.
        // Requesting DELETE access does not delete anything or set delete-on-close.
        opts.access_mode(DELETE | FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ);
    }
    #[cfg(not(windows))]
    opts.read(true);
    let file = opts.open(&info.path).map_err(io_error)?;
    #[cfg(not(windows))]
    file.try_lock().map_err(|_| changed())?;
    let m = file.metadata().map_err(io_error)?;
    if !m.is_file()
        || m.permissions().readonly()
        || m.len() != info.size
        || m.modified().ok() != Some(info.modified)
    {
        return Err(changed());
    }
    Ok(file)
}

#[cfg(windows)]
fn mark(file: &File, _info: &FileInfo) -> Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_DISPOSITION_INFO, FileDispositionInfo, SetFileInformationByHandle,
    };
    let value = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: the owned handle is live and opened with DELETE access. The pointer
    // is valid for the exact documented structure size for this synchronous call.
    let result = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            std::ptr::from_ref(&value).cast(),
            std::mem::size_of_val(&value) as u32,
        )
    };
    if result == 0 {
        return Err(io_error(std::io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(not(windows))]
fn mark(file: &File, info: &FileInfo) -> Result<()> {
    // Advisory lock on Unix; immediately recheck path, identity and metadata.
    local(&info.path)?;
    let actual = fs::symlink_metadata(&info.path).map_err(io_error)?;
    let expected = file.metadata().map_err(io_error)?;
    if !actual.is_file()
        || actual.len() != info.size
        || actual.modified().ok() != Some(info.modified)
        || expected.len() != actual.len()
        || expected.modified().ok() != actual.modified().ok()
    {
        return Err(changed());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if expected.dev() != actual.dev() || expected.ino() != actual.ino() || actual.nlink() != 1 {
            return Err(changed());
        }
    }
    fs::remove_file(&info.path).map_err(io_error)
}

pub(super) async fn finish(db: &Db, proof: Proof, files: Vec<FileInfo>) -> Result<()> {
    let shared = Arc::new(proof);
    let mut next = 0;
    while next < files.len() {
        // Metadata probes and opening handles occur outside of the database lane.
        let batch = files[next..files.len().min(next + BATCH)].to_vec();
        let opened = disk(move || {
            batch
                .into_iter()
                .map(|item| Ok((open(&item)?, item)))
                .collect::<Result<Vec<_>>>()
        })
        .await?;
        let proof = shared.clone();
        // BEGIN IMMEDIATE prevents a new reference from being bound between the
        // recheck and file retirement. Yield the lane after at most 16 marks.
        let (opened, count) = db
            .run(true, move |c| {
                proof.recheck(c)?;
                let start = Instant::now();
                let mut count = 0;
                for (file, item) in &opened {
                    mark(file, item)?;
                    count += 1;
                    if start.elapsed() >= SLOT {
                        break;
                    }
                }
                Ok((opened, count))
            })
            .await?;
        // Closing a marked Windows handle is the potentially slow unlink step.
        tokio::task::spawn_blocking(move || drop(opened))
            .await
            .map_err(|_| fail(503, "回滚备份整理中断"))?;
        next += count;
    }
    Ok(())
}
