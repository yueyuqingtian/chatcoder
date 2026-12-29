//! Audited, non-overwriting worktree changes. Windows only until other hosts
//! have an equivalent no-replace primitive and file-identity tests.
use super::*;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Id {
    serial: u64,
    index: u64,
}
#[derive(Clone, PartialEq, Eq)]
pub(super) struct Fingerprint {
    pub id: Id,
    pub hash: String,
    mode: u32,
}
impl Fingerprint {
    pub fn check(&self, path: &Path, limit: usize) -> Result<()> {
        if fingerprint(path, limit)?.0 != *self {
            return Err(changed());
        }
        Ok(())
    }
}
#[cfg(windows)]
pub(super) fn fold(name: &str) -> Result<String> {
    #[link(name = "normaliz")]
    unsafe extern "system" {
        fn NormalizeString(form: i32, src: *const u16, n: i32, dst: *mut u16, capacity: i32)
        -> i32;
    }
    let input = name
        .to_uppercase()
        .to_lowercase()
        .encode_utf16()
        .collect::<Vec<_>>();
    let mut out = vec![0u16; input.len() * 4 + 16];
    // SAFETY: both buffers are live, contain the supplied number of UTF-16
    // units, do not overlap and are bounded by the validated path length.
    let used = unsafe {
        NormalizeString(
            1,
            input.as_ptr(),
            input.len() as i32,
            out.as_mut_ptr(),
            out.len() as i32,
        )
    };
    if used <= 0 || used as usize > out.len() {
        return Err(denied());
    }
    String::from_utf16(&out[..used as usize]).map_err(|_| denied())
}
#[cfg(not(windows))]
pub(super) fn fold(_: &str) -> Result<String> {
    Err(denied())
}

#[cfg(windows)]
pub(super) fn identity(file: &File, directory: bool) -> Result<Id> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        GetFileInformationByHandle,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the owned handle is alive and info has the required layout.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
        || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
        || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (!directory && info.nNumberOfLinks != 1)
    {
        return Err(denied());
    }
    Ok(Id {
        serial: u64::from(info.dwVolumeSerialNumber),
        index: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    })
}
#[cfg(not(windows))]
pub(super) fn identity(_: &File, _: bool) -> Result<Id> {
    Err(denied())
}
fn handle(path: &Path, dir: bool) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        };
        options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        if dir {
            options.access_mode(FILE_READ_ATTRIBUTES);
        }
    }
    let f = options.open(path).map_err(io)?;
    identity(&f, dir)?;
    Ok(f)
}
fn dir_id(path: &Path) -> Result<Id> {
    identity(&handle(path, true)?, true)
}
pub(super) fn directory(path: &Path) -> Result<()> {
    if !path.is_absolute() || path.file_name().is_none() {
        return Err(denied());
    }
    #[cfg(windows)]
    if !matches!(path.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_)))
    {
        return Err(denied());
    }
    for p in path.ancestors() {
        if p.file_name().is_some() {
            dir_id(p)?;
        }
    }
    Ok(())
}
pub(super) fn same_volume(root: &Path, other: &Path) -> Result<()> {
    if dir_id(root)?.serial != dir_id(other)?.serial {
        return Err(denied());
    }
    Ok(())
}
pub(super) fn missing(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
        Err(e) => Err(io(e)),
    }
}
pub(super) fn fingerprint(path: &Path, max: usize) -> Result<(Fingerprint, Vec<u8>)> {
    let mut f = handle(path, false)?;
    let id = identity(&f, false)?;
    let meta = f.metadata().map_err(io)?;
    if !meta.is_file() || meta.permissions().readonly() {
        return Err(denied());
    }
    if meta.len() > max as u64 {
        return Err(too_large());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    std::io::Read::by_ref(&mut f)
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(io)?;
    let current = f.metadata().map_err(io)?;
    if bytes.len() != meta.len() as usize
        || current.len() != meta.len()
        || current.modified().ok() != meta.modified().ok()
        || identity(&f, false)? != id
    {
        return Err(changed());
    }
    #[cfg(windows)]
    let mode = {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x7
    };
    #[cfg(not(windows))]
    let mode = 0;
    Ok((
        Fingerprint {
            id,
            hash: digest(&bytes),
            mode,
        },
        bytes,
    ))
}
pub(super) fn write_new(path: &Path, data: &[u8]) -> Result<Fingerprint> {
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(io)?;
    let id = identity(&f, false)?;
    f.write_all(data).map_err(io)?;
    f.sync_all().map_err(io)?;
    drop(f);
    let proof = fingerprint(path, data.len())?.0;
    if proof.id != id || proof.hash != digest(data) {
        return Err(changed());
    }
    Ok(proof)
}
pub(super) fn remove_owned(path: &Path, id: Id) -> Result<()> {
    if identity(&handle(path, false)?, false)? != id {
        return Err(changed());
    }
    fs::remove_file(path).map_err(io)
}
pub(super) fn cleanup(dir: &Path) -> Result<()> {
    directory(dir)?;
    if !dir
        .file_name()
        .is_some_and(|s| s.to_string_lossy().starts_with("chatcoder-merge-"))
    {
        return Err(denied());
    }
    let mut entries = vec![];
    for row in fs::read_dir(dir).map_err(io)? {
        let row = row.map_err(io)?;
        let name = row.file_name().into_string().map_err(|_| denied())?;
        if !(matches!(
            name.as_str(),
            "plan.json" | "steps.jsonl" | "stage-index" | "commit-index" | "before-index"
        ) || ["before-", "after-", "undo-"].iter().any(|p| {
            name.strip_prefix(p)
                .is_some_and(|s| s.parse::<usize>().is_ok_and(|n| n < 128))
        })) {
            return Err(denied());
        }
        entries.push((name, identity(&handle(&row.path(), false)?, false)?));
    }
    entries.sort_by_key(|(name, _)| match name.as_str() {
        "plan.json" => 2,
        "steps.jsonl" => 1,
        _ => 0,
    });
    for (n, id) in entries {
        remove_owned(&dir.join(n), id)?;
    }
    fs::remove_dir(dir).map_err(io)
}
#[cfg(windows)]
fn move_new(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW};
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let a = wide(from);
    let b = wide(to);
    // SAFETY: live zero-terminated native paths. No REPLACE_EXISTING or COPY_ALLOWED.
    if unsafe { MoveFileExW(a.as_ptr(), b.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    Ok(())
}
#[cfg(not(windows))]
fn move_new(_: &Path, _: &Path) -> Result<()> {
    Err(denied())
}
pub(super) fn parent_path(
    root: &Path,
    name: &str,
    mut make: Option<&mut Vec<(PathBuf, Id)>>,
) -> Result<PathBuf> {
    let path = root.join(name);
    let parent = path
        .parent()
        .filter(|p| p.starts_with(root))
        .ok_or_else(denied)?;
    let mut dir = root.to_path_buf();
    for part in parent
        .strip_prefix(root)
        .map_err(|_| denied())?
        .components()
    {
        if !matches!(part, Component::Normal(_)) {
            return Err(denied());
        }
        dir.push(part);
        if missing(&dir)? {
            if let Some(list) = make.as_deref_mut() {
                fs::create_dir(&dir).map_err(io)?;
                list.push((dir.clone(), dir_id(&dir)?))
            } else {
                return Ok(path);
            }
        }
        same_volume(root, &dir)?;
    }
    Ok(path)
}
pub(super) fn expect(root: &Path, name: &str, bytes: Option<&[u8]>) -> Result<Option<Fingerprint>> {
    let p = parent_path(root, name, None)?;
    if missing(&p)? {
        return if bytes.is_none() {
            Ok(None)
        } else {
            Err(changed())
        };
    }
    let (f, actual) = fingerprint(&p, FILE_MAX)?;
    if Some(actual.as_slice()) != bytes || f.id.serial != dir_id(root)?.serial || f.mode != 0 {
        return Err(changed());
    }
    Ok(Some(f))
}
pub(super) struct Change {
    pub path: PathBuf,
    pub before: PathBuf,
    pub old: Option<Fingerprint>,
    new: Option<Fingerprint>,
    backed: bool,
    installed: bool,
}
pub(super) fn install(j: &Job, s: &mut State) -> Result<()> {
    for (n, e) in j.edits.iter().enumerate() {
        if e.result == e.old {
            continue;
        }
        let after = s.directory.join(format!("after-{n}"));
        let new = e
            .result
            .as_deref()
            .map(|bytes| write_new(&after, bytes))
            .transpose()?;
        let path = parent_path(&j.target.root, &e.name, Some(&mut s.made))?;
        let old = expect(&j.target.root, &e.name, e.old.as_deref())?;
        let before = s.directory.join(format!("before-{n}"));
        s.note("install", json!(n))?;
        s.changes.push(Change {
            path,
            before,
            old,
            new,
            backed: false,
            installed: false,
        });
        let edit = s.changes.last_mut().ok_or_else(changed)?;
        if let Some(old) = &edit.old {
            move_new(&edit.path, &edit.before)?;
            edit.backed = true;
            old.check(&edit.before, FILE_MAX)?;
        }
        if let Some(new) = &edit.new {
            move_new(&after, &edit.path)?;
            edit.installed = true;
            new.check(&edit.path, FILE_MAX)?;
        }
    }
    Ok(())
}
pub(super) fn recheck(j: &Job, s: &State) -> Result<()> {
    directory(&j.target.root)?;
    directory(&j.source.root)?;
    for e in &j.edits {
        if j.record.is_none() {
            expect(&j.source.root, &e.name, e.incoming.as_deref())?;
        }
        expect(&j.target.root, &e.name, e.result.as_deref())?;
    }
    for e in &s.changes {
        if let Some(proof) = &e.old {
            proof.check(&e.before, FILE_MAX)?
        }
        if let Some(proof) = &e.new {
            proof.check(&e.path, FILE_MAX)?
        }
    }
    s.original.check(&s.index, INDEX_MAX)
}
fn reverse(s: &State, n: usize, e: &Change) -> Result<()> {
    directory(e.path.parent().ok_or_else(denied)?)?;
    if e.installed {
        let proof = e.new.as_ref().ok_or_else(changed)?;
        proof.check(&e.path, FILE_MAX)?;
        let undo = s.directory.join(format!("undo-{n}"));
        move_new(&e.path, &undo)?;
        if proof.check(&undo, FILE_MAX).is_err() {
            move_new(&undo, &e.path)?;
            return Err(changed());
        }
    }
    if e.backed {
        move_new(&e.before, &e.path)?;
    }
    Ok(())
}
pub(super) fn rollback(s: &State) -> bool {
    let mut clean = true;
    for (n, e) in s.changes.iter().enumerate().rev() {
        if reverse(s, n, e).is_err() {
            clean = false
        }
    }
    for (d, id) in s.made.iter().rev() {
        if !dir_id(d).is_ok_and(|key| key == *id) || fs::remove_dir(d).is_err() {
            clean = false
        }
    }
    clean
}

#[cfg(windows)]
pub(super) fn replace_index(s: &State, expected: &Fingerprint) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;
    let backup = s.directory.join("before-index");
    if !missing(&backup)? {
        return Err(changed());
    }
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let target = wide(&s.index);
    let prepared = wide(&s.lock);
    let old = wide(&backup);
    s.original.check(&s.index, INDEX_MAX)?;
    expected.check(&s.lock, INDEX_MAX)?;
    // SAFETY: the paths are live, NUL-terminated buffers on the same local
    // volume. Preserve any intervening write in the separately checked backup.
    let ok = unsafe {
        ReplaceFileW(
            target.as_ptr(),
            prepared.as_ptr(),
            old.as_ptr(),
            0,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if ok == 0 {
        return Err(io(std::io::Error::last_os_error()));
    }
    s.original.check(&backup, INDEX_MAX)?;
    expected.check(&s.index, INDEX_MAX)?;
    for change in &s.changes {
        if let Some(proof) = &change.old {
            proof.check(&change.before, FILE_MAX)?
        }
    }
    Ok(())
}
#[cfg(not(windows))]
pub(super) fn replace_index(_: &State, _: &Fingerprint) -> Result<()> {
    Err(denied())
}
