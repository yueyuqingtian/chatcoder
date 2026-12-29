//! Narrow, fail-closed identity of the main file of a borrowed SQLite writer.
//! No profile authorization, row ownership, or recovery is performed here.
use rusqlite::Connection;
use std::path::Path;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct WriterIdentity([u8; 32]);

impl WriterIdentity {
    pub(super) fn observe(connection: &Connection, expected_path: &Path) -> Option<Self> {
        #[cfg(windows)]
        {
            windows_writer::observe(connection, expected_path)
        }
        #[cfg(not(windows))]
        {
            let _ = (connection, expected_path);
            None
        }
    }

    #[cfg(windows)]
    pub(super) fn matches_read_connection(&self, connection: &Connection) -> bool {
        windows_writer::matches_read_connection(self, connection)
    }

    /// Recheck the in-use writer, not the current filesystem namespace. The caller
    /// may use this only with a previously witnessed startup identity.
    pub(super) fn matches_current(&self, connection: &Connection) -> bool {
        #[cfg(windows)]
        {
            windows_writer::matches_current(self, connection)
        }
        #[cfg(not(windows))]
        {
            let _ = (self, connection);
            false
        }
    }

    pub(super) fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

#[cfg(windows)]
pub(super) use windows_writer::PinnedProjectRoot;

#[cfg(windows)]
mod windows_writer {
    use super::{Connection, Path, WriterIdentity};
    use ring::digest::{Context, SHA256};
    use rusqlite::ffi;
    use std::{
        os::windows::io::{AsHandle, AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle},
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        Foundation::{HANDLE, INVALID_HANDLE_VALUE},
        Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_DEVICE,
            FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_OFFLINE, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_ATTRIBUTE_VIRTUAL, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_ID_INFO, FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
            FILE_SHARE_WRITE, FILE_TYPE_DISK, FileIdInfo, GetDriveTypeW,
            GetFileInformationByHandle, GetFileInformationByHandleEx, GetFileType,
            GetFinalPathNameByHandleW, OPEN_EXISTING, VOLUME_NAME_DOS, VOLUME_NAME_GUID,
        },
    };

    const MAX_WIN_PATH: usize = 32_768; // UTF-16 units, including the terminator.
    const DRIVE_FIXED: u32 = 3; // Windows SDK; avoid enabling WindowsProgramming for one constant.
    const BAD_ATTRIBUTES: u32 = FILE_ATTRIBUTE_DEVICE
        | FILE_ATTRIBUTE_OFFLINE
        | FILE_ATTRIBUTE_REPARSE_POINT
        | FILE_ATTRIBUTE_VIRTUAL;
    const DOMAIN: &[u8] = b"ChatCoder:room-relay:sqlite-main-win32-identity:v1\0";

    // Borrow exactly the handle owned by this Connection's main file, not a pathname,
    // WAL/SHM, a second connection or an arbitrary SQLite VFS object. Never close it.
    fn main_handle(connection: &Connection, readonly: bool) -> Option<BorrowedHandle<'_>> {
        let mut raw: HANDLE = null_mut();
        // SAFETY: the Rust borrow keeps the connection alive. We only query SQLite and
        // pass an aligned HANDLE output slot. The bundled Win32 VFS writes one HANDLE.
        let rc = unsafe {
            let db = connection.handle();
            if db.is_null() || ffi::sqlite3_db_readonly(db, c"main".as_ptr()) != i32::from(readonly) {
                return None;
            }
            // Only the bundled plain Win32 VFS is accepted. Reject wrappers/other
            // VFS implementations before asking for the Win32-specific out value.
            let native = ffi::sqlite3_vfs_find(c"win32".as_ptr());
            let mut vfs: *mut ffi::sqlite3_vfs = null_mut();
            if native.is_null()
                || ffi::sqlite3_file_control(
                    db,
                    c"main".as_ptr(),
                    ffi::SQLITE_FCNTL_VFS_POINTER,
                    (&mut vfs as *mut *mut ffi::sqlite3_vfs).cast(),
                ) != ffi::SQLITE_OK
                || vfs != native
            {
                return None;
            }
            ffi::sqlite3_file_control(
                db,
                c"main".as_ptr(),
                ffi::SQLITE_FCNTL_WIN32_GET_HANDLE,
                (&mut raw as *mut HANDLE).cast(),
            )
        };
        // SAFETY: invalid Win32 handles are rejected by GetFileType without closing them.
        if rc != ffi::SQLITE_OK
            || raw.is_null()
            || raw == INVALID_HANDLE_VALUE
            || unsafe { GetFileType(raw) } != FILE_TYPE_DISK
        {
            return None;
        }
        // SAFETY: this is the non-owning Win32 VFS handle, valid while the borrowed
        // connection keeps its main file open. It is never stored in WriterIdentity.
        Some(unsafe { BorrowedHandle::borrow_raw(raw) })
    }

    fn ordinary_component(name: &str) -> bool {
        if name.is_empty()
            || name.ends_with(['.', ' '])
            || name.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        {
            return false;
        }
        let base = name
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end_matches(' ')
            .to_ascii_uppercase();
        !matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$")
            && !base
                .strip_prefix("COM")
                .or_else(|| base.strip_prefix("LPT"))
                .is_some_and(|suffix| {
                    matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
                })
    }

    fn drive_path(path: &str) -> bool {
        let raw = path.as_bytes();
        raw.len() >= 3 && raw[0].is_ascii_alphabetic() && &raw[1..3] == b":\\"
    }

    fn wide_z(path: &str) -> Option<Vec<u16>> {
        let mut wide: Vec<u16> = path.encode_utf16().collect();
        if wide.len() >= MAX_WIN_PATH || wide.contains(&0) {
            return None;
        }
        wide.push(0);
        Some(wide)
    }

    fn open_anchor(path: &str) -> Option<OwnedHandle> {
        let wide = wide_z(path)?;
        // SAFETY: terminated UTF-16 buffer lives through CreateFileW; null optional args
        // are deliberate. Only attributes are requested, no creation/read of contents.
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
                null_mut(),
            )
        };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return None;
        }
        // SAFETY: CreateFileW returned this fresh owned handle. Only our independently
        // opened path witnesses are closed on drop, not the writer's borrowed handle.
        Some(unsafe { OwnedHandle::from_raw_handle(handle) })
    }

    fn disk_info(handle: BorrowedHandle<'_>, directory: bool) -> Option<BY_HANDLE_FILE_INFORMATION> {
        let raw = handle.as_raw_handle();
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: live borrowed handle and correctly sized writable output.
        if unsafe { GetFileType(raw) != FILE_TYPE_DISK || GetFileInformationByHandle(raw, &mut info) == 0 }
            || info.dwFileAttributes & BAD_ATTRIBUTES != 0
            || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
        {
            return None;
        }
        Some(info)
    }

    fn final_name(handle: BorrowedHandle<'_>, format: u32) -> Option<String> {
        let mut units = vec![0u16; 512];
        loop {
            // SAFETY: buffer has exactly the advertised writable UTF-16 capacity.
            let n = unsafe {
                GetFinalPathNameByHandleW(
                    handle.as_raw_handle(),
                    units.as_mut_ptr(),
                    units.len() as u32,
                    FILE_NAME_NORMALIZED | format,
                )
            } as usize;
            if n == 0 || n > MAX_WIN_PATH {
                return None;
            }
            if n < units.len() {
                return (units[n] == 0)
                    .then(|| String::from_utf16(&units[..n]).ok())
                    .flatten();
            }
            // On insufficient capacity Windows returns the required size including NUL.
            if n == units.len() {
                return None;
            }
            units.resize(n, 0);
        }
    }

    fn final_dos(handle: BorrowedHandle<'_>) -> Option<String> {
        let final_name = final_name(handle, VOLUME_NAME_DOS)?;
        let tail = final_name.strip_prefix("\\\\?\\")?;
        if !drive_path(tail) {
            return None;
        }
        // A drive letter is ASCII and case-insensitive; do not fold directory names.
        let mut ordinary = String::with_capacity(tail.len());
        ordinary.push(char::from(tail.as_bytes()[0].to_ascii_uppercase()));
        ordinary.push_str(&tail[1..]);
        Some(ordinary)
    }

    fn local_guid_path(value: &str) -> bool {
        let Some((guid, path)) = value
            .strip_prefix("\\\\?\\Volume{")
            .and_then(|rest| rest.split_once("}\\"))
        else {
            return false;
        };
        !path.is_empty()
            && guid.len() == 36
            && guid.bytes().enumerate().all(|(i, b)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    b == b'-'
                } else {
                    b.is_ascii_hexdigit()
                }
            })
    }

    // Plain, private data used only for comparison and domain-separated hashing.
    // Intentionally no Debug/serde, no logging, no path returned to callers.
    #[derive(PartialEq, Eq)]
    struct FileObject {
        dos: String,
        volume_path: String,
        volume: u32,
        index: u64,
        birth: u64,
        volume64: u64,
        id128: [u8; 16],
    }

    fn observed(handle: BorrowedHandle<'_>) -> Option<FileObject> {
        let info = disk_info(handle, false)?;
        let index = u64::from(info.nFileIndexHigh) << 32 | u64::from(info.nFileIndexLow);
        let birth = u64::from(info.ftCreationTime.dwHighDateTime) << 32
            | u64::from(info.ftCreationTime.dwLowDateTime);
        if info.nNumberOfLinks != 1 || info.dwVolumeSerialNumber == 0 || index == 0 || birth == 0 {
            return None;
        }

        // A 64-bit legacy index alone is not a strong identifier on every Windows
        // filesystem. Require the extended volume/file ID as well, or fail closed.
        let mut full = FILE_ID_INFO::default();
        // SAFETY: live borrowed handle and initialized FILE_ID_INFO with correct extent.
        if unsafe {
            GetFileInformationByHandleEx(
                handle.as_raw_handle(),
                FileIdInfo,
                (&mut full as *mut FILE_ID_INFO).cast(),
                std::mem::size_of::<FILE_ID_INFO>() as u32,
            )
        } == 0
            || full.VolumeSerialNumber == 0
            || full.FileId.Identifier == [0; 16]
        {
            return None;
        }
        let dos = final_dos(handle)?;
        let volume_path = final_name(handle, VOLUME_NAME_GUID)?;
        if !local_guid_path(&volume_path) {
            return None;
        }
        Some(FileObject {
            dos,
            volume_path,
            volume: info.dwVolumeSerialNumber,
            index,
            birth,
            volume64: full.VolumeSerialNumber,
            id128: full.FileId.Identifier,
        })
    }

    fn hash(identity: &FileObject) -> WriterIdentity {
        let mut digest = Context::new(&SHA256);
        digest.update(DOMAIN);
        digest.update(&identity.volume.to_le_bytes());
        digest.update(&identity.index.to_le_bytes());
        digest.update(&identity.birth.to_le_bytes());
        digest.update(&identity.volume64.to_le_bytes());
        digest.update(&identity.id128);
        for path in [&identity.dos, &identity.volume_path] {
            digest.update(&(path.encode_utf16().count() as u32).to_le_bytes());
            for unit in path.encode_utf16() {
                digest.update(&unit.to_le_bytes());
            }
        }
        let mut fixed = [0; 32];
        fixed.copy_from_slice(digest.finish().as_ref());
        WriterIdentity(fixed)
    }

    // The existing VFS handle owns this observation. Do not reopen the expected
    // path or ancestors on each receipt/consume; failure or drift is false.
    pub(super) fn matches_current(expected: &WriterIdentity, connection: &Connection) -> bool {
        let Some(main) = main_handle(connection, false) else {
            return false;
        };
        observed(main).is_some_and(|object| hash(&object) == *expected)
    }

    pub(super) fn matches_read_connection(expected: &WriterIdentity, connection: &Connection) -> bool {
        main_handle(connection, true).and_then(observed).is_some_and(|object| hash(&object) == *expected)
    }

    // The picked root is held only through this observation, never a capability.
    type DirectoryIdentity = (u64,[u8;16],u64);
    pub(crate) struct PinnedProjectRoot {
        segments: Vec<(OwnedHandle,String)>,
        // Drive roots do not always expose an ordinary folder birth/file ID.
        // They are still held and checked above every member of this lineage.
        lineage: Vec<DirectoryIdentity>,
    }

    fn project_fingerprint(lineage:&[DirectoryIdentity],salt:&[u8;32])->String {
        let mut hash=Context::new(&SHA256);
        hash.update(b"ChatCoder:desktop-project-observation:win32:v2\0");
        hash.update(salt);
        hash.update(&(lineage.len() as u32).to_le_bytes());
        for (volume,id,birth) in lineage {
            hash.update(&volume.to_le_bytes());
            hash.update(id);
            hash.update(&birth.to_le_bytes());
        }
        hash.finish().as_ref().iter().map(|b|format!("{b:02x}")).collect()
    }

    #[cfg(test)]
    #[test]
    fn project_fingerprint_includes_every_ordinary_ancestor_in_order() {
        let salt=[8;32];
        let a=(1,[2;16],3);
        let b=(1,[4;16],5);
        let leaf=(1,[6;16],7);
        let original=project_fingerprint(&[a,b,leaf],&salt);
        assert_ne!(original,project_fingerprint(&[b,a,leaf],&salt));
        assert_ne!(original,project_fingerprint(&[a,(1,[4;16],6),leaf],&salt));
        assert_ne!(original,project_fingerprint(&[a,leaf],&salt));
        assert_ne!(original,project_fingerprint(&[a,b,leaf],&[9;32]));
    }
    impl PinnedProjectRoot {
        pub(crate) fn open(input:&str) -> Option<Self> {
            if !drive_path(input) || input.len()>4096 { return None; }
            let parts=input[3..].split('\\').collect::<Vec<_>>();
            if parts.len()>64 || parts.iter().any(|part|!ordinary_component(part)) { return None; }
            let disk=format!("{}:\\",char::from(input.as_bytes()[0].to_ascii_uppercase()));
            // SAFETY: fixed drive root is checked before attributes of any subpath.
            if unsafe {GetDriveTypeW(wide_z(&disk)?.as_ptr())}!=DRIVE_FIXED {return None;}
            let mut current=disk;
            let mut locked=Vec::with_capacity(parts.len()+1);
            let mut lineage=Vec::with_capacity(parts.len());
            for part in parts {
                let parent=open_anchor(&current)?;
                disk_info(parent.as_handle(),true)?;
                if final_dos(parent.as_handle())?!=current {return None;}
                // Normalize only the DOS drive letter. The actual volume identity
                // is in the leaf/each folder and no mount point alias is followed.
                if !locked.is_empty(){lineage.push(Self::physical(parent.as_handle())?);}
                locked.push((parent,current.clone()));
                if !current.ends_with('\\') {current.push('\\');}
                current.push_str(part);
            }
            let root=open_anchor(&current)?;
            if final_dos(root.as_handle())?!=current || !local_guid_path(&final_name(root.as_handle(),VOLUME_NAME_GUID)?) {
                return None;
            }
            lineage.push(Self::physical(root.as_handle())?);
            locked.push((root,current));
            Some(Self {segments:locked,lineage})
        }
        fn physical(root:BorrowedHandle<'_>)->Option<DirectoryIdentity> {
            let info=disk_info(root,true)?;
            let birth=u64::from(info.ftCreationTime.dwHighDateTime)<<32 | u64::from(info.ftCreationTime.dwLowDateTime);
            let mut full=FILE_ID_INFO::default();
            // SAFETY: the root handle is borrowed and output storage has the precise type/size.
            if unsafe {GetFileInformationByHandleEx(root.as_raw_handle(),FileIdInfo,
                    (&mut full as *mut FILE_ID_INFO).cast(),std::mem::size_of::<FILE_ID_INFO>() as u32)}==0
                || full.VolumeSerialNumber==0 || full.FileId.Identifier==[0;16] || birth==0 {return None;}
            Some((full.VolumeSerialNumber,full.FileId.Identifier,birth))
        }
        pub(crate) fn path(&self)->&str {
            &self.segments.last().expect("pinned selected root").1
        }
        pub(crate) fn confirm(&self,salt:&[u8;32])->Option<String> {
            let ((drive,path),folders)=self.segments.split_first()?;
            disk_info(drive.as_handle(),true)?;
            if final_dos(drive.as_handle())?.as_str()!=path || folders.len()!=self.lineage.len(){return None;}
            for ((folder,path),expected) in folders.iter().zip(&self.lineage) {
                if final_dos(folder.as_handle())?.as_str()!=path || Self::physical(folder.as_handle())? != *expected {
                    return None;
                }
            }
            Some(project_fingerprint(&self.lineage,salt))
        }
    }

    pub(super) fn observe(connection: &Connection, expected_path: &Path) -> Option<WriterIdentity> {
        let expected = expected_path.to_str()?;
        if !drive_path(expected) || expected.encode_utf16().count() >= MAX_WIN_PATH {
            return None;
        }
        let components: Vec<&str> = expected[3..].split('\\').collect();
        if components.len() > 256 || !components.iter().all(|name| ordinary_component(name)) {
            return None;
        }

        let main = main_handle(connection, false)?;
        let mut path = String::with_capacity(expected.len());
        path.push(char::from(expected.as_bytes()[0].to_ascii_uppercase()));
        path.push_str(":\\");
        let root_wide = wide_z(&path)?;
        // SAFETY: valid NUL-terminated drive root; no arbitrary UNC/device path is queried.
        if unsafe { GetDriveTypeW(root_wide.as_ptr()) } != DRIVE_FIXED {
            return None;
        }

        // Hold each ordinary path segment, including the drive root, until both
        // observations have finished. Do not share delete, so normal directory
        // replacement/rename cannot race past an already validated segment.
        let mut ancestors = Vec::with_capacity(components.len());
        for name in components {
            // Before appending the next component, prove and hold its parent.
            let ancestor = open_anchor(&path)?;
            disk_info(ancestor.as_handle(), true)?;
            if final_dos(ancestor.as_handle())? != path {
                return None;
            }
            ancestors.push(ancestor);
            if !path.ends_with('\\') {
                path.push('\\');
            }
            path.push_str(name);
        }

        let witness = open_anchor(&path)?;
        let writer = observed(main)?;
        if writer.dos != path
            || observed(witness.as_handle())? != writer
            || observed(main)? != writer
            || observed(witness.as_handle())? != writer
        {
            return None;
        }

        // This is an observation, not a lock over future use or proof against a
        // hostile system or in-place overwrite of an existing physical file.
        let stamp = hash(&writer);
        drop(witness);
        drop(ancestors);
        Some(stamp)
    }
}
