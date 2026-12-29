//! plan-20261217-kernel：只保留本次 CLI 确认的原线程记录，绝不复制整个 CLI 配置或日用会话。
use crate::{desktop_profile::single_file, key_vault, room_live, store::*};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;
const MAX: u64 = 16 * 1024 * 1024;
fn missing() -> Fault {
    fail(409, "未能核对原线程记录，请选择摘要续接")
}
fn safe_id(s: &str) -> bool {
    (1..=96).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}
fn filename(root: &Path, rid: i64, id: &str) -> Result<PathBuf> {
    let key = id
        .strip_prefix("codex:")
        .filter(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(missing)?;
    Ok(root.join(format!("room-{rid}-{key}.ccr")))
}
fn binding(rid: i64, id: &str) -> String {
    format!("chatcoder/room-history/v1/{rid}/{id}")
}
pub fn discard(root: &Path, rid: i64, id: &str) {
    if let Ok(path) = filename(root, rid, id)
        && single_file(&path)
    {
        let _ = fs::remove_file(path);
    }
}
fn relative(thread: &str, name: &str) -> Result<PathBuf> {
    let parts: Vec<_> = name.split('/').collect();
    if !safe_id(thread)
        || parts.len() != 5
        || parts[0] != "sessions"
        || parts[1..4]
            .iter()
            .zip([4, 2, 2])
            .any(|(s, n)| s.len() != n || !s.bytes().all(|b| b.is_ascii_digit()))
        || !parts[4].starts_with("rollout-")
        || !parts[4].ends_with(&format!("-{thread}.jsonl"))
        || parts[4].len() > 200
        || !parts[4]
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || b"._-".contains(&v))
    {
        return Err(missing());
    }
    Ok(parts.iter().collect())
}
pub fn save(root: &Path, rid: i64, home: &Path, thread: &str, file: &Path) -> Result<String> {
    let name = file
        .strip_prefix(home)
        .map_err(|_| missing())?
        .to_str()
        .ok_or_else(missing)?
        .replace('\\', "/");
    if home.join(relative(thread, &name)?) != file
        || !single_file(file)
        || fs::metadata(file).map_err(|_| missing())?.len() > MAX
    {
        return Err(missing());
    }
    let raw = Zeroizing::new(fs::read(file).map_err(|_| missing())?);
    if raw.is_empty() || raw.len() as u64 > MAX {
        return Err(missing());
    }
    let mut data = Zeroizing::new(format!("{thread}\n{name}\n").into_bytes());
    data.extend_from_slice(&raw);
    let id = format!("codex:{}", room_live::key()?);
    let sealed = key_vault::room_history(&binding(rid, &id), &data, true)?;
    let mut stage = tempfile::NamedTempFile::new_in(root).map_err(|_| missing())?;
    stage
        .write_all(&sealed)
        .and_then(|_| stage.as_file().sync_all())
        .map_err(|_| missing())?;
    stage
        .persist_noclobber(filename(root, rid, &id)?)
        .map_err(|_| missing())?;
    Ok(id)
}
pub fn restore(root: &Path, rid: i64, home: &Path, id: &str) -> Result<(String, PathBuf)> {
    let file = filename(root, rid, id)?;
    if !single_file(&file) || fs::metadata(&file).map_err(|_| missing())?.len() > MAX + 1024 * 1024
    {
        return Err(missing());
    }
    let raw = fs::read(file).map_err(|_| missing())?;
    let data = key_vault::room_history(&binding(rid, id), &raw, false).map_err(|_| missing())?;
    let mut fields = data.splitn(3, |b| *b == b'\n');
    let thread = std::str::from_utf8(fields.next().ok_or_else(missing)?).map_err(|_| missing())?;
    let name = std::str::from_utf8(fields.next().ok_or_else(missing)?).map_err(|_| missing())?;
    let bytes = fields
        .next()
        .filter(|v| !v.is_empty())
        .ok_or_else(missing)?;
    let file = home.join(relative(thread, name)?);
    let parent = file.parent().ok_or_else(missing)?;
    fs::create_dir_all(parent).map_err(|_| missing())?;
    if !crate::desktop_profile::ordinary(parent) {
        return Err(missing());
    }
    fs::File::create_new(&file)
        .and_then(|mut f| f.write_all(bytes))
        .map_err(|_| missing())?;
    Ok((thread.to_owned(), file))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_other_thread_or_arbitrary_file() {
        assert!(relative("abc", "sessions/2026/12/17/rollout-test-abc.jsonl").is_ok());
        for path in [
            "auth.json",
            "sessions/2026/12/../rollout-test-abc.jsonl",
            "sessions/2026/12/17/rollout-test-other.jsonl",
        ] {
            assert!(relative("abc", path).is_err());
        }
    }
}
