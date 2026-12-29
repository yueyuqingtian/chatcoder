//! Stream one archive into a private staging area on the destination volume.
//! Publish only a validated, inactive version and never evaluate its contents.
use super::{library, local, random, valid_name};
use crate::{
    input::{Input, invalid},
    microapps::blocked,
    microvalidate::{self, ID, IDENT, VERSION, text},
    store::*,
};
use axum::{
    body::Bytes,
    extract::{FromRequest, Multipart, Request},
};
use std::{
    fs::{self, File},
    io::{self, BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tokio::sync::{Semaphore, mpsc};

const MB: u64 = 1024 * 1024;
const MAX_BYTES: u64 = 100 * MB;
static UPLOADS: Semaphore = Semaphore::const_new(2);
static PUBLISH: Mutex<()> = Mutex::new(());
const OVERSIZE: &str = "上传包超过 100MB 上限（§6.4 体积表），已中止导入";

struct Stage(PathBuf);
impl Drop for Stage {
    fn drop(&mut self) {
        if local(&self.0).is_ok() {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}
fn busy() -> Fault {
    fail(503, "微应用库写入繁忙")
}
fn io_error(_: io::Error) -> Fault {
    fail(500, "微应用库读写失败")
}
fn corrupt() -> Fault {
    fail(422, "压缩包解压失败：File is not a zip file")
}

enum Part {
    Data(Bytes),
    Commit(u64),
}
async fn receive(req: Request, tx: mpsc::Sender<Part>) -> Result<()> {
    let mut form = Multipart::from_request(req, &())
        .await
        .map_err(|_| invalid("body", "file", "missing", V::Null))?;
    let bad = |e: axum::extract::multipart::MultipartError| {
        if e.status().as_u16() == 413 {
            fail(413, OVERSIZE)
        } else {
            fail(400, "上传数据不完整")
        }
    };
    let mut found = false;
    let mut total = 0;
    while let Some(mut field) = form.next_field().await.map_err(bad)? {
        if field.name() != Some("file") {
            continue;
        }
        if found {
            return Err(fail(400, "每次只能导入一个压缩包"));
        }
        found = true;
        while let Some(chunk) = field.chunk().await.map_err(bad)? {
            total += chunk.len() as u64;
            if total > MAX_BYTES {
                return Err(fail(413, OVERSIZE));
            }
            tx.send(Part::Data(chunk)).await.map_err(|_| busy())?;
        }
    }
    if !found {
        return Err(invalid("body", "file", "missing", V::Null));
    }
    if total == 0 {
        return Err(fail(422, "上传内容为空，未导入任何内容"));
    }
    tx.send(Part::Commit(total)).await.map_err(|_| busy())?;
    Ok(())
}
pub(super) async fn upload(req: Request) -> Result {
    let permit = UPLOADS.try_acquire().map_err(|_| busy())?;
    let (tx, rx) = mpsc::channel(4);
    let writer = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        stage(rx)
    });
    let received = tokio::time::timeout(Duration::from_secs(120), receive(req, tx))
        .await
        .map_err(|_| fail(408, "导入上传超时"))?;
    let written = writer.await.map_err(|_| fail(500, "微应用导入异常"))?;
    match written {
        Ok(Some(result)) => Ok(result),
        Ok(None) => {
            received?;
            Err(fail(400, "上传未完成"))
        }
        Err(err) => Err(err),
    }
}

fn stage(mut rx: mpsc::Receiver<Part>) -> Result<Option<V>> {
    let root = library()?;
    let base = root.join(".import-tmp");
    local(&base)?;
    fs::create_dir_all(&base).map_err(io_error)?;
    let tmp = base.join(format!("import-{}", random()?));
    fs::create_dir(&tmp).map_err(io_error)?;
    let stage = Stage(tmp);
    let archive = stage.0.join("package.zip");
    let mut out = BufWriter::new(File::create_new(&archive).map_err(io_error)?);
    let size = loop {
        match rx.blocking_recv() {
            Some(Part::Data(bytes)) => out.write_all(&bytes).map_err(io_error)?,
            Some(Part::Commit(size)) => break size,
            None => return Ok(None), // disconnected/failed upload is never committed
        }
    };
    out.flush().map_err(io_error)?;
    drop(out);
    let unpack = stage.0.join("unpacked");
    fs::create_dir(&unpack).map_err(io_error)?;
    extract(&archive, &unpack, (300 * MB).max(4 * size))?;
    let package = find_root(&unpack)?;
    let manifest = crate::microapps::read(&package, "manifest.json")
        .map(|pair| pair.0)
        .ok_or_else(|| fail(422, "包内缺少 manifest.json，或它不是可解析的 JSON 对象"))?;
    let id = text(&manifest["appId"]).trim();
    let ver = text(&manifest["version"]).trim();
    if !IDENT.is_match(id) {
        return Err(fail(
            422,
            format!("包内 manifest.appId 非法：'{id}'（须匹配 {ID}，D26）"),
        ));
    }
    if !VERSION.is_match(ver) {
        return Err(fail(
            422,
            format!("包内 manifest.version 非法：'{ver}'（期望 1.2.3 形式，§6.4）"),
        ));
    }
    let app = root.join(id);
    let target = app.join(ver);
    local(&target)?;
    let conflict = || {
        fail(
            409,
            format!(
                "{id}@{ver} 已存在（{}）：先删除该版本（DELETE /api/microapps/{id}/{ver}）或升版本后再导入",
                target.display()
            ),
        )
    };
    if target.exists() {
        return Err(conflict());
    }
    let dir = stage.0.join("stage");
    fs::create_dir(&dir).map_err(io_error)?;
    let staged = dir.join(ver);
    fs::rename(&package, &staged).map_err(io_error)?;
    let issues = check_manifest(&manifest, id, &staged);
    if !issues.is_empty() {
        return Err(invalid_manifest(issues));
    }
    let origin = json!({"source":"import","importedAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs,false)});
    let mut meta =
        serde_json::to_string_pretty(&origin).map_err(|_| fail(500, "来源信息写入失败"))?;
    if cfg!(windows) {
        meta = meta.replace('\n', "\r\n")
    }
    fs::write(staged.join(".origin.json"), meta).map_err(io_error)?;
    let bytes = tree_size(&staged)?;
    let _lock = PUBLISH.lock().map_err(|_| busy())?;
    local(&target)?;
    fs::create_dir_all(&app).map_err(io_error)?;
    if target.exists() {
        return Err(conflict());
    }
    fs::rename(&staged, &target).map_err(|e| {
        if target.exists() {
            conflict()
        } else {
            io_error(e)
        }
    })?;
    Ok(Some(
        json!({"ok":true,"appId":id,"version":ver,"path":target,"bytes":size,"unpackedBytes":bytes,
        "origin":origin,"enabled":false,"message":"已导入微应用库；默认不启用，需要到拓展页手动注入"}),
    ))
}

fn invalid_manifest(issues: Vec<String>) -> Fault {
    let msg = "包内 manifest 未通过校验，未写入微应用库";
    // FastAPI's error.message is str(dict); clients also rely on the structured detail.
    let items = issues
        .iter()
        .map(|s| {
            let quote = if s.contains('\'') && !s.contains('"') {
                '"'
            } else {
                '\''
            };
            let escaped = s
                .replace('\\', "\\\\")
                .replace(quote, &format!("\\{quote}"))
                .replace('\n', "\\n")
                .replace('\r', "\\r")
                .replace('\t', "\\t");
            format!("{quote}{escaped}{quote}")
        })
        .collect::<Vec<_>>()
        .join(", ");
    let mut err = fail(422, format!("{{'message': '{msg}', 'issues': [{items}]}}"));
    err.1["detail"] = json!({"message":msg,"issues":issues});
    err
}

fn extract(archive: &Path, dest: &Path, limit: u64) -> Result<()> {
    let reader = BufReader::new(File::open(archive).map_err(io_error)?);
    let mut zip = zip::ZipArchive::new(reader).map_err(|_| corrupt())?;
    if zip.len() > 4000 {
        return Err(fail(
            422,
            format!("压缩包解压失败：压缩包条目过多（{} > 4000）", zip.len()),
        ));
    }
    let total = zip.decompressed_size().ok_or_else(corrupt)?;
    if total > limit.into() {
        return Err(fail(
            422,
            format!("压缩包解压失败：解压后体积超过上限（{total} > {limit}），已中止"),
        ));
    }
    let mut left = limit;
    for idx in 0..zip.len() {
        let mut file = zip.by_index(idx).map_err(|_| corrupt())?;
        let name = file.name().map_err(|_| corrupt())?.replace('\\', "/");
        let relative = name.strip_suffix('/').unwrap_or(&name);
        if file.is_symlink()
            || relative.len() > 1024
            || relative.split('/').count() > 32
            || relative.split('/').any(|s| !valid_name(s))
        {
            return Err(fail(
                422,
                format!("压缩包解压失败：压缩包内存在非法路径：{name}"),
            ));
        }
        let path = dest.join(relative);
        if file.is_dir() {
            fs::create_dir_all(&path).map_err(io_error)?;
            continue;
        }
        let parent = path.parent().ok_or_else(corrupt)?;
        fs::create_dir_all(parent).map_err(io_error)?;
        let target =
            File::create_new(&path).map_err(|_| fail(422, "压缩包解压失败：无效或重复的文件名"))?;
        let mut writer = BufWriter::new(target);
        let cap = file.size().min(left);
        let copied =
            io::copy(&mut file.by_ref().take(cap + 1), &mut writer).map_err(|_| corrupt())?;
        if copied != file.size() || copied > left {
            return Err(corrupt());
        }
        writer.flush().map_err(io_error)?;
        left -= copied
    }
    Ok(())
}
fn find_root(base: &Path) -> Result<PathBuf> {
    let mut paths = vec![base.to_owned()];
    for depth in 0..=2 {
        let mut children = vec![];
        for p in paths {
            if p.join("manifest.json").is_file() {
                return Ok(p);
            }
            if depth < 2 {
                for e in fs::read_dir(&p).map_err(io_error)? {
                    let e = e.map_err(io_error)?;
                    if e.file_type().map_err(io_error)?.is_dir() {
                        children.push(e.path())
                    }
                }
            }
        }
        children.sort();
        paths = children;
    }
    Ok(base.to_owned())
}

fn tree_size(base: &Path) -> Result<u64> {
    let mut paths = vec![base.to_owned()];
    let mut bytes = 0u64;
    let mut count = 0;
    while let Some(dir) = paths.pop() {
        for e in fs::read_dir(dir).map_err(io_error)? {
            let e = e.map_err(io_error)?;
            count += 1;
            if count > 100000 {
                return Err(fail(413, "微应用文件过多"));
            }
            if blocked(&e.path()) {
                return Err(fail(403, "微应用目录包含链接，已取消操作"));
            }
            let m = e.metadata().map_err(io_error)?;
            if m.is_dir() {
                paths.push(e.path())
            } else {
                bytes = bytes.saturating_add(m.len())
            }
        }
    }
    Ok(bytes)
}

pub(super) fn delete(i: Input) -> Result {
    let id = i.ids["appId"].trim();
    let ver = i.ids["version"].trim();
    if !IDENT.is_match(id) {
        return Err(fail(400, format!("appId 非法：'{id}'（须匹配 {ID}）")));
    }
    if ver != "all" && !VERSION.is_match(ver) {
        return Err(fail(
            400,
            format!("版本号非法：'{ver}'（期望 1.2.3 形式，§6.4）"),
        ));
    }
    let root = library()?;
    let app = root.join(id);
    let target = if ver == "all" {
        app.clone()
    } else {
        app.join(ver)
    };
    let _lock = PUBLISH.lock().map_err(|_| busy())?;
    local(&target)?;
    if !target.is_dir() {
        let what = if ver == "all" {
            format!("{id}（整应用）")
        } else {
            format!("{id}@{ver}")
        };
        return Err(fail(
            404,
            format!("库内没有 {what}（库根 {}）", root.display()),
        ));
    }
    tree_size(&target)?;
    fs::remove_dir_all(&target).map_err(io_error)?;
    let mut removed = !app.exists();
    let mut versions = vec![];
    if !removed {
        for entry in fs::read_dir(&app).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if VERSION.is_match(&name) && !blocked(&entry.path()) && entry.path().is_dir() {
                versions.push(name)
            }
        }
        versions.sort_by_cached_key(|s| {
            (
                s.split(['+', '-'])
                    .next()
                    .unwrap_or("")
                    .split('.')
                    .map(|n| n.parse::<u64>().unwrap_or(u64::MAX))
                    .collect::<Vec<_>>(),
                s.clone(),
            )
        });
        if versions.is_empty() {
            removed = fs::remove_dir(&app).is_ok()
        }
    }
    Ok(
        json!({"ok":true,"appId":id,"version":ver,"deleted":target,"appRemoved":removed,"remainingVersions":versions}),
    )
}

pub(super) fn cached(detail: V) -> Result {
    use ring::digest::{Context, SHA256};
    let _permit = UPLOADS.try_acquire().map_err(|_| busy())?;
    let app = &detail["app"];
    let id = text(&app["appId"]);
    let ver = text(&app["version"]);
    let digest = text(&app["sha256"]);
    if !IDENT.is_match(id)
        || !VERSION.is_match(ver)
        || digest.len() != 64
        || !digest.bytes().all(|v| v.is_ascii_hexdigit())
    {
        return Err(fail(422, "社区本机索引缺少有效的包标识或校验值"));
    }
    let directory = super::root("CHATCODER_COMMUNITY_PACKAGES")?;
    let archive = directory.join(format!("{}.ccapp", digest.to_ascii_lowercase()));
    local(&archive)?;
    if !archive.is_file() {
        return Err(fail(503, "无法连接社区：宿主没有预置此版本的离线包"));
    }
    let root = library()?;
    let base = root.join(".community").join("tmp");
    local(&base)?;
    fs::create_dir_all(&base).map_err(io_error)?;
    let tmp = base.join(format!("package-{}", random()?));
    fs::create_dir(&tmp).map_err(io_error)?;
    let stage = Stage(tmp);
    let zip = stage.0.join("archive.ccapp");
    let mut input = File::open(archive).map_err(io_error)?;
    let mut output = File::create_new(&zip).map_err(io_error)?;
    let mut hash = Context::new(&SHA256);
    let mut size = 0u64;
    let mut buf = vec![0; 64 * 1024];
    loop {
        let n = input.read(&mut buf).map_err(io_error)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        if size > MAX_BYTES {
            return Err(fail(413, OVERSIZE));
        }
        hash.update(&buf[..n]);
        output.write_all(&buf[..n]).map_err(io_error)?;
    }
    output.flush().map_err(io_error)?;
    drop(output);
    let computed = hash
        .finish()
        .as_ref()
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect::<String>();
    if !digest.eq_ignore_ascii_case(&computed) {
        return Err(fail(422, "社区包校验失败：SHA-256 与本机索引不匹配"));
    }
    let declared = app["size"].as_u64().unwrap_or(0);
    if declared != 0 && declared != size {
        return Err(fail(
            422,
            format!("包体积与索引不符（实际 {size} 字节，索引声明 {declared} 字节）"),
        ));
    }
    let unpack = stage.0.join("unpack");
    fs::create_dir(&unpack).map_err(io_error)?;
    extract(&zip, &unpack, (300 * MB).max(size * 4))?;
    let content = find_root(&unpack)?;
    // This path is a declarative cache loader, not application code distribution.
    let mut folders = vec![content.clone()];
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(folder).map_err(io_error)? {
            let p = entry.map_err(io_error)?.path();
            if blocked(&p) {
                return Err(fail(422, "社区资料目录包含链接"));
            }
            if p.is_dir() {
                folders.push(p);
                continue;
            }
            let ext = p
                .extension()
                .and_then(|v| v.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(
                ext.as_str(),
                "json" | "txt" | "md" | "png" | "webp" | "jpg" | "jpeg"
            ) {
                return Err(fail(422, "仅支持预置的声明式社区资料包"));
            }
        }
    }
    let (manifest, _) = crate::microapps::read(&content, "manifest.json")
        .ok_or_else(|| fail(422, "社区包内 manifest.json 不是 JSON 对象"))?;
    for (key, expected) in [("appId", id), ("version", ver)] {
        let raw = text(&manifest[key]);
        if raw != expected {
            let actual = if raw.is_empty() { "(缺失)" } else { raw };
            return Err(fail(
                422,
                format!("社区包与索引不一致：索引 {key}={expected}，包内 {key}={actual}"),
            ));
        }
    }
    let staged = stage.0.join(ver);
    fs::rename(content, &staged).map_err(io_error)?;
    let issues = check_manifest(&manifest, id, &staged);
    if !issues.is_empty() {
        return Err(invalid_manifest(issues));
    }
    let tag = text(&app["releaseTag"]);
    let origin = json!({"source":"community","repo":detail["repo"],
        "releaseTag":if tag.is_empty(){format!("{id}-{ver}")}else{tag.to_owned()},
        "sha256":digest,"size":size,"authorId":text(&app["authorId"]),
        "installedAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs,true)});
    let bytes = serde_json::to_string_pretty(&origin).map_err(|_| fail(500, "来源标记写入失败"))?;
    let bytes = if cfg!(windows) {
        bytes.replace('\n', "\r\n")
    } else {
        bytes
    };
    fs::write(staged.join(".origin.json"), bytes).map_err(io_error)?;
    let _guard = PUBLISH.lock().map_err(|_| busy())?;
    let target = root.join(id).join(ver);
    local(&target)?;
    if target.exists() {
        return Err(fail(409, "本机已经安装该版本，请先核对后再更新"));
    }
    fs::create_dir_all(root.join(id)).map_err(io_error)?;
    fs::rename(staged, &target).map_err(io_error)?;
    Ok(
        json!({"ok":true,"appId":id,"version":ver,"path":target,"bytes":size,"sha256":digest,"repo":detail["repo"],
        "origin":origin,"enabled":false,"message":"已安装到微应用库；默认不启用，需要到拓展页手动注入"}),
    )
}

fn check_manifest(m: &V, id: &str, dir: &Path) -> Vec<String> {
    let entry = text(&m["entry"]);
    if entry.starts_with(['/', '\\'])
        || entry
            .split(['/', '\\'])
            .any(|name| name != "." && !name.is_empty() && !valid_name(name))
    {
        return vec![format!("manifest.entry 越出应用目录：{entry}")];
    }
    microvalidate::internal(m, id, dir)
}
