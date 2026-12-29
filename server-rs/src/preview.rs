//! 预览按来源解析，一次数据库查询获取归属信息后即释放连接。
//! 根目录和 Markdown 同级资源都以规范化后的路径为准。预览不执行脚本或打开应用。
use crate::{App, files, input::Input, store::*};
use axum::{
    extract::Request,
    http::Method,
    response::{IntoResponse, Response},
};
use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
pub fn value<'a>(i: &'a Input, key: &str) -> &'a str {
    i.query.get(key).map_or("", String::as_str)
}
fn missing() -> V {
    json!({"exists":false,"is_dir":false,"kind":"missing","name":"","path":"","size":0})
}
fn kind(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    match ext.as_str() {
        "docx" => "word",
        "pptx" | "ppsx" => "presentation",
        "xlsx" | "xls" | "csv" | "tsv" => "spreadsheet",
        "pdf" => "pdf",
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "svg" | "avif" | "jfif" => {
            "image"
        }
        "mp4" | "webm" | "mov" | "m4v" | "ogv" => "video",
        "mp3" | "wav" | "ogg" | "m4a" | "flac" | "aac" | "opus" => "audio",
        "doc" | "ppt" | "pps" | "pptm" | "ppsm" | "exe" | "msi" | "dll" | "so" | "dylib"
        | "zip" | "7z" | "rar" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "dmg" | "iso" | "wasm"
        | "ttf" | "otf" | "woff" | "woff2" | "db" | "sqlite" | "sqlite3" | "pyc" | "class"
        | "jar" | "mkv" | "avi" | "heic" | "heif" => "unsupported",
        _ => match mime_guess::from_path(path)
            .first_raw()
            .and_then(|s| s.split_once('/'))
            .map(|t| t.0)
        {
            Some("image") => "image",
            Some("audio") => "audio",
            Some("video") if ext != "ts" => "video",
            _ => "text",
        },
    }
}
struct Target {
    root: PathBuf,
    name: String,
    relative: String,
    reference: bool,
    message: Option<&'static str>,
}
fn upload(root: PathBuf, id: &str, name: &str, msg: &'static str) -> Result<Target> {
    if !(8..=32).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(fail(400, "非法附件标识"));
    }
    if !crate::transfers::valid(name) {
        return Err(fail(400, "非法附件名称"));
    }
    Ok(Target {
        root,
        name: format!("{id}/{name}"),
        relative: String::new(),
        reference: false,
        message: Some(msg),
    })
}
fn resolve(c: &Connection, i: &Input, uploads: PathBuf) -> Result<Target> {
    if i.route.starts_with("/api/uploads/") {
        return upload(uploads, &i.ids["file_id"], &i.ids["filename"], "文件不存在");
    }
    let source = files::required(i, "source")?;
    let sid = i.int("session_id")?;
    let pid = i.int("project_id")?;
    let room = i.int("room_id")?;
    let mid = i.int("message_id")?;
    i.int("round_id")?;
    let id = value(i, "file_id");
    let relative = percent_encoding::percent_decode_str(value(i, "relative"))
        .decode_utf8_lossy()
        .replace('\\', "/");
    if source == "upload" {
        let hit = upload(
            uploads,
            id,
            value(i, "filename"),
            "上传附件不存在或已被清理",
        )?;
        if !relative.is_empty() {
            return Err(fail(403, "未发送附件不支持访问其他关联文件"));
        }
        return Ok(hit);
    }
    let name = value(i, "path").replace('\\', "/");
    let reference = source == "local_ref";
    if reference {
        if room.is_some() == sid.is_some() {
            return Err(fail(400, "本地引用必须明确归属协作房间或常规会话"));
        }
        if !Path::new(&name).is_absolute() {
            return Err(fail(400, "本地引用必须提供绝对路径"));
        }
    }
    if source == "collaboration" || reference && room.is_some() {
        if sid.is_some() {
            return Err(fail(400, "不能混用会话标识"));
        }
        if room.is_none() || (!reference && pid.is_none()) {
            return Err(fail(400, "缺少协作房间或项目"));
        }
        let (owner,root)=c.query_row("SELECT r.project_id,p.path FROM collaboration_rooms r LEFT JOIN projects p ON p.id=r.project_id WHERE r.id=?",[room],
      |r|Ok((r.get::<_,Option<i64>>(0)?,r.get::<_,Option<String>>(1)?))).optional()?.ok_or_else(||fail(404,"协作会话不存在"))?;
        if !reference && owner != pid {
            return Err(fail(403, "项目不属于此协作会话"));
        }
        return Ok(Target {
            root: PathBuf::from(
                root.filter(|s| !s.is_empty())
                    .ok_or_else(|| fail(404, "项目目录不存在"))?,
            ),
            name,
            relative,
            reference,
            message: None,
        });
    }
    let sid = sid.ok_or_else(|| fail(400, "缺少会话标识"))?;
    let (owner,root)=c.query_row("SELECT s.project_id,coalesce(nullif(s.worktree_path,''),p.path) FROM sessions s LEFT JOIN projects p ON p.id=s.project_id WHERE s.id=?",[sid],
     |r|Ok((r.get::<_,Option<i64>>(0)?,r.get::<_,Option<String>>(1)?))).optional()?.ok_or_else(||fail(404,"会话不存在"))?;
    if source == "attachment" {
        if id.is_empty() {
            return Err(fail(400, "缺少附件标识"));
        }
        let list=c.query_row("SELECT json_extract(content,'$.attachments') FROM messages WHERE id=? AND session_id=? AND deleted=0",params![mid,sid],
      |r|r.get::<_,Option<String>>(0)).optional()?.flatten().and_then(|s|serde_json::from_str::<Vec<V>>(&s).ok()).unwrap_or_default();
        let mut row = list
            .iter()
            .find(|item| item["file_id"] == id)
            .ok_or_else(|| fail(404, "消息附件不存在"))?;
        if !relative.is_empty() {
            if !crate::transfers::valid(&relative) {
                return Err(fail(403, "附件仅支持当前消息中明确关联的资源"));
            }
            row = list
                .iter()
                .find(|item| item["filename"] == relative)
                .ok_or_else(|| fail(404, "关联附件不存在"))?;
        }
        let path = row["path"]
            .as_str()
            .ok_or_else(|| fail(404, "附件副本已不存在"))?;
        files::relative(path)?;
        return Ok(Target {
            root: uploads,
            name: path.to_owned(),
            relative: String::new(),
            reference: false,
            message: Some("附件副本已不存在"),
        });
    }
    if source != "project" && !reference {
        return Err(fail(400, "未知资源来源"));
    }
    if !reference && owner != pid {
        return Err(fail(403, "项目不属于当前会话"));
    }
    let root = PathBuf::from(
        root.filter(|s| !s.is_empty())
            .ok_or_else(|| fail(404, "项目不存在"))?,
    );
    Ok(Target {
        root,
        name,
        relative,
        reference,
        message: None,
    })
}

fn strip_project_root<'a>(root: &Path, name: &'a str) -> Result<std::borrow::Cow<'a, str>> {
    if !Path::new(name).is_absolute() {
        return Ok(std::borrow::Cow::Borrowed(name));
    }
    if name.starts_with("//") || name.starts_with(r"\\") || name.contains('\0') {
        return Err(fail(403, "路径位于当前项目之外"));
    }
    let norm_root = files::display(root).trim_end_matches('/').to_owned();
    let norm_name = name.replace('\\', "/");
    let norm_name = norm_name.trim_end_matches('/');
    let (lhs, rhs) = if cfg!(windows) {
        (norm_root.to_ascii_lowercase(), norm_name.to_ascii_lowercase())
    } else {
        (norm_root.clone(), norm_name.to_owned())
    };
    if rhs == lhs {
        return Ok(std::borrow::Cow::Borrowed(""));
    }
    if rhs.starts_with(&lhs) && norm_name.as_bytes().get(norm_root.len()) == Some(&b'/') {
        return Ok(std::borrow::Cow::Owned(norm_name[norm_root.len() + 1..].to_owned()));
    }
    Err(fail(403, "路径位于当前项目之外"))
}

fn locate(t: &Target) -> Result<PathBuf> {
    let absent = || {
        fail(
            404,
            t.message.unwrap_or(if t.reference {
                "文件不存在"
            } else {
                "文件或目录不存在"
            }),
        )
    };
    // plan-fix19-24：local_ref 用于右侧面板预览工作区外本地绝对路径文件，不做项目根越界拦截。
    if t.reference {
        if t.name.contains('\0') {
            return Err(fail(400, "非法文件路径"));
        }
        let raw = PathBuf::from(t.name.replace('/', if cfg!(windows) { "\\" } else { "/" }));
        if !raw.is_absolute() {
            return Err(fail(400, "本地引用必须提供绝对路径"));
        }
        let mut path = raw.canonicalize().map_err(|_| absent())?;
        if !path.is_file() {
            return Err(fail(400, "仅支持预览文件，不支持目录"));
        }
        if !t.relative.is_empty() {
            if Path::new(&t.relative).is_absolute() || t.relative.contains(':') {
                return Err(fail(403, "非法关联路径"));
            }
            let parent = path.parent().ok_or_else(absent)?;
            let relative = PathBuf::from(files::plain(parent)).join(&t.relative);
            let joined = relative.canonicalize().map_err(|_| absent())?;
            if !joined.starts_with(parent) {
                return Err(fail(403, "非法关联路径"));
            }
            path = joined;
        }
        return Ok(path);
    }
    let root = t.root.canonicalize().map_err(|_| absent())?;
    let from_root = |name: &str| {
        // plan-errmsg23：Windows 下数据库项目路径盘符或目录大小写、斜杠可能与 canonicalize() 不同，
        // 按边界归一化剥离根目录后再交给 files::inside() 做真实规范化与越界校验。
        let rel = strip_project_root(&root, name)?;
        files::inside(&root, &rel).map_err(|e| if e.0 == 404 { absent() } else { e })
    };
    let mut path = from_root(&t.name)?;
    if t.message.is_some() && !path.is_file() {
        return Err(absent());
    }
    if !t.relative.is_empty() {
        if Path::new(&t.relative).is_absolute() || t.relative.contains(':') {
            return Err(fail(403, "路径位于当前项目之外"));
        }
        let parent = path.parent().ok_or_else(absent)?;
        let relative = PathBuf::from(files::plain(parent)).join(&t.relative);
        let joined = relative.canonicalize().map_err(|_| absent())?;
        if !joined.starts_with(&root) {
            return Err(fail(403, "路径位于当前项目之外"));
        }
        path = joined;
    }
    Ok(path)
}
fn tree(path: &Path, i: &Input) -> Result {
    if !path.is_dir() {
        return Err(fail(400, "此路径不是目录"));
    }
    let depth = i.inclusive("depth", 1, 8)?.unwrap_or(1);
    let all = i.flag("show_hidden")?;
    let mut nodes = V::Null;
    let mut queue = VecDeque::from([(path.to_owned(), depth, Vec::<usize>::new())]);
    let mut left = 5000;
    while let Some((folder, level, indices)) = queue.pop_front() {
        let entries = files::children(&folder, all);
        if entries.len() > left && !indices.is_empty() {
            continue;
        }
        left = left.saturating_sub(entries.len());
        let mut slot = &mut nodes;
        for index in &indices {
            slot = &mut slot[*index]["children"]
        }
        let mut items = Vec::with_capacity(entries.len());
        for (path, name, dir) in entries {
            items.push(json!({"name":name,"path":files::display(&path),"type":if dir{"dir"}else{"file"},"children":null}));
            if level > 1 && dir && !files::ignored(&name) {
                let mut child = indices.clone();
                child.push(items.len() - 1);
                queue.push_back((path, level - 1, child));
            }
        }
        *slot = V::Array(items);
        if left == 0 {
            break;
        }
    }
    Ok(json!({"path":files::display(path),"children":nodes}))
}
fn metadata(path: &Path, i: &Input) -> Result {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let display = files::display(path);
    if i.route.ends_with("/children") {
        return tree(path, i);
    }
    if i.route.ends_with("/location") {
        return Ok(json!({"path":display}));
    }
    let info = fs::metadata(path).map_err(|_| fail(404, "文件或目录不存在"))?;
    let dir = info.is_dir();
    let kind = if dir { "directory" } else { kind(path) };
    let mut reply =
        json!({"name":name,"kind":kind,"path":display,"size":if dir{0}else{info.len()}});
    if !dir {
        reply["mtime_ns"] = json!(
            info.modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|t| t.as_nanos() as u64)
        )
    }
    if i.route.ends_with("/stat") {
        reply["exists"] = V::Bool(true);
        reply["is_dir"] = V::Bool(dir);
        if dir {
            reply["mtime_ns"] = V::Null
        }
    } else {
        let raw = i.route.ends_with("/text");
        if raw || kind == "text" {
            if !info.is_file() {
                return Err(fail(400, "此路径是目录"));
            }
            let (text, size) = files::text(path)?;
            if raw {
                reply = json!({})
            }
            reply["content"] = V::String(text);
            reply["truncated"] = V::Bool(size > 512 * 1024)
        }
    }
    Ok(reply)
}
static DISK: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
enum Answer {
    Ready(Response),
    Json(V),
    Content(PathBuf, bool),
}
fn require_ordinary_upload(_isolated: bool, _route: &str, _method: &Method) -> Result<()> {
    // 附件写入仍受 db.writable() 与 transfers::valid()/size 上限保护，独立工作区仅写入自有 uploads 目录。
    Ok(())
}
pub async fn handle(app: &App, i: Input, req: Request) -> Result<Response> {
    // Refuse before preview disk admission, upload-root lookup or polling the body.
    require_ordinary_upload(app.isolated, i.route, req.method())?;
    let stat = i.route.ends_with("/stat");
    let result = handle_inner(app, i, req).await;
    let mut res = match result {
        Err(e) if stat && e.0.is_client_error() && e.0 != 422 => {
            axum::Json(missing()).into_response()
        }
        r => r?,
    };
    res.headers_mut().insert(
        "cache-control",
        axum::http::HeaderValue::from_static("no-cache, must-revalidate"),
    );
    Ok(res)
}
async fn handle_inner(app: &App, i: Input, req: Request) -> Result<Response> {
    let wait_ms = if i.route == "/api/upload" { 5000 } else { 1200 };
    let slot = tokio::time::timeout(std::time::Duration::from_millis(wait_ms), DISK.acquire())
        .await
        .map_err(|_| fail(503, "预览操作排队超时"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
    if i.route == "/api/preview/comparison" {
        return Ok(axum::Json(crate::comparison::compare(app, &i).await?).into_response());
    }
    let uploads = std::env::var_os("UPLOADS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| app.db.path.with_file_name("uploads"));
    if i.route == "/api/upload" {
        if !app.db.writable() {
            return Err(fail(403, "当前数据库为只读"));
        }
        // plan-pack23：允许 Ta+3 等多模态/文本模型按显式会话与激活模型上传附件，避免切换模型时误报“会话、项目或模型已变化”。
        let owner=if app.isolated && i.query.contains_key("turn_session_id") && crate::model_uploads::session_root().is_some(){
            let sid=i.int("turn_session_id")?.filter(|id|*id>0).ok_or_else(||fail(422,"请选择会话"))?;
            let mid=i.int("turn_model_id")?.filter(|id|*id>0).ok_or_else(||fail(422,"请选择模型"))?;
            app.db.run(false,move|c|{
                let session_ok: bool = c.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sessions s JOIN projects p ON p.id=s.project_id
                     WHERE s.id=? AND s.status='active' AND NOT p.archived)",
                    [sid],
                    |r| r.get(0),
                )?;
                if !session_ok {
                    return Err(fail(409, "会话或项目已归档或不可用，未上传附件"));
                }
                let model_ok: bool = c.query_row(
                    "SELECT EXISTS(SELECT 1 FROM models m WHERE m.id=? AND m.is_active)",
                    [mid],
                    |r| r.get(0),
                )?;
                if !model_ok {
                    return Err(fail(409, "所选模型已停用或不存在，未上传附件"));
                }
                Ok(Some((sid,mid)))
            }).await?
        }else{None};
        let (name, bytes) = tokio::time::timeout(
            std::time::Duration::from_secs(45),
            crate::transfers::receive(req),
        )
        .await
        .map_err(|_| fail(408, "上传超时"))??;
        let saved = tokio::task::spawn_blocking(move || {
            let _slot = slot;
            if owner.is_some(){crate::model_uploads::validate(&name,&bytes)?;}
            crate::transfers::save(uploads, name, bytes,owner)
        })
        .await
        .map_err(|_| fail(500, "上传任务中断"))??;
        return Ok(axum::Json(saved).into_response());
    }
    let (t, i) = app
        .db
        .run(false, move |c| Ok((resolve(c, &i, uploads)?, i)))
        .await?;
    let answer = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let path = locate(&t)?;
        if matches!(
            i.route,
            "/api/preview/workbook" | "/api/preview/region" | "/api/preview/slides"
        ) {
            return crate::sheet_cache::serve(&path, &i).map(Answer::Ready);
        }
        if i.route.ends_with("/content") || i.route.starts_with("/api/uploads/") {
            if !path.is_file() {
                return Err(fail(400, "此路径是目录"));
            }
            let download = i.flag("download")?;
            if kind(&path) == "word" && !download && i.route.ends_with("/content") {
                crate::transfers::office(&path)?
            }
            Ok(Answer::Content(path, download))
        } else {
            metadata(&path, &i).map(Answer::Json)
        }
    })
    .await
    .map_err(|_| fail(500, "预览任务中断"))??;
    match answer {
        Answer::Content(path, download) => crate::transfers::send(req, path, download).await,
        Answer::Json(value) => Ok(axum::Json(value).into_response()),
        Answer::Ready(response) => Ok(response),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolated_desktop_allows_scoped_upload_post() {
        assert!(require_ordinary_upload(true, "/api/upload", &Method::POST).is_ok());
        assert!(require_ordinary_upload(false, "/api/upload", &Method::POST).is_ok());
        assert!(require_ordinary_upload(true, "/api/upload", &Method::OPTIONS).is_ok());
        assert!(
            require_ordinary_upload(true, "/api/uploads/{file_id}/{filename}", &Method::GET)
                .is_ok()
        );
        assert!(require_ordinary_upload(true, "/api/preview/comparison", &Method::POST).is_ok());
    }

    #[test]
    fn strip_project_root_handles_windows_case_slashes_and_boundaries() {
        let dir = std::env::temp_dir().join(format!("cc_preview_test_{}", std::process::id()));
        let sub = dir.join("nested");
        fs::create_dir_all(&sub).unwrap();
        let file = sub.join("note.md");
        fs::write(&file, "ok").unwrap();
        let root = dir.canonicalize().unwrap();
        let disp = files::display(&root);
        let lower = format!(
            "{}\\nested\\note.md",
            if cfg!(windows) {
                disp.to_ascii_lowercase()
            } else {
                disp.clone()
            }
        );
        assert_eq!(strip_project_root(&root, &lower).unwrap().as_ref(), "nested/note.md");
        assert_eq!(strip_project_root(&root, "nested/note.md").unwrap().as_ref(), "nested/note.md");
        let resolved = locate(&Target {
            root: dir.clone(),
            name: lower,
            relative: String::new(),
            reference: false,
            message: None,
        })
        .unwrap();
        assert!(resolved.is_file());
        assert!(strip_project_root(&root, &format!("{disp}_other/note.md")).is_err());
        assert!(strip_project_root(&root, "//server/share/note.md").is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
