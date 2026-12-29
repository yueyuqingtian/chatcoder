//! 协作对比仅看所属项目的磁盘、索引和 HEAD。授权查询结束即还连接，Git 与文件读取不在事务中。
use crate::{
    App, files, git,
    input::{Input, invalid, validation},
    store::*,
};
use std::path::{Path, PathBuf};
const CAP: u64 = 512 * 1024;
type Text = Result<Option<String>>;
fn large() -> Fault {
    fail(413, "文件超过 512 KB 对比上限，请在 Git 中查看差异片段")
}
fn ambiguous() -> Fault {
    fail(409, "存在未解决的冲突或路径不明确，请在 Git 中查看")
}
fn outside() -> Fault {
    fail(403, "路径位于当前项目之外")
}
fn repo_error() -> Fault {
    fail(409, "未找到可用版本，请刷新变更或查看工具报告")
}
pub(crate) fn named(root: &Path, name: &str) -> Result<PathBuf> {
    let raw = PathBuf::from(name.replace('\\', "/"));
    if name == "." || raw == root {
        return Err(fail(403, "不支持对比此路径"));
    }
    let rel = if raw.is_absolute() {
        let plain = PathBuf::from(files::plain(root));
        let relative = raw
            .strip_prefix(&plain)
            .or_else(|_| raw.strip_prefix(root))
            .map_err(|_| outside())?;
        files::relative(&files::display(relative))?
    } else {
        files::relative(name)?
    };
    if rel.iter().any(|p| p.eq_ignore_ascii_case(".git")) {
        return Err(fail(403, "不支持对比此路径"));
    }
    // 删除后的目标可能不存在；依次核对仍存在的父级，拒绝链接跳转。
    let mut target = root.to_owned();
    for piece in rel.iter() {
        target.push(piece);
        match target.symlink_metadata() {
            Ok(info) if info.file_type().is_symlink() => return Err(outside()),
            Ok(_) => {
                if !target
                    .canonicalize()
                    .is_ok_and(|p| p == target && p.starts_with(root))
                {
                    return Err(outside());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(outside()),
        }
    }
    Ok(target)
}
fn working(path: &Path) -> Text {
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(fail(403, "无法读取文件")),
    };
    if !meta.is_file() {
        return Err(fail(400, "仅支持文件对比"));
    }
    if meta.len() > CAP {
        return Err(large());
    }
    let (txt, len) = files::text(path)?;
    if len > CAP {
        return Err(large());
    }
    Ok(Some(txt))
}
type Objects<'a> = [Option<&'a str>; 2];
fn oid<'a>(mode: &str, hash: &'a str) -> Result<Option<&'a str>> {
    if !matches!(hash.len(), 40 | 64) || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ambiguous());
    }
    if hash.bytes().all(|b| b == b'0') && mode == "000000" {
        return Ok(None);
    }
    if !matches!(mode, "100644" | "100755") {
        return Err(fail(409, "不是常规文本文件，请在 Git 中查看"));
    }
    Ok(Some(hash))
}
// 一份 --raw 索引差异同时给出前后版本的对象名；后续只认它们，不再重读 HEAD 或索引。
fn staged<'a>(raw: &'a str, repo: &Path, root: &Path, rel: &str) -> Result<Objects<'a>> {
    let mut pieces = raw.split_terminator('\0');
    while let Some(meta) = pieces.next() {
        let marker = meta.strip_prefix(':').ok_or_else(ambiguous)?;
        let parts = marker.split_ascii_whitespace().collect::<Vec<_>>();
        if parts.len() != 5 {
            return Err(ambiguous());
        }
        let old = pieces.next().ok_or_else(ambiguous)?;
        let kind = parts[4].as_bytes().first().ok_or_else(ambiguous)?;
        let name = if matches!(*kind, b'R' | b'C') {
            pieces.next().ok_or_else(ambiguous)?
        } else {
            old
        };
        if name != rel {
            continue;
        }
        if *kind == b'U' || name.contains('\u{fffd}') || old.contains('\u{fffd}') {
            return Err(ambiguous());
        }
        if !repo.join(files::relative(old)?).starts_with(root) {
            return Err(outside());
        }
        return Ok([oid(parts[0], parts[2])?, oid(parts[1], parts[3])?]);
    }
    Err(fail(409, "该文件已不在暂存区，请刷新变更列表"))
}
fn index<'a>(raw: &'a str, rel: &str) -> Result<Objects<'a>> {
    if raw.is_empty() {
        return Ok([None, None]);
    }
    let (meta, path) = raw
        .strip_suffix('\0')
        .and_then(|s| s.split_once('\t'))
        .ok_or_else(ambiguous)?;
    if path != rel || path.contains('\u{fffd}') {
        return Err(ambiguous());
    }
    let p = meta.split_ascii_whitespace().collect::<Vec<_>>();
    if p.len() != 3 || p[2] != "0" {
        return Err(ambiguous());
    }
    Ok([oid(p[0], p[1])?, None])
}

fn binary() -> Fault {
    fail(415, "二进制或非 UTF-8 版本无法精确比较，请查看当前文件")
}
fn decode<'a>(data: &mut &'a [u8], hash: &str) -> Result<&'a str> {
    let newline = data
        .iter()
        .position(|b| *b == b'\n')
        .ok_or_else(repo_error)?;
    let header = std::str::from_utf8(&data[..newline]).map_err(|_| repo_error())?;
    let mut parts = header.split_ascii_whitespace();
    if parts.next() != Some(hash) || parts.next() != Some("blob") {
        return Err(repo_error());
    }
    let size = parts
        .next()
        .and_then(|n| n.parse::<usize>().ok())
        .ok_or_else(repo_error)?;
    if size > CAP as usize {
        return Err(large());
    }
    let body = &data[newline + 1..];
    if body.get(size) != Some(&b'\n') {
        return Err(repo_error());
    }
    let text = std::str::from_utf8(&body[..size]).map_err(|_| binary())?;
    if text.contains(['\0', '\u{fffd}']) {
        return Err(binary());
    }
    *data = &body[size + 1..];
    Ok(text)
}
async fn objects(
    repo: &Path,
    args: &[&str],
    stage: bool,
    lookup: impl for<'a> FnOnce(&'a str) -> Result<Objects<'a>>,
) -> Result<(Option<String>, Option<String>)> {
    let ([old, new], output) = git::metadata_then_objects(repo, args, 2 * CAP + 512, |data| {
        let data = if stage {
            data?
        } else {
            data.map_err(|_| ambiguous())?
        };
        let [old, new] = lookup(&data)?;
        let mut request = String::new();
        for hash in [old, new.filter(|h| Some(*h) != old)].iter().flatten() {
            request.push_str(hash);
            request.push('\n');
        }
        Ok((
            [old.map(str::to_owned), new.map(str::to_owned)],
            request.into_bytes(),
        ))
    })
    .await?;
    let (old, new) = (old.as_deref(), new.as_deref());
    let raw = output.map_err(|e| {
        if e.0.as_u16() == 413 {
            large()
        } else {
            repo_error()
        }
    })?;
    let mut rest = raw.as_slice();
    let before = old
        .map(|h| decode(&mut rest, h))
        .transpose()?
        .map(str::to_owned);
    let after = if old == new {
        before.clone()
    } else {
        new.map(|h| decode(&mut rest, h))
            .transpose()?
            .map(str::to_owned)
    };
    if !rest.is_empty() {
        return Err(repo_error());
    }
    Ok((before, after))
}
async fn index_blob(repo: &Path, rel: &str) -> Text {
    let args = ["ls-files", "--stage", "-z", "--", rel];
    Ok(objects(repo, &args, false, |data| index(data, rel))
        .await?
        .0)
}
pub async fn compare(app: &App, i: &Input) -> Result {
    let int = |key: &str| {
        i.int(key)?
            .ok_or_else(|| invalid("query", key, "missing", V::Null))
    };
    let pid = int("project_id")?;
    let rid = int("room_id")?;
    let name = files::required(i, "path")?.to_owned();
    let stage = i.flag("staged")?;
    if name.is_empty() {
        return Err(invalid("query", "path", "string_too_short", json!("")));
    }
    if name.chars().count() > 2048 {
        return Err(validation(
            "query",
            "path",
            json!(name),
            "string_too_long",
            "String should have at most 2048 characters".into(),
            Some(json!({"max_length":2048})),
        ));
    }
    let source=app.db.run(false,move|c|{
    let(owner,root)=c.query_row("SELECT r.project_id,p.path FROM collaboration_rooms r LEFT JOIN projects p ON p.id=r.project_id WHERE r.id=?",[rid],
       |r|Ok((r.get::<_,Option<i64>>(0)?,r.get::<_,Option<String>>(1)?))).optional()?.ok_or_else(||fail(404,"协作会话不存在"))?;
    if owner!=Some(pid){return Err(fail(403,"项目不属于此协作会话"))}
    root.filter(|s|!s.is_empty()).ok_or_else(||fail(404,"项目目录不存在"))
 }).await?;
    let (root, target, parent) = tokio::task::spawn_blocking(move || {
        let root = Path::new(&source)
            .canonicalize()
            .ok()
            .filter(|p| p.is_dir())
            .ok_or_else(|| fail(404, "项目目录不存在"))?;
        let target = named(&root, &name)?;
        let prior = target
            .ancestors()
            .skip(1)
            .find(|p| p.is_dir() && p.starts_with(&root))
            .ok_or_else(outside)?
            .to_owned();
        Ok::<_, Fault>((root, target, prior))
    })
    .await
    .map_err(|_| repo_error())??;
    let repo = git::top(&parent)
        .await
        .map_err(|e| Fault(axum::http::StatusCode::CONFLICT, e.1))?;
    let rel = files::display(
        target
            .strip_prefix(&repo)
            .map_err(|_| fail(403, "文件不在项目仓库中"))?,
    );
    let path = files::display(target.strip_prefix(&root).map_err(|_| outside())?);
    let (before, after) = if stage {
        let args = [
            "diff",
            "--cached",
            "--raw",
            "--no-abbrev",
            "--no-ext-diff",
            "--no-textconv",
            "--find-renames",
            "-z",
            "--",
        ];
        objects(&repo, &args, true, |data| staged(data, &repo, &root, &rel)).await?
    } else {
        let read = async move {
            tokio::task::spawn_blocking(move || working(&target))
                .await
                .map_err(|_| repo_error())?
        };
        tokio::try_join!(index_blob(&repo, &rel), read)?
    };
    if before.is_none() && after.is_none() {
        return Err(repo_error());
    }
    Ok(
        json!({"before":before,"after":after,"path":path,"deleted":after.is_none(),"truncated":false}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parse_batch_frame() {
        let mut data = b"abcd blob 3\na\nb\nefgh blob 0\n\n".as_slice();
        assert_eq!(decode(&mut data, "abcd").unwrap(), "a\nb");
        assert_eq!(decode(&mut data, "efgh").unwrap(), "");
        assert!(data.is_empty());
        for sample in [
            b"abcd blob 2\na\n".as_slice(),
            b"abcd blob 1\n\0\n",
            b"abcd missing\n",
            b"abcd tree 0\n\n",
            b"abcd blob 1\na!",
            b"abcd blob 524289\n",
        ] {
            let mut data = sample;
            assert!(decode(&mut data, "abcd").is_err());
        }
    }
    #[test]
    fn parse_raw_names() {
        let project = Path::new("project");
        let hash = "0123456789abcdef".repeat(4);
        let payload = format!(":100644 100644 {hash} {hash} R100\0old name\0new name\0");
        assert_eq!(
            staged(&payload, project, project, "new name").unwrap(),
            [Some(hash.as_str()), Some(hash.as_str())]
        );
        assert!(staged(&payload, project, project, "old name").is_err());
        assert!(staged(&payload, project, &project.join("sub"), "new name").is_err());
        let multi = format!("100644 {hash} 1\tname\x00100644 {hash} 2\tname\0");
        assert!(index(&multi, "name").is_err());
    }
}
