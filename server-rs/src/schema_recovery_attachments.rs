//! Bounded, individually verified attachment bytes from an explicitly curated
//! Windows sidecar. This is not an upload resolver, importer, or grant.
use super::{Check, matching::{Curated, Matcher}};
use serde::Deserialize;
use std::{collections::HashSet, ffi::OsString, path::{Path, PathBuf}};

pub(super) const ROOT_ENV: &str = "CHATCODER_SQLITE_RECOVERY_ATTACHMENT_ROOT";
pub(super) const SHA_ENV: &str = "CHATCODER_SQLITE_RECOVERY_ATTACHMENT_MANIFEST_SHA256";
const MANIFEST_NAME: &str = "chatcoder-recovery-attachments-v1.json";
const MANIFEST_LIMIT: u64 = 1024 * 1024;
const FILE_COUNT_LIMIT: usize = 512;
const FILE_LIMIT: u64 = 64 * 1024 * 1024;
const TOTAL_LIMIT: u64 = 512 * 1024 * 1024;

pub(super) struct Sidecar {
    root: PathBuf,
    manifest_hash: String,
}

fn lower_hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn root_tag(name: &str) -> bool {
    name.strip_prefix("chatcoder-recovery-attachments-").is_some_and(|tag| {
        (1..=40).contains(&tag.len()) && tag.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

pub(super) fn request(root: Option<OsString>, manifest_hash: Option<OsString>) -> Check<Option<Sidecar>> {
    let (root, manifest_hash) = match (root, manifest_hash) {
        (None, None) => return Ok(None),
        (Some(root), Some(hash)) => (PathBuf::from(root), hash.into_string().map_err(|_| "invalid_attachment_sidecar_opt_in")?),
        _ => return Err("invalid_attachment_sidecar_opt_in"),
    };
    if !cfg!(windows) {
        return Err("attachment_sidecar_windows_required");
    }
    let name = root.file_name().and_then(|v| v.to_str()).ok_or("invalid_attachment_sidecar_opt_in")?;
    let path = root.to_str().ok_or("invalid_attachment_sidecar_opt_in")?;
    if !root_tag(name) || !lower_hex(&manifest_hash, 64) || !ordinary_windows_root(path) {
        return Err("invalid_attachment_sidecar_opt_in");
    }
    Ok(Some(Sidecar { root, manifest_hash }))
}

fn ordinary_windows_root(path: &str) -> bool {
    let b = path.as_bytes();
    (4..=4096).contains(&b.len()) && b[0].is_ascii_alphabetic() && &b[1..3] == b":\\"
        && path[3..].split('\\').all(ordinary_part)
}

fn ordinary_part(name: &str) -> bool {
    if name.is_empty() || name.starts_with(['.', ' ']) || name.ends_with(['.', ' '])
        || name.encode_utf16().count() > 255
        || name.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c)
            || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    {
        return false;
    }
    let stem = name.split('.').next().unwrap_or_default().trim_end_matches(' ').to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$")
        && !stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")).is_some_and(|suffix| {
            matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
        })
}

pub(super) fn attachment_name(name: &str) -> bool {
    if !ordinary_part(name) {
        return false;
    }
    let Some((stem, suffix)) = name.rsplit_once('.') else { return false };
    // Limit this lane to ordinary selected document/media shapes. It never
    // looks for application/profile settings, archives, keys or executables.
    // Names and extensions are a conservative filter, not a secret detector.
    let name = stem.to_ascii_lowercase();
    !name.split(|c: char| !c.is_ascii_alphanumeric()).any(|v| {
        matches!(v, "credentials" | "credential" | "secrets" | "secret" | "password" | "passwords"
            | "passwd" | "token" | "tokens" | "key" | "keys" | "accounts" | "ntuser" | "autorun"
            | "system" | "security" | "sam" | "hosts" | "shadow" | "desktop")
    }) && matches!(suffix.to_ascii_lowercase().as_str(),
        "pdf" | "txt" | "md" | "csv" | "tsv" | "docx" | "xlsx" | "pptx" | "rtf" |
        "odt" | "ods" | "odp" | "png" | "jpg" | "jpeg" | "jfif" | "gif" | "webp" |
        "bmp" | "avif" | "mp3" | "wav" | "ogg" | "m4a" | "flac" | "opus" | "mp4" | "webm"
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u32,
    database_sha256: String,
    files: Vec<Attachment>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Attachment {
    file_id: String,
    filename: String,
    bytes: u64,
    sha256: String,
}

fn parse(data: &[u8], db_hash: &str) -> Check<(Manifest, u64)> {
    let manifest: Manifest = serde_json::from_slice(data).map_err(|_| "invalid_attachment_sidecar_manifest")?;
    if manifest.version != 1 || !lower_hex(db_hash, 64) || manifest.database_sha256 != db_hash {
        return Err("attachment_sidecar_database_mismatch");
    }
    if manifest.files.is_empty() || manifest.files.len() > FILE_COUNT_LIMIT {
        return Err("attachment_sidecar_budget");
    }
    let mut ids = HashSet::with_capacity(manifest.files.len());
    let mut total = 0u64;
    for file in &manifest.files {
        if !lower_hex(&file.file_id, 16) || !attachment_name(&file.filename)
            || !lower_hex(&file.sha256, 64) || !ids.insert(&file.file_id)
        {
            return Err("invalid_attachment_sidecar_manifest");
        }
        if file.bytes > FILE_LIMIT {
            return Err("attachment_sidecar_budget");
        }
        total = total.checked_add(file.bytes).filter(|&n| n <= TOTAL_LIMIT).ok_or("attachment_sidecar_budget")?;
    }
    Ok((manifest, total))
}

pub(super) struct Prepared {
    config: Sidecar,
    #[cfg(windows)]
    anchors: windows::Anchors,
}

/// An authenticated manifest holds only its bounded metadata and actual
/// read-only witness. It conveys no right to open paths supplied by a DB.
pub(super) struct AuthenticatedManifest {
    manifest: Manifest,
    total: u64,
    #[cfg(windows)]
    pin: windows::ManifestPin,
}

impl AuthenticatedManifest {
    pub(super) fn matcher(&self) -> Check<Matcher<'_>> {
        let curated: Vec<_> = self.manifest.files.iter().map(|f| Curated {
            file_id: &f.file_id, filename: &f.filename, bytes: f.bytes,
        }).collect();
        Matcher::new(&curated).map_err(|_| "attachment_corroboration_manifest_unavailable")
    }
}

pub(super) struct Backup {
    source: PathBuf,
    target: PathBuf,
    #[cfg(windows)]
    _source_pin: std::fs::File,
    #[cfg(windows)]
    target_serial: u64,
}

impl Backup {
    pub(super) fn source(&self) -> &Path { &self.source }
    pub(super) fn target(&self) -> &Path { &self.target }

    pub(super) fn open_scratch(&self, path: &Path, held: &std::fs::File) -> Check<rusqlite::Connection> {
        #[cfg(windows)]
        { windows::open_scratch(self, path, held) }
        #[cfg(not(windows))]
        { let _ = (path, held); Err("attachment_sidecar_windows_required") }
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use ring::digest::{Context, SHA256, digest};
    use serde_json::{Value, json};
    use rusqlite::{Connection, OpenFlags, ffi};
    use std::{
        fs::{File, OpenOptions},
        io::{Read, Seek, SeekFrom},
        os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
        ptr::null_mut,
        time::{Duration, Instant},
    };
    use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_ENCRYPTED,
        FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_OFFLINE, FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS, FILE_ATTRIBUTE_RECALL_ON_OPEN,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_SYSTEM, FILE_ATTRIBUTE_VIRTUAL, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_NO_RECALL, FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_NAME_NORMALIZED,
        FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_TYPE_DISK, FILE_ID_INFO, FileIdInfo, GetDriveTypeW, GetFileInformationByHandle,
        GetFileInformationByHandleEx, GetFileType, GetFinalPathNameByHandleW, QueryDosDeviceW,
        VOLUME_NAME_DOS, VOLUME_NAME_GUID,
    };

    const BAD: u32 = FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_ENCRYPTED | FILE_ATTRIBUTE_HIDDEN
        | FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS | FILE_ATTRIBUTE_RECALL_ON_OPEN
        | FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_VIRTUAL;
    const DENIED: &str = "attachment_sidecar_path_denied";
    const MISMATCH: &str = "attachment_sidecar_bytes_mismatch";

    fn check_clock(deadline: Instant) -> Check<()> {
        if Instant::now() >= deadline { Err("attachment_sidecar_budget") } else { Ok(()) }
    }

    fn nz(value: &str) -> Vec<u16> {
        value.encode_utf16().chain([0]).collect()
    }

    // Require a direct fixed local volume mapping, not a SUBST/redirected
    // DOS drive alias. All downstream traversal then uses the *opened*
    // volume root's GUID spelling, not a re-resolved drive letter.
    fn direct_drive(drive: &str) -> Check<()> {
        let dos = nz(drive);
        let root = nz(&format!("{drive}\\"));
        let mut units = [0u16; 1024];
        // SAFETY: NUL-terminated strings and a real output buffer.
        if unsafe { GetDriveTypeW(root.as_ptr()) } != 3 {
            return Err(DENIED);
        }
        let n = unsafe { QueryDosDeviceW(dos.as_ptr(), units.as_mut_ptr(), units.len() as u32) } as usize;
        let mapped = units.get(..n).ok_or(DENIED)?;
        let end = mapped.iter().position(|u| *u == 0).unwrap_or(n);
        if end == 0 || units.get(end) != Some(&0) || mapped.get(end+1..).is_some_and(|tail| tail.iter().any(|u| *u != 0)) {
            return Err(DENIED);
        }
        let device = String::from_utf16(&mapped[..end]).map_err(|_| DENIED)?;
        if !device.strip_prefix(r"\Device\HarddiskVolume").is_some_and(|n| {
            !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())
        }) {
            return Err(DENIED);
        }
        Ok(())
    }

    fn guid_root(value: &str) -> Option<String> {
        let bare = value.strip_suffix('\\').unwrap_or(value);
        let guid = bare.strip_prefix(r"\\?\Volume{")?.strip_suffix('}')?;
        (guid.len() == 36 && guid.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() }
        })).then(|| format!("{bare}\\"))
    }

    fn same_guid_spelling(path: &Path, actual: &str) -> bool {
        path.to_str().is_some_and(|want| {
            actual == want || (guid_root(want).as_deref() == Some(want) && guid_root(actual).as_deref() == Some(want))
        })
    }

    fn same_dos_root(actual: &str, drive: &str) -> bool {
        // Only the display spelling of the already opened drive root can
        // omit its terminal separator. No component is removed.
        actual.strip_suffix('\\').unwrap_or(actual) == format!(r"\\?\{drive}")
    }

    fn final_name(file: &File, volume: u32) -> Check<String> {
        final_name_raw(file.as_raw_handle(), volume)
    }

    fn final_name_raw(raw: HANDLE, volume: u32) -> Check<String> {
        let mut units = vec![0u16; 8192];
        // SAFETY: file owns the borrowed raw handle and units has the specified UTF-16 capacity.
        let n = unsafe {
            GetFinalPathNameByHandleW(raw, units.as_mut_ptr(), units.len() as u32, FILE_NAME_NORMALIZED | volume)
        } as usize;
        if n == 0 || n >= units.len() || units[n] != 0 {
            return Err(DENIED);
        }
        String::from_utf16(&units[..n]).map_err(|_| DENIED)
    }

    #[derive(PartialEq, Eq, Clone, Copy)]
    struct Identity { serial: u64, id: [u8; 16] }

    #[derive(PartialEq, Eq)]
    struct FileWitness {
        identity: Identity,
        size: u64,
        modified: u64,
    }

    fn file_info(file: &File, directory: bool) -> Check<(Identity, BY_HANDLE_FILE_INFORMATION)> {
        file_info_raw(file.as_raw_handle(), directory)
    }

    fn file_info_raw(raw: HANDLE, directory: bool) -> Check<(Identity, BY_HANDLE_FILE_INFORMATION)> {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: raw belongs to the live File and info is correctly allocated.
        if unsafe { GetFileType(raw) != FILE_TYPE_DISK || GetFileInformationByHandle(raw, &mut info) == 0 }
            || info.dwFileAttributes & BAD != 0
            || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
            || (!directory && info.nNumberOfLinks != 1)
            || info.dwVolumeSerialNumber == 0
        {
            return Err(DENIED);
        }
        let mut full = FILE_ID_INFO::default();
        // SAFETY: same live handle, exact result layout and output size for FileIdInfo.
        if unsafe {
            GetFileInformationByHandleEx(raw, FileIdInfo, (&mut full as *mut FILE_ID_INFO).cast(),
                std::mem::size_of::<FILE_ID_INFO>() as u32)
        } == 0 || full.VolumeSerialNumber == 0 || full.FileId.Identifier == [0; 16] {
            return Err(DENIED);
        }
        Ok((Identity { serial: full.VolumeSerialNumber, id: full.FileId.Identifier }, info))
    }

    struct Directory {
        file: File,
        physical: PathBuf,
        identity: Identity,
    }

    fn dir_handle(path: &Path, deadline: Instant) -> Check<File> {
        check_clock(deadline)?;
        // LIST has the READ_DATA access bit for share checks; attributes
        // alone may not take a share lock. We never enumerate this handle.
        OpenOptions::new().access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES).share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_OPEN_NO_RECALL)
            .open(path).map_err(|_| DENIED)
    }

    impl Directory {
        fn child(&self, part: &str, deadline: Instant) -> Check<Directory> {
            if !ordinary_part(part) {
                return Err(DENIED);
            }
            let physical = self.physical.join(part);
            let file = dir_handle(&physical, deadline)?;
            let identity = file_info(&file, true)?.0;
            if identity.serial != self.identity.serial || physical.to_str() != Some(final_name(&file, VOLUME_NAME_GUID)?.as_str()) {
                return Err(DENIED);
            }
            Ok(Self { file, physical, identity })
        }

        fn confirm(&self) -> Check<()> {
            if file_info(&self.file, true)?.0 != self.identity
                || !same_guid_spelling(&self.physical, &final_name(&self.file, VOLUME_NAME_GUID)?)
            {
                return Err(DENIED);
            }
            Ok(())
        }
    }

    // All ancestor handles are acquired top-down and retained. Metadata-only
    // access and no write/delete sharing apply to every handle in this lane,
    // but aren't a general prohibition on operations on sibling names.
    struct Chain(Vec<Directory>);

    impl Chain {
        fn open(path: &Path, deadline: Instant) -> Check<Self> {
            let spelling = path.to_str().ok_or(DENIED)?;
            let bytes = spelling.as_bytes();
            if !(3..=4096).contains(&bytes.len()) || !bytes[0].is_ascii_alphabetic() || &bytes[1..3] != b":\\"
                || (bytes.len() > 3 && !ordinary_windows_root(spelling))
            {
                return Err(DENIED);
            }
            let drive = format!("{}:", char::from(bytes[0].to_ascii_uppercase()));
            direct_drive(&drive)?;
            let lexical = format!("{drive}\\");
            let file = dir_handle(Path::new(&lexical), deadline)?;
            let guid = guid_root(&final_name(&file, VOLUME_NAME_GUID)?).ok_or(DENIED)?;
            if !same_dos_root(&final_name(&file, VOLUME_NAME_DOS)?, &drive) {
                return Err(DENIED);
            }
            let identity = file_info(&file, true)?.0;
            let mut result = Self(vec![Directory { file, physical: PathBuf::from(guid), identity }]);
            if bytes.len() > 3 {
                for part in spelling[3..].split('\\') {
                    if result.0.len() > 64 {
                        return Err(DENIED);
                    }
                    let child = result.leaf().child(part, deadline)?;
                    result.0.push(child);
                }
            }
            result.confirm(deadline)?;
            Ok(result)
        }

        fn leaf(&self) -> &Directory {
            self.0.last().expect("physical volume root always retained")
        }

        fn contains_ancestor(&self, directory: &Directory) -> bool {
            self.0.iter().any(|d| d.identity == directory.identity || d.physical == directory.physical)
        }

        fn confirm(&self, deadline: Instant) -> Check<()> {
            for directory in &self.0 {
                check_clock(deadline)?;
                directory.confirm()?;
            }
            Ok(())
        }
    }

    pub(super) struct Anchors {
        sidecar: Chain,
        source: Chain,
        target: Chain,
        source_name: String,
        target_name: String,
    }

    impl Anchors {
        fn confirm(&self, deadline: Instant) -> Check<()> {
            self.sidecar.confirm(deadline)?;
            self.source.confirm(deadline)?;
            self.target.confirm(deadline)
        }
    }

    fn within_spelling(root: &Path, path: &Path) -> bool {
        let mut parts = path.components();
        root.components().all(|c| parts.next().is_some_and(|p| {
            c.as_os_str().to_string_lossy().to_lowercase() == p.as_os_str().to_string_lossy().to_lowercase()
        }))
    }

    pub(super) fn prepare(config: &Sidecar, source: &Path, target: &Path) -> Check<Anchors> {
        let deadline = Instant::now() + Duration::from_secs(15);
        if !source.to_str().is_some_and(ordinary_windows_root)
            || !target.to_str().is_some_and(ordinary_windows_root)
            || within_spelling(&config.root, source) || within_spelling(&config.root, target)
        {
            return Err(DENIED);
        }
        let source_name = source.file_name().and_then(|name| name.to_str()).ok_or(DENIED)?.to_owned();
        let target_name = target.file_name().and_then(|name| name.to_str()).ok_or(DENIED)?.to_owned();
        let root = Chain::open(&config.root, deadline)?;
        let source = Chain::open(source.parent().ok_or(DENIED)?, deadline)?;
        let target = Chain::open(target.parent().ok_or(DENIED)?, deadline)?;
        // Compare real volume-relative directory identities, so drive letter
        // spelling / case cannot let the existing scratch write into the sidecar.
        if source.contains_ancestor(root.leaf()) || target.contains_ancestor(root.leaf()) {
            return Err(DENIED);
        }
        // Marker metadata only. No manifest or attachment handles exist here.
        super::super::away_from_profile(&root.leaf().physical.join(MANIFEST_NAME))?;
        let anchors = Anchors { sidecar: root, source, target, source_name, target_name };
        anchors.confirm(deadline)?;
        Ok(anchors)
    }

    pub(super) fn backup(prepared: &Prepared) -> Check<Backup> {
        let deadline = Instant::now() + Duration::from_secs(15);
        let anchors = &prepared.anchors;
        anchors.confirm(deadline)?;
        let from = anchors.source.leaf();
        let to = anchors.target.leaf();
        let source = from.physical.join(&anchors.source_name);
        let target = to.physical.join(&anchors.target_name);
        super::super::away_from_profile(&source)?;
        super::super::away_from_profile(&target)?;
        // Preflight the exact GUID-bound DB file and retain its read pin;
        // no database bytes or sidecar files are read at this point.
        let (pin, _) = open_file(&source, from.identity.serial, deadline)?;
        Ok(Backup { source, target, _source_pin: pin, target_serial: to.identity.serial })
    }

    fn exact_file(file: &File, path: &Path, serial: u64) -> Check<FileWitness> {
        exact_file_raw(file.as_raw_handle(), path, serial)
    }

    fn exact_file_raw(raw: HANDLE, path: &Path, serial: u64) -> Check<FileWitness> {
        let (identity, info) = file_info_raw(raw, false)?;
        if identity.serial != serial || path.to_str() != Some(final_name_raw(raw, VOLUME_NAME_GUID)?.as_str()) {
            return Err(DENIED);
        }
        Ok(FileWitness {
            identity,
            size: u64::from(info.nFileSizeHigh) << 32 | u64::from(info.nFileSizeLow),
            modified: u64::from(info.ftLastWriteTime.dwHighDateTime) << 32 | u64::from(info.ftLastWriteTime.dwLowDateTime),
        })
    }

    fn open_file(path: &Path, serial: u64, deadline: Instant) -> Check<(File, FileWitness)> {
        check_clock(deadline)?;
        let file = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_OPEN_NO_RECALL)
            .open(path).map_err(|_| DENIED)?;
        let witness = exact_file(&file, path, serial)?;
        Ok((file, witness))
    }

    pub(super) fn open_scratch(backup: &Backup, scratch: &Path, held: &File) -> Check<Connection> {
        const VFS: &str = "win32";
        const BAD_VFS: &str = "attachment_sidecar_scratch_identity_unavailable";
        if scratch.parent() != backup.target.parent() {
            return Err(BAD_VFS);
        }
        let owned = exact_file(held, scratch, backup.target_serial).map_err(|_| BAD_VFS)?;
        // Do not let SQLite choose a VFS or fall back to the untrusted DOS
        // route. This is the same ordinary Win32 implementation, explicitly
        // selected only for the sidecar lane on the exact held scratch path.
        let conn = Connection::open_with_flags_and_vfs(scratch,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX, VFS).map_err(|_| BAD_VFS)?;
        // SAFETY: conn owns the open SQLite handle. VFS_POINTER writes an
        // sqlite3_vfs pointer and stock Win32 GET_HANDLE writes a HANDLE.
        // Check the VFS before asking for its platform-specific out value.
        let same = unsafe {
            let db = conn.handle();
            let expected = ffi::sqlite3_vfs_find(c"win32".as_ptr());
            let mut vfs: *mut ffi::sqlite3_vfs = null_mut();
            let mut raw: HANDLE = null_mut();
            if db.is_null() || expected.is_null() || ffi::sqlite3_db_readonly(db, c"main".as_ptr()) != 1
                || ffi::sqlite3_file_control(db, c"main".as_ptr(), ffi::SQLITE_FCNTL_VFS_POINTER,
                        (&mut vfs as *mut *mut ffi::sqlite3_vfs).cast()) != ffi::SQLITE_OK
                || vfs != expected
                || ffi::sqlite3_file_control(db, c"main".as_ptr(), ffi::SQLITE_FCNTL_WIN32_GET_HANDLE,
                        (&mut raw as *mut HANDLE).cast()) != ffi::SQLITE_OK
                || raw.is_null() || raw == INVALID_HANDLE_VALUE
            {
                false
            } else {
                exact_file_raw(raw, scratch, backup.target_serial).is_ok_and(|live| live == owned)
            }
        };
        if !same {
            return Err(BAD_VFS);
        }
        super::super::db(conn.busy_timeout(Duration::from_millis(800)))?;
        super::super::db(conn.execute_batch(
            "PRAGMA trusted_schema=OFF;PRAGMA foreign_keys=ON;PRAGMA temp_store=MEMORY;PRAGMA query_only=ON;",
        ))?;
        Ok(conn)
    }

    fn hex(data: &[u8]) -> String {
        data.iter().map(|n| format!("{n:02x}")).collect()
    }

    pub(super) struct ManifestPin { file: File, before: FileWitness }

    fn authenticated_bytes(
        pin: &mut ManifestPin, manifest_path: &Path, serial: u64, digest_expected: &str, deadline: Instant,
    ) -> Check<Vec<u8>> {
        if pin.before.size > MANIFEST_LIMIT {
            return Err("attachment_sidecar_budget");
        }
        let mut raw = Vec::with_capacity(pin.before.size as usize);
        std::io::Read::by_ref(&mut pin.file).take(MANIFEST_LIMIT + 1)
            .read_to_end(&mut raw).map_err(|_| MISMATCH)?;
        check_clock(deadline)?;
        if raw.len() as u64 != pin.before.size || exact_file(&pin.file, manifest_path, serial)? != pin.before
            || hex(digest(&SHA256, &raw).as_ref()) != digest_expected
        {
            return Err("attachment_sidecar_manifest_mismatch");
        }
        Ok(raw)
    }

    fn authenticate_at(prepared: &Prepared, db_hash: &str, deadline: Instant) -> Check<AuthenticatedManifest> {
        prepared.anchors.confirm(deadline)?;
        let root = prepared.anchors.sidecar.leaf();
        let serial = root.identity.serial;
        let manifest_path = root.physical.join(MANIFEST_NAME);
        super::super::away_from_profile(&manifest_path)?;
        let (file, before) = open_file(&manifest_path, serial, deadline)?;
        let mut pin = ManifestPin { file, before };
        let raw = authenticated_bytes(&mut pin,&manifest_path,serial,&prepared.config.manifest_hash,deadline)?;
        // Authenticate the whole manifest before any attachment payload is opened.
        let (manifest, total) = parse(&raw, db_hash)?;
        Ok(AuthenticatedManifest { manifest, total, pin })
    }

    pub(super) fn authenticate(prepared: &Prepared, db_hash: &str) -> Check<AuthenticatedManifest> {
        authenticate_at(prepared,db_hash,Instant::now()+Duration::from_secs(120))
    }

    fn verify_files(
        prepared: &Prepared, db_hash: &str, auth: &AuthenticatedManifest, deadline: Instant,
    ) -> Check<Value> {
        let config = &prepared.config;
        let root = prepared.anchors.sidecar.leaf();
        let serial = root.identity.serial;
        let mut block = [0u8; 64 * 1024];
        for entry in &auth.manifest.files {
            let dir = root.child(&entry.file_id, deadline)?;
            let path = dir.physical.join(&entry.filename);
            super::super::away_from_profile(&path)?;
            let (mut file, before) = open_file(&path, serial, deadline)?;
            if entry.bytes != before.size {
                return Err(MISMATCH);
            }
            let mut hash = Context::new(&SHA256);
            let mut remaining = entry.bytes;
            while remaining != 0 {
                check_clock(deadline)?;
                let n = remaining.min(block.len() as u64) as usize;
                file.read_exact(&mut block[..n]).map_err(|_| MISMATCH)?;
                hash.update(&block[..n]);
                remaining -= n as u64;
            }
            let mut trailing = [0u8; 1];
            if file.read(&mut trailing).map_err(|_| MISMATCH)? != 0 || exact_file(&file, &path, serial)? != before
                || hex(hash.finish().as_ref()) != entry.sha256
            {
                return Err(MISMATCH);
            }
            dir.confirm()?;
        }
        prepared.anchors.confirm(deadline)?;
        Ok(json!({
            "version":1, "status":"verified_curated_files", "manifest_sha256":config.manifest_hash,
            "database_sha256":db_hash, "files_verified":auth.manifest.files.len(), "bytes_verified":auth.total,
            "database_coverage":"not_checked", "copied":false
        }))
    }

    pub(super) fn verify(prepared: &Prepared, db_hash: &str) -> Check<Value> {
        let deadline = Instant::now() + Duration::from_secs(120);
        let auth = authenticate_at(prepared,db_hash,deadline)?;
        verify_files(prepared,db_hash,&auth,deadline)
    }

    pub(super) fn verify_corroborated(
        prepared: &Prepared, db_hash: &str, mut auth: AuthenticatedManifest,
    ) -> Check<Value> {
        let deadline = Instant::now() + Duration::from_secs(120);
        prepared.anchors.confirm(deadline)?;
        if auth.manifest.database_sha256 != db_hash {
            return Err("attachment_sidecar_database_mismatch");
        }
        let root=prepared.anchors.sidecar.leaf();
        let path=root.physical.join(MANIFEST_NAME);
        super::super::away_from_profile(&path)?;
        // Same sealed manifest handle, authorized bytes and exact physical entry
        // immediately before the payload checks. The DB returns no paths here.
        auth.pin.file.seek(SeekFrom::Start(0)).map_err(|_| MISMATCH)?;
        authenticated_bytes(&mut auth.pin,&path,root.identity.serial,&prepared.config.manifest_hash,deadline)?;
        verify_files(prepared,db_hash,&auth,deadline)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_an_actual_volume_root_is_accepted_by_the_guid_parser() {
            let good = r"\\?\Volume{11111111-2222-3333-4444-555555555555}\";
            let bare = good.strip_suffix('\\').unwrap();
            assert_eq!(guid_root(good).as_deref(), Some(good));
            assert_eq!(guid_root(bare).as_deref(), Some(good));
            assert!(guid_root("D:\\").is_none());
            assert!(guid_root(&format!("{good}SUBST")).is_none());
            assert!(guid_root(&format!("{good}\\")).is_none());
            assert!(same_dos_root(r"\\?\D:\", "D:"));
            assert!(same_dos_root(r"\\?\D:", "D:"));
            assert!(!same_dos_root(r"\\?\D:\SUBST", "D:"));
        }
    }
}

pub(super) fn prepare(config: Sidecar, source: &Path, target: &Path) -> Check<Prepared> {
    #[cfg(windows)]
    {
        let anchors = windows::prepare(&config, source, target)?;
        Ok(Prepared { config, anchors })
    }
    #[cfg(not(windows))]
    { let _ = (config, source, target); Err("attachment_sidecar_windows_required") }
}

pub(super) fn backup(prepared: &Prepared) -> Check<Backup> {
    #[cfg(windows)]
    { windows::backup(prepared) }
    #[cfg(not(windows))]
    { let _ = prepared; Err("attachment_sidecar_windows_required") }
}

pub(super) fn authenticate(prepared: &Prepared, db_hash: &str) -> Check<AuthenticatedManifest> {
    #[cfg(windows)]
    { windows::authenticate(prepared,db_hash) }
    #[cfg(not(windows))]
    { let _ = (prepared,db_hash); Err("attachment_sidecar_windows_required") }
}

pub(super) fn verify_corroborated(
    prepared: &Prepared, db_hash: &str, auth: AuthenticatedManifest,
) -> Check<serde_json::Value> {
    #[cfg(windows)]
    { windows::verify_corroborated(prepared,db_hash,auth) }
    #[cfg(not(windows))]
    { let _ = (prepared,db_hash,auth); Err("attachment_sidecar_windows_required") }
}

pub(super) fn verify(prepared: &Prepared, db_hash: &str) -> Check<serde_json::Value> {
    #[cfg(windows)]
    { windows::verify(prepared, db_hash) }
    #[cfg(not(windows))]
    { let _ = (prepared, db_hash); Err("attachment_sidecar_windows_required") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_components_are_not_paths_devices_or_profile_data() {
        assert!(attachment_name("板书 截图.png"));
        assert!(attachment_name("plan.v1.pdf"));
        for forbidden in ["../file.pdf", "C:alt.pdf", "file.pdf:alt", ".env.txt", "hidden .", "CON.pdf",
            "LPT².txt", "nul .png", "name\\file.png", "passwords.txt", "document.exe", "account.json", "image.zip"] {
            assert!(!attachment_name(forbidden), "{forbidden}");
        }
        assert!(ordinary_windows_root(r"D:\Private\chatcoder-recovery-attachments-1"));
        assert!(!ordinary_windows_root(r"\\host\share\chatcoder-recovery-attachments-1"));
        assert!(!ordinary_windows_root(r"D:\Private\..\chatcoder-recovery-attachments-1"));
        assert!(ordinary_windows_root(r"D:\Private\clean.db"));
        assert!(!ordinary_windows_root(r"D:\Private\.\clean.db"));
        assert!(!ordinary_windows_root(r"D:\Private\clean.db:stream"));
        assert!(!ordinary_windows_root(r"D:\Private\AUX.db"));
    }

    #[test]
    fn pinned_manifest_grammar_rejects_ambiguity_and_cross_backup() {
        let db = "b".repeat(64);
        let file = serde_json::json!({"file_id":"0123456789abcdef","filename":"plan.pdf","bytes":0,"sha256":"a".repeat(64)});
        let valid = serde_json::json!({"version":1,"database_sha256":db,"files":[file]});
        assert_eq!(parse(valid.to_string().as_bytes(), &db).ok().unwrap().1, 0);
        assert_eq!(parse(valid.to_string().as_bytes(), &"c".repeat(64)).err(), Some("attachment_sidecar_database_mismatch"));
        let mut duplicate = valid.clone();
        duplicate["files"].as_array_mut().unwrap().push(file.clone());
        assert_eq!(parse(duplicate.to_string().as_bytes(), &db).err(), Some("invalid_attachment_sidecar_manifest"));
        let same_key = valid.to_string().replacen("\"version\":1", "\"version\":1,\"version\":1", 1);
        assert_eq!(parse(same_key.as_bytes(), &db).err(), Some("invalid_attachment_sidecar_manifest"));
        let mut raw_path = valid;
        raw_path["files"][0]["path"] = serde_json::json!("outside.pdf");
        assert_eq!(parse(raw_path.to_string().as_bytes(), &db).err(), Some("invalid_attachment_sidecar_manifest"));
    }
}
