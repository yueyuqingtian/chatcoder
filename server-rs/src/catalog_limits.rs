//! Resource bounds for unpaginated catalog responses. Never publish partial JSON.
use crate::store::{Fault, Result, fail};
use std::{
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};

const MIB: usize = 1 << 20;
pub(super) const MAX_ROWS: usize = 100_000;
pub(super) const MAX_BATCH: usize = 64 * MIB;
pub(super) const MAX_ROW: usize = 8 * MIB;
pub(super) const MAX_META: usize = MIB;
pub(super) const MAX_LINKED: usize = 8 * MIB;
pub(super) const MAX_LINKS: usize = 2048;
pub(super) const MAX_PROBES: usize = 32_768;
const MAX_BODY: usize = 128 * MIB;

pub(super) fn large() -> Fault {
    fail(
        413,
        "目录或条目超出安全读取上限，请使用 summary=true 摘要、source 筛选或 id 单项查询",
    )
}

// Include reserved capacity in the cap; the allocator may otherwise double
// the previous allocation even when the logical length is still in bounds.
pub(super) fn reserve<T>(v: &mut Vec<T>, count: usize, available: usize) -> Result<()> {
    let maximum = available / size_of::<T>();
    let wanted = v.len().checked_add(count).ok_or_else(large)?;
    if wanted > maximum {
        return Err(large());
    }
    if wanted > v.capacity() {
        let next = wanted.max(v.capacity().saturating_mul(2)).min(maximum);
        v.try_reserve_exact(next - v.len()).map_err(|_| large())?;
    }
    if v.capacity() > maximum {
        return Err(large());
    }
    Ok(())
}

pub(super) struct Body {
    bytes: Vec<u8>,
    limit: usize,
}
impl Body {
    pub(super) fn new(estimate: usize) -> Result<Self> {
        let mut bytes = vec![];
        reserve(&mut bytes, estimate.min(MAX_BODY), MAX_BODY)?;
        Ok(Self {
            bytes,
            limit: MAX_BODY,
        })
    }
    pub(super) fn put(&mut self, bytes: &[u8]) -> Result<()> {
        reserve(&mut self.bytes, bytes.len(), self.limit)?;
        self.bytes.extend_from_slice(bytes);
        Ok(())
    }
    pub(super) fn finish(self) -> Vec<u8> {
        self.bytes
    }
}
impl Write for Body {
    fn write(&mut self, src: &[u8]) -> std::io::Result<usize> {
        self.put(src)
            .map_err(|_| std::io::Error::other("catalog output limit"))?;
        Ok(src.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
pub(super) fn encode_error(e: serde_json::Error) -> Fault {
    if e.is_io() {
        large()
    } else {
        fail(500, "目录响应序列化失败")
    }
}

// Count nesting and separators outside strings before creating a JSON tree.
// serde_json is still responsible for syntax and escape validation.
pub(super) fn bound_json(raw: &[u8]) -> Result<()> {
    if raw.len() > MAX_META {
        return Err(large());
    }
    let (mut quoted, mut escape) = (false, false);
    let (mut depth, mut tokens) = (0usize, 0usize);
    for &b in raw {
        if quoted {
            if escape {
                escape = false
            } else if b == b'\\' {
                escape = true
            } else if b == b'"' {
                quoted = false
            }
            continue;
        }
        match b {
            b'"' => quoted = true,
            b'[' | b'{' => {
                depth += 1;
                tokens += 1
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            b',' => tokens += 1,
            _ => {}
        }
        if depth > 64 || tokens > 16_384 {
            return Err(large());
        }
    }
    Ok(())
}

fn local_markdown(path: &Path) -> bool {
    if !path.is_absolute()
        || path.as_os_str().len() > 4096
        || !path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("md"))
    {
        return false;
    }
    #[cfg(windows)]
    {
        use std::path::Prefix;
        use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return false;
        };
        let Prefix::Disk(letter) = prefix.kind() else {
            return false;
        };
        let root = [letter as u16, 58, 92, 0];
        // SAFETY: four UTF-16 units for a drive root plus its terminating NUL.
        if !matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3 | 5 | 6) {
            return false;
        }
    }
    let mut current = PathBuf::new();
    for (depth, part) in path.components().enumerate() {
        if depth > 128 {
            return false;
        }
        match part {
            Component::RootDir | Component::Prefix(_) => {
                current.push(part);
                continue;
            }
            Component::Normal(n) if !n.to_string_lossy().contains(':') => current.push(n),
            _ => return false,
        }
        let Ok(metadata) = current.symlink_metadata() else {
            return false;
        };
        if metadata.is_symlink() {
            return false;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return false;
            }
        }
    }
    true
}

pub(super) fn linked(file: &str, budget: &mut usize, probes: &mut usize) -> Result<Option<String>> {
    if file.is_empty() || file.len() > 4096 {
        return Ok(None);
    }
    let path = Path::new(file);
    // Reserve one potential metadata lookup per component, plus drive type,
    // final metadata, open and handle metadata. Missing/empty files still cost work.
    let cost = path.components().take(129).count() + 4;
    *probes = probes.checked_sub(cost).ok_or_else(large)?;
    if !local_markdown(path) {
        return Ok(None);
    }
    let Ok(meta) = path.symlink_metadata() else {
        return Ok(None);
    };
    if !meta.is_file() {
        return Ok(None);
    }
    let cap = (*budget).min(MIB);
    if meta.len() > cap as u64 {
        return Err(large());
    }
    let mut open = std::fs::OpenOptions::new();
    open.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        open.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let Ok(handle) = open.open(path) else {
        return Ok(None);
    };
    let Ok(verified) = handle.metadata() else {
        return Ok(None);
    };
    if !verified.is_file() {
        return Ok(None);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if verified.file_attributes() & 0x400 != 0 {
            return Ok(None);
        }
    }
    let mut bytes = vec![];
    if handle.take(cap as u64 + 1).read_to_end(&mut bytes).is_err() {
        return Ok(None);
    }
    if bytes.len() > cap {
        return Err(large());
    }
    *budget -= bytes.len();
    Ok(Some(String::from_utf8_lossy(&bytes).replace("\r\n", "\n")))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn escaped_output_cannot_grow_past_cap() {
        let mut body = Body {
            bytes: vec![],
            limit: 64,
        };
        let fault = serde_json::to_writer(&mut body, &"\n\0".repeat(128))
            .map_err(encode_error)
            .unwrap_err();
        assert_eq!(fault.0.as_u16(), 413);
        assert!(body.bytes.capacity() <= 64);
        let mut bytes = Vec::<u64>::new();
        assert!(reserve(&mut bytes, 3, 16).is_err());
        assert_eq!(bytes.capacity(), 0);
    }
    #[test]
    fn nesting_nodes_and_json_strings() {
        assert_eq!(bound_json(&[b'['; 65]).unwrap_err().0.as_u16(), 413);
        assert_eq!(bound_json(&[b','; 16_385]).unwrap_err().0.as_u16(), 413);
        assert_eq!(
            bound_json(&vec![b' '; MAX_META + 1])
                .unwrap_err()
                .0
                .as_u16(),
            413
        );
        bound_json(&serde_json::to_vec(&r#"" \\ [,{"#.repeat(200)).unwrap()).unwrap();
    }
    #[test]
    fn nonlocal_paths_are_not_opened() {
        for file in [
            "relative.md",
            "../file.md",
            r"\\server\share\note.md",
            r"\\?\C:\note.md",
            "https://example.invalid/note.md",
        ] {
            assert!(!local_markdown(Path::new(file)));
        }
    }
}
