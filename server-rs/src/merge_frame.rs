//! 已登记工作树的对象与本地覆盖视图。只读，不建临时提交、不改索引、不运行合并驱动。
use crate::{comparison, files, git, store::*};
use std::{
    collections::{BTreeMap, HashMap},
    fs::File,
    io::Read,
    path::Path,
};
const FILE: usize = 512 * 1024;
const MAX: usize = 8 * 1024 * 1024;
pub type Bytes = Option<Vec<u8>>;
pub type Frame = [Bytes; 3];
pub type Frames = BTreeMap<String, Frame>;
pub fn invalid() -> Fault {
    fail(409, "无法取得一致的工作树版本，请刷新后再试")
}
fn large() -> Fault {
    fail(413, "比较内容超过限制，请缩小范围后再试")
}
fn cap(len: usize, budget: &mut usize) -> Result<()> {
    if len > FILE || len > *budget {
        return Err(large());
    }
    *budget -= len;
    Ok(())
}
pub fn path_ok(name: &str) -> Result<()> {
    let rel = files::relative(name)?;
    if name.contains('\u{fffd}')
        || name.chars().any(char::is_control)
        || files::display(&rel) != name
        || name.split('/').any(|n| {
            n.is_empty()
                || n.ends_with([' ', '.'])
                || n.eq_ignore_ascii_case(".git")
                || n.eq_ignore_ascii_case(".chatcoder")
                || n.to_ascii_lowercase().starts_with(".env")
        })
    {
        return Err(fail(403, "该路径不允许比较"));
    }
    Ok(())
}
pub fn hash(oid: &str) -> Result<&str> {
    if !matches!(oid.len(), 40 | 64)
        || !oid.bytes().all(|b| b.is_ascii_hexdigit())
        || oid.bytes().all(|b| b == b'0')
    {
        return Err(invalid());
    }
    Ok(oid)
}
fn regular(mode: &str) -> Result<()> {
    if !matches!(mode, "100644" | "100755") {
        return Err(fail(409, "仅支持常规文件，链接、子模块请用 Git 检查"));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Source {
    Object(String),
    Disk,
    Gone,
}
type Sources = BTreeMap<String, [Source; 3]>;
fn plan(index: &mut Sources, changed: &str, side: usize) -> Result<()> {
    let mut raw = changed.split_terminator('\0');
    while let Some(header) = raw.next() {
        let name = raw.next().ok_or_else(invalid)?;
        if name == ".chatcoder" || name.starts_with(".chatcoder/") {
            continue;
        }
        path_ok(name)?;
        let fields = header
            .strip_prefix(':')
            .ok_or_else(invalid)?
            .split_ascii_whitespace()
            .collect::<Vec<_>>();
        if fields.len() != 5 || !matches!(fields[4], "A" | "D" | "M") {
            return Err(invalid());
        }
        let base = if fields[0] == "000000" {
            Source::Gone
        } else {
            regular(fields[0])?;
            Source::Object(hash(fields[2])?.into())
        };
        let new = if fields[1] == "000000" {
            Source::Gone
        } else {
            regular(fields[1])?;
            if fields[3].bytes().all(|b| b == b'0') {
                Source::Disk
            } else {
                Source::Object(hash(fields[3])?.into())
            }
        };
        if side == 2 && !index.contains_key(name) {
            continue;
        }
        let frame = index
            .entry(name.into())
            .or_insert_with(|| [base.clone(), base.clone(), base.clone()]);
        if frame[0] != base {
            return Err(invalid());
        }
        frame[side] = new;
        if index.len() > 384 {
            return Err(large());
        }
    }
    Ok(())
}
fn untracked(index: &mut Sources, paths: &[String], side: usize, want: Option<&str>) -> Result<()> {
    for name in paths {
        if name == ".chatcoder"
            || name.starts_with(".chatcoder/")
            || want.is_some_and(|w| w != name)
            || (side == 2 && !index.contains_key(name))
        {
            continue;
        }
        path_ok(name)?;
        let frame = index
            .entry(name.clone())
            .or_insert([Source::Gone, Source::Gone, Source::Gone]);
        frame[side] = Source::Disk;
        if index.len() > 384 {
            return Err(large());
        }
    }
    Ok(())
}
async fn diff(dir: &Path, base: &str, want: Option<&str>) -> Result<String> {
    let mut args = vec![
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--raw",
        "--no-abbrev",
        "--no-renames",
        "-z",
        base,
        "--",
    ];
    if let Some(name) = want {
        args.push(name);
    }
    git::run(dir, &args).await
}
async fn base_at(dir: &Path, base: &str, name: &str) -> Result<Source> {
    let raw = git::run(dir, &["ls-tree", "-z", base, "--", name]).await?;
    if raw.is_empty() {
        return Ok(Source::Gone);
    }
    let (info, p) = raw
        .strip_suffix('\0')
        .and_then(|s| s.split_once('\t'))
        .ok_or_else(invalid)?;
    if p != name {
        return Err(invalid());
    }
    let parts = info.split_ascii_whitespace().collect::<Vec<_>>();
    if parts.len() != 3 || parts[1] != "blob" {
        return Err(invalid());
    }
    regular(parts[0])?;
    Ok(Source::Object(hash(parts[2])?.into()))
}

fn frame_bytes<'a>(data: &mut &'a [u8], oid: &str) -> Result<&'a [u8]> {
    let (head, body) = data.split_at(data.iter().position(|b| *b == b'\n').ok_or_else(invalid)?);
    let h = std::str::from_utf8(head)
        .map_err(|_| invalid())?
        .split_ascii_whitespace()
        .collect::<Vec<_>>();
    if h.len() != 3 || h[0] != oid || h[1] != "blob" {
        return Err(invalid());
    }
    let size = h[2].parse::<usize>().map_err(|_| invalid())?;
    if size > FILE {
        return Err(large());
    }
    if body.get(size + 1) != Some(&b'\n') {
        return Err(invalid());
    }
    *data = &body[size + 2..];
    Ok(&body[1..size + 1])
}
fn load(dir: &Path, name: &str, budget: &mut usize) -> Result<Vec<u8>> {
    let path = comparison::named(dir, name)?;
    let f = File::open(path).map_err(|_| invalid())?;
    let stat = f.metadata().map_err(|_| invalid())?;
    if !stat.is_file() {
        return Err(invalid());
    }
    let mut buf = Vec::new();
    f.take(FILE as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|_| invalid())?;
    cap(buf.len(), budget)?;
    if stat.len() != buf.len() as u64 {
        return Err(invalid());
    }
    Ok(buf)
}
pub async fn collect(
    ours: (&Path, &[String]),
    theirs: (&Path, &[String]),
    base: &str,
    want: Option<&str>,
) -> Result<Frames> {
    let (left, right) = tokio::try_join!(diff(ours.0, base, want), diff(theirs.0, base, want))?;
    let mut index = Sources::new();
    if let Some(name) = want {
        path_ok(name)?;
        let s = base_at(ours.0, base, name).await?;
        index.insert(name.into(), [s.clone(), s.clone(), s]);
    }
    plan(&mut index, &right, 1)?;
    untracked(&mut index, theirs.1, 1, want)?;
    plan(&mut index, &left, 2)?;
    untracked(&mut index, ours.1, 2, want)?;
    let ids = index
        .values()
        .flatten()
        .filter_map(|s| match s {
            Source::Object(id) => Some(id.to_owned()),
            _ => None,
        })
        .collect::<std::collections::BTreeSet<_>>();
    let mut objects = HashMap::new();
    if !ids.is_empty() {
        let mut input = String::new();
        for oid in &ids {
            input.push_str(oid);
            input.push('\n');
        }
        let batch = git::bounded(
            ours.0,
            &["cat-file", "--batch"],
            Some(input.as_bytes()),
            (MAX + 131072) as u64,
        )
        .await?;
        let mut rest = batch.as_slice();
        for oid in ids {
            let bytes = frame_bytes(&mut rest, &oid)?;
            objects.insert(oid, bytes.to_vec());
        }
        if !rest.is_empty() {
            return Err(invalid());
        }
    }
    let dirs = [ours.0.to_owned(), theirs.0.to_owned(), ours.0.to_owned()];
    tokio::task::spawn_blocking(move || {
        let mut budget = MAX;
        let mut output = Frames::new();
        for (name, sources) in index {
            let mut frame = [None, None, None];
            for (idx, s) in sources.iter().enumerate() {
                frame[idx] = match s {
                    Source::Object(oid) => {
                        let data = objects.get(oid).ok_or_else(invalid)?;
                        cap(data.len(), &mut budget)?;
                        Some(data.clone())
                    }
                    Source::Disk => Some(load(&dirs[idx], &name, &mut budget)?),
                    Source::Gone => None,
                }
            }
            output.insert(name, frame);
        }
        Ok(output)
    })
    .await
    .map_err(|_| invalid())?
}
