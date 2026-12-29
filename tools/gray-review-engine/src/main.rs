//! Independent read-only review of a synthetic or explicitly staged three-table projection.
//! Never the daily Rust data plane or a reader for a complete backup.
#![cfg_attr(not(windows), forbid(unsafe_code))]

use axum::{
    Json, Router,
    extract::{Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use ring::{digest, hmac};
use rusqlite::{Connection, MAIN_DB, OptionalExtension, config::DbConfig, hooks::{AuthAction, AuthContext, Authorization}, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs::{self, File}, future::IntoFuture,
    io::{self, Read, Write},
    net::Ipv4Addr, path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

const SCHEMA: &str = "chatcoder-gray-review-capsule-v1";
const FLAG: &str = "--chatcoder-gray-review-v1";
const ENV_TOKEN: &str = "CHATCODER_GRAY_REVIEW_TOKEN";
const HTTP_TOKEN: &str = "x-chatcoder-gray-review-token";
const MAC_CONTEXT: &[u8] = b"chatcoder-gray-review-local-http-v1";
const PREFIX: &str = "ChatCoder-Gray-Review-";
const MAX_DB: u64 = 64 * 1024 * 1024;
const MAX_ID: i64 = 9_007_199_254_740_991;
const MAX_SESSIONS: usize = 100;
const MAX_MESSAGES: usize = 80;
const AUTHORIZED_PROJECT_NAME: &str = "chatcoderChat";
type Check<T> = Result<T, &'static str>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    schema: String,
    source_kind: String,
    sqlite_sha256: String,
    sqlite_bytes: u64,
    project_id: i64,
    #[serde(default, deserialize_with = "present_string")]
    parent_backup_sha256: Option<String>,
}

fn present_string<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ReviewMode { Synthetic, AuthorizedProjection }

impl ReviewMode {
    fn label(self) -> &'static str {
        match self {
            Self::Synthetic => "synthetic",
            Self::AuthorizedProjection => "authorized_projection",
        }
    }
}

fn lower_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn positive_id(id: i64) -> bool {
    (1..=MAX_ID).contains(&id)
}

fn db_result<T>(value: rusqlite::Result<T>) -> Check<T> {
    value.map_err(|error| {
        #[cfg(test)]
        eprintln!("synthetic sqlite assertion diagnostic: {error}");
        let _ = error;
        "invalid_or_unreadable_projection"
    })
}

fn manifest(bytes: &[u8]) -> Check<(Manifest, ReviewMode)> {
    let data: Manifest = serde_json::from_slice(bytes).map_err(|_| "invalid_projection_manifest")?;
    if data.schema != SCHEMA
        || !lower_hex(&data.sqlite_sha256)
        || !(512..=MAX_DB).contains(&data.sqlite_bytes)
        || !positive_id(data.project_id)
    {
        return Err("invalid_projection_manifest");
    }
    // Labels and the parent-backup hash convey cohort only. The separate
    // staging supervisor, not this metadata, must authorize and pin the
    // private reduced projection. There is no input path for a full backup.
    let mode = match data.source_kind.as_str() {
        "synthetic" if data.parent_backup_sha256.is_none() => ReviewMode::Synthetic,
        "authorized_projection" if data.parent_backup_sha256.as_deref().is_some_and(lower_hex) =>
            ReviewMode::AuthorizedProjection,
        "synthetic" | "authorized_projection" => return Err("invalid_projection_manifest"),
        _ => return Err("production_projection_not_admitted"),
    };
    Ok((data, mode))
}

fn read_bounded(file: &mut File, bound: u64) -> Check<Vec<u8>> {
    let meta = file.metadata().map_err(|_| "cannot_read_projection_metadata")?;
    if !meta.is_file() || meta.len() > bound {
        return Err("projection_file_limit");
    }
    let mut buf = Vec::new();
    file.take(bound + 1).read_to_end(&mut buf).map_err(|_| "cannot_read_projection")?;
    if buf.len() as u64 != meta.len() {
        return Err("projection_file_changed");
    }
    Ok(buf)
}

fn sqlite_header_and_digest(image: &[u8], data: &Manifest) -> Check<()> {
    if image.len() as u64 != data.sqlite_bytes
        || !image.starts_with(b"SQLite format 3\0")
        || image.get(18..20) != Some(&[1, 1])
    {
        return Err("projection_not_single_finalized_database");
    }
    let expected = digest::digest(&digest::SHA256, image);
    let digits = b"0123456789abcdef";
    if !expected.as_ref().iter().zip(data.sqlite_sha256.as_bytes().chunks_exact(2))
        .all(|(&byte, encoded)| [digits[(byte >> 4) as usize], digits[(byte & 15) as usize]] == encoded)
    {
        return Err("projection_digest_mismatch");
    }
    Ok(())
}

struct Capsule {
    _directories: Vec<File>,
    _exe: File,
    _manifest: File,
    _projection: File,
    scope: i64,
    mode: ReviewMode,
    cx: Connection,
}

impl Capsule {
    fn open() -> Check<Self> {
        let (root, directories, exe) = platform::anchored_installation()?;
        let capsule = root.join("capsule");
        for name in ["review.sqlite3-wal", "review.sqlite3-shm", "review.sqlite3-journal"] {
            match fs::symlink_metadata(capsule.join(name)) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                _ => return Err("projection_has_sidecar_or_unknown_state"),
            }
        }
        let mut descriptor = platform::read_file(&capsule.join("review-manifest.json"))?;
        let (data, mode) = manifest(&read_bounded(&mut descriptor, 4096)?)?;
        let mut projection = platform::read_file(&capsule.join("review.sqlite3"))?;
        let body = read_bounded(&mut projection, data.sqlite_bytes)?;
        sqlite_header_and_digest(&body, &data)?;

        // Consume bytes from the validated held handle; SQLite never receives
        // a pathname and cannot open a journal, WAL, other database or origin.
        let mut cx = db_result(Connection::open_in_memory())?;
        db_result(cx.deserialize_read_exact(MAIN_DB, body.as_slice(), body.len(), true))?;
        establish_projection(&mut cx, data.project_id, mode)?;
        Ok(Self { _directories: directories, _exe: exe, _manifest: descriptor, _projection: projection, scope: data.project_id, mode, cx })
    }
}

const PROJECT: &[&str] = &["id", "name"];
const SESSION: &[&str] = &["id", "project_id", "status", "title"];
const MESSAGE: &[&str] = &["content", "deleted", "id", "msg_type", "sender_type", "session_id", "thread_id"];

fn establish_projection(cx: &mut Connection, scope: i64, mode: ReviewMode) -> Check<()> {
    use DbConfig::*;
    for (config, value) in [
        (SQLITE_DBCONFIG_DEFENSIVE, true), (SQLITE_DBCONFIG_TRUSTED_SCHEMA, false),
        (SQLITE_DBCONFIG_ENABLE_TRIGGER, false), (SQLITE_DBCONFIG_ENABLE_VIEW, false),
        (SQLITE_DBCONFIG_ENABLE_ATTACH_CREATE, false), (SQLITE_DBCONFIG_ENABLE_ATTACH_WRITE, false),
    ] {
        if db_result(cx.set_db_config(config, value))? != value {
            return Err("sqlite_readonly_config_unavailable");
        }
    }
    db_result(cx.execute_batch("PRAGMA temp_store=MEMORY; PRAGMA query_only=ON;"))?;
    {
        let catalog_sql = match mode {
            ReviewMode::Synthetic =>
                r#"SELECT name,type FROM main.sqlite_schema WHERE name NOT LIKE 'sqlite\_%' ESCAPE '\' ORDER BY name"#,
            ReviewMode::AuthorizedProjection =>
                "SELECT name,type FROM main.sqlite_schema ORDER BY name",
        };
        let mut stmt = db_result(cx.prepare(catalog_sql))?;
        let rows = db_result(db_result(stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))))?
            .collect::<rusqlite::Result<Vec<_>>>())?;
        if rows.iter().map(|(n,t)| (n.as_str(),t.as_str())).ne(
            [("messages","table"), ("projects","table"), ("sessions","table")]
        ) {
            return Err("projection_catalog_not_allowed");
        }
    }
    {
        let mut types = db_result(cx.prepare(
            "SELECT name,type FROM pragma_table_list WHERE schema='main' AND name IN ('projects','sessions','messages') ORDER BY name"
        ))?;
        let rows = db_result(db_result(types.query_map([], |r| r.get::<_, String>(1)))?.collect::<rusqlite::Result<Vec<_>>>())?;
        if rows.iter().map(String::as_str).ne(["table", "table", "table"]) {
            return Err("projection_catalog_not_allowed");
        }
    }
    for (table, columns) in [("projects", PROJECT), ("sessions", SESSION), ("messages", MESSAGE)] {
        let mut stmt = db_result(cx.prepare(
            "SELECT name, hidden, pk FROM pragma_table_xinfo(?1) ORDER BY name"
        ))?;
        let rows = db_result(db_result(stmt.query_map([table], |r| Ok((r.get::<_, String>(0)?,r.get::<_, i64>(1)?,r.get::<_, i64>(2)?))))?
            .collect::<rusqlite::Result<Vec<_>>>())?;
        if rows.iter().map(|(name, hidden, _)| (name.as_str(), *hidden)).ne(columns.iter().map(|name| (*name, 0)))
            || (mode == ReviewMode::AuthorizedProjection &&
                rows.iter().any(|(name, _, pk)| *pk != if name=="id" {1} else {0}))
        {
            return Err("projection_columns_not_allowed");
        }
    }
    if mode == ReviewMode::AuthorizedProjection {
        require_authorized_projection_owner(cx, scope)?;
    }
    db_result(cx.authorizer(Some(projection_sql)))?;
    let project = db_result(cx.query_row(
        "SELECT name FROM main.projects WHERE id=?1", [scope], |r| r.get::<_, Option<String>>(0)
    ).optional())?;
    if project.is_none() {
        return Err("project_not_in_projection");
    }
    // Prove query contracts before listening without writing or emitting rows.
    let _ = home(cx, scope)?;
    Ok(())
}

fn require_authorized_projection_owner(cx: &Connection, project_id: i64) -> Check<()> {
    if !positive_id(project_id) { return Err("authorized_projection_owner_mismatch"); }
    let mut statement = db_result(cx.prepare("SELECT id,name FROM main.projects LIMIT 2"))?;
    let mut rows = db_result(statement.query([]))?;
    let Some(row) = db_result(rows.next())? else { return Err("authorized_projection_owner_mismatch"); };
    // Compare in Rust, not through a legacy NOCASE collation.
    let exact_id = db_result(row.get::<_, i64>(0))?;
    let exact_name = db_result(row.get::<_, String>(1))?;
    if exact_id != project_id || exact_name != AUTHORIZED_PROJECT_NAME || db_result(rows.next())?.is_some() {
        return Err("authorized_projection_owner_mismatch");
    }
    // A projector should have removed unrelated data. Fail closed if a
    // foreign session or orphan message remains, even if HTTP would hide it.
    let mixed_session = db_result(cx.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.sessions WHERE project_id IS NOT ?1)",
        [project_id], |r|r.get::<_, bool>(0)
    ))?;
    let orphan_message = db_result(cx.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.messages m WHERE NOT EXISTS (              SELECT 1 FROM main.sessions s WHERE s.id=m.session_id AND s.project_id=?1))",
        [project_id], |r|r.get::<_, bool>(0)
    ))?;
    if mixed_session || orphan_message {
        return Err("authorized_projection_owner_mismatch");
    }
    Ok(())
}

fn projection_sql(cx: AuthContext<'_>) -> Authorization {
    use AuthAction::*;
    if cx.accessor.is_some() { return Authorization::Deny; }
    let allowed = match cx.action {
        Select => true,
        Read { table_name, column_name } if cx.database_name == Some("main") => {
            let cols = match table_name { "projects" => PROJECT, "sessions" => SESSION, "messages" => MESSAGE, _ => &[] };
            cols.contains(&column_name)
        }
        Function { function_name } => matches!(function_name, "length" | "json_valid" | "json_type" | "json_extract" | "coalesce"),
        _ => false,
    };
    #[cfg(test)]
    if !allowed { eprintln!("synthetic SQL authorizer diagnostic: {cx:?}"); }
    if allowed { Authorization::Allow } else { Authorization::Deny }
}

fn home(cx: &Connection, project_id: i64) -> Check<Value> {
    let project = db_result(cx.query_row(
        "SELECT id,CASE WHEN length(CAST(name AS BLOB))<=1024 THEN name END FROM main.projects WHERE id=?1",
        [project_id], |r| Ok(json!({"id":r.get::<_,i64>(0)?,"name":r.get::<_,Option<String>>(1)?})),
    ))?;
    let mut stmt = db_result(cx.prepare(
        "SELECT id,CASE WHEN length(CAST(title AS BLOB))<=1024 THEN title END,\
         CASE WHEN status IN ('active','archived') THEN status ELSE 'unknown' END \
         FROM main.sessions WHERE project_id=?1 AND id BETWEEN 1 AND ?2 ORDER BY id DESC LIMIT ?3",
    ))?;
    let mut sessions = db_result(db_result(stmt.query_map(params![project_id,MAX_ID,(MAX_SESSIONS+1) as i64], |r| {
        Ok(json!({"id":r.get::<_,i64>(0)?,"title":r.get::<_,Option<String>>(1)?,"status":r.get::<_,String>(2)?}))
    }))?.collect::<rusqlite::Result<Vec<_>>>())?;
    let truncated = sessions.len() > MAX_SESSIONS;
    sessions.truncate(MAX_SESSIONS);
    Ok(json!({"project":project,"sessions":sessions,"truncated":truncated}))
}

fn history(cx: &Connection, project: i64, session: i64) -> Check<Option<Value>> {
    if !positive_id(session) { return Ok(None); }
    if db_result(cx.query_row(
        "SELECT project_id FROM main.sessions WHERE id=?1 AND project_id=?2", [session,project],
        |r| r.get::<_, i64>(0),
    ).optional())? != Some(project) { return Ok(None); }
    let mut stmt = db_result(cx.prepare(
        "SELECT m.id,m.sender_type,CASE \
          WHEN length(CAST(m.content AS BLOB))>65536 THEN NULL \
          WHEN json_valid(m.content) THEN CASE \
            WHEN json_type(m.content,'$.text')='text' \
            AND length(CAST(json_extract(m.content,'$.text') AS BLOB))<=8192 \
            THEN json_extract(m.content,'$.text') END END \
        FROM main.messages m JOIN main.sessions s ON s.id=m.session_id \
        WHERE s.id=?1 AND s.project_id=?2 AND m.id BETWEEN 1 AND ?3 \
          AND m.thread_id IS NULL AND m.deleted IS 0 \
          AND m.sender_type IN ('user','agent') AND m.msg_type='text' \
        ORDER BY m.id DESC LIMIT ?4",
    ))?;
    let mut rows = db_result(db_result(stmt.query_map(params![session,project,MAX_ID,(MAX_MESSAGES+1) as i64], |r| {
        Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?))
    }))?.collect::<rusqlite::Result<Vec<_>>>())?;
    let truncated = rows.len() > MAX_MESSAGES;
    rows.truncate(MAX_MESSAGES);
    let mut omitted = 0;
    let messages:Vec<_> = rows.into_iter().rev().filter_map(|(id,sender,text)| {
        if let Some(text)=text { Some(json!({"id":id,"sender":sender,"text":text})) }
        else { omitted += 1; None }
    }).collect();
    Ok(Some(json!({"project_id":project,"session_id":session,"messages":messages,"truncated":truncated,"omitted":omitted})))
}

#[derive(Clone,Copy,Debug,PartialEq,Eq)]
enum Route { Health, Home, History(i64) }

fn route(method: &Method, raw: &str) -> Option<Route> {
    if *method != Method::GET { return None; }
    match raw {
        "/api/health" => Some(Route::Health),
        "/api/gray-review" => Some(Route::Home),
        _ => {
            let key=raw.strip_prefix("/api/gray-review/sessions/")?;
            let id:i64=key.parse().ok()?;
            (positive_id(id) && key == id.to_string()).then_some(Route::History(id))
        }
    }
}

struct Service {
    capsule: Mutex<Capsule>,
    mode: ReviewMode,
    mac: hmac::Tag,
    host: String,
}

fn matching_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let all = headers.get_all(name);
    let mut iter = all.iter();
    let value = iter.next()?.to_str().ok()?;
    iter.next().is_none().then_some(value)
}

fn admitted(fields:&HeaderMap, state:&Service) -> bool {
    if matching_header(fields, "host") != Some(state.host.as_str())
       || fields.contains_key(header::ORIGIN) || fields.contains_key(header::UPGRADE)
       || fields.contains_key(header::TRANSFER_ENCODING)
       || (fields.contains_key(header::CONTENT_LENGTH) && matching_header(fields,"content-length") != Some("0"))
    { return false; }
    let Some(token) = matching_header(fields, HTTP_TOKEN).filter(|v| lower_hex(v)) else { return false; };
    let key = hmac::Key::new(hmac::HMAC_SHA256,token.as_bytes());
    hmac::verify(&key, MAC_CONTEXT, state.mac.as_ref()).is_ok()
}

fn health(mode: ReviewMode) -> Value {
    json!({"status":"ok","engine":"gray-review","read_only":true,"scope":mode.label()})
}

fn ready(mode: ReviewMode, port: u16) -> Value {
    json!({"event":"ready","engine":"gray-review","port":port,"pid":std::process::id(),"read_only":true,"scope":mode.label()})
}

async fn dispatch(State(state):State<Arc<Service>>, request:Request) -> Response {
    let target = request.uri();
    let result = if !admitted(request.headers(),&state) || target.scheme().is_some() || target.authority().is_some() {
        Err((StatusCode::FORBIDDEN,"gray_review_not_authorized"))
    } else {
        match route(request.method(),target.path_and_query().map(|p|p.as_str()).unwrap_or_default()) {
            Some(Route::Health) => Ok(health(state.mode)),
            Some(other) => {
                match state.capsule.lock() {
                    Ok(c) => match other {
                        Route::Home => home(&c.cx,c.scope).map_err(|code|(StatusCode::SERVICE_UNAVAILABLE,code)),
                        Route::History(id) => history(&c.cx,c.scope,id)
                            .map_err(|code|(StatusCode::SERVICE_UNAVAILABLE,code))
                            .and_then(|row|row.ok_or((StatusCode::NOT_FOUND,"gray_review_not_found"))),
                        _ => unreachable!(),
                    },
                    Err(_) => Err((StatusCode::SERVICE_UNAVAILABLE,"projection_unavailable")),
                }
            }
            None => Err((StatusCode::NOT_FOUND,"gray_review_not_found")),
        }
    };
    let mut response = match result {
        Ok(value) => Json(value).into_response(),
        Err((status,code)) => (status,Json(json!({"error":code}))).into_response(),
    };
    response.headers_mut().insert(header::CACHE_CONTROL,header::HeaderValue::from_static("no-store"));
    response.headers_mut().insert(header::X_CONTENT_TYPE_OPTIONS,header::HeaderValue::from_static("nosniff"));
    response
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{ffi::OsString, os::windows::{ffi::OsStringExt,fs::OpenOptionsExt,io::AsRawHandle}};
    use windows_sys::Win32::{
        Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_DISK, FILE_TYPE_PIPE,
            GetDriveTypeW,GetFileInformationByHandle,GetFileType,
        },
        System::Com::CoTaskMemFree,
        UI::Shell::{FOLDERID_LocalAppData,KF_FLAG_DONT_VERIFY,SHGetKnownFolderPath},
    };

    fn plain(path:&Path)->Check<PathBuf> {
        let value=path.to_str().ok_or("invalid_installation_path")?;
        if value.starts_with(r"\\?\UNC\") { return Err("invalid_installation_path"); }
        let value=PathBuf::from(value.strip_prefix(r"\\?\").unwrap_or(value));
        use std::path::{Component,Prefix};
        let drive=match value.components().next() {
            Some(Component::Prefix(p)) => match p.kind() { Prefix::Disk(drive)=>drive, _=>return Err("invalid_installation_path") },
            _=>return Err("invalid_installation_path"),
        };
        // DRIVE_FIXED is 3; never follow a UNC, remote, USB or unknown root.
        let volume=[drive as u16,b':' as u16,b'\\' as u16,0];
        // SAFETY: points to a four-code-unit, NUL-terminated drive root.
        if !value.is_absolute() || unsafe {GetDriveTypeW(volume.as_ptr())} != 3 {
            return Err("local_fixed_installation_required");
        }
        Ok(value)
    }

    fn local_temp()->Check<PathBuf> {
        let mut path=std::ptr::null_mut();
        // SAFETY: API writes one PWSTR on success; convert before freeing it.
        if unsafe { SHGetKnownFolderPath(&FOLDERID_LocalAppData,KF_FLAG_DONT_VERIFY as u32,std::ptr::null_mut(),&mut path) } != 0 || path.is_null() {
            return Err("private_temp_unavailable");
        }
        // SAFETY: Windows returns a NUL-terminated CoTaskMem allocation.
        let value=unsafe {
            let mut end=0;
            while *path.add(end)!=0 { end+=1; }
            let value=OsString::from_wide(std::slice::from_raw_parts(path,end));
            CoTaskMemFree(path.cast());
            value
        };
        plain(&PathBuf::from(value)).map(|p|p.join("Temp"))
    }

    fn handle(path:&Path, directory:bool)->Check<File> {
        let mut options=fs::OpenOptions::new();
        if directory { options.access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES); }
        else { options.read(true); }
        // No SHARE_DELETE. The projection and descriptor also deny sharing
        // write for the whole serve lifetime. No target-following opens.
        options.share_mode(if directory {FILE_SHARE_READ | FILE_SHARE_WRITE} else {FILE_SHARE_READ})
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | if directory {FILE_FLAG_BACKUP_SEMANTICS} else {0});
        let file=options.open(path).map_err(|_| "unavailable_private_path_or_sharing")?;
        let mut info=BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: a held File owns this handle; Windows writes the local info.
        if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK
            || unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
            || (!directory && info.nNumberOfLinks != 1)
        { return Err("untrusted_private_path_identity"); }
        Ok(file)
    }

    pub(super) fn read_file(path:&Path)->Check<File>{handle(path,false)}

    pub(super) fn anchored_installation()->Check<(PathBuf,Vec<File>,File)> {
        // The staging supervisor must restrict its own root DACL. These
        // handle/format checks are not a new authorization attestation.
        let image=plain(&env::current_exe().map_err(|_|"unavailable_installation_identity")?)?;
        let temp=local_temp()?;
        let rel=image.strip_prefix(&temp).map_err(|_|"installation_not_under_private_temp")?;
        let mut parts=rel.components();
        let root_name=parts.next().and_then(|p|p.as_os_str().to_str()).ok_or("invalid_private_root")?;
        let suffix=root_name.strip_prefix(PREFIX).ok_or("invalid_private_root")?;
        if !(8..=80).contains(&suffix.len()) || !suffix.bytes().all(|b|b.is_ascii_alphanumeric() || b"-_".contains(&b)) {
            return Err("invalid_private_root");
        }
        if parts.as_path()!=Path::new(r"bundle\win-unpacked\resources\gray-engine\chatcoder-gray-review.exe") {
            return Err("invalid_installation_layout");
        }
        let root=temp.join(root_name);
        // Acquire from outer ancestors inward; do not permit deleting or
        // replacing any discovered directory while using the child name.
        let mut chain=image.parent().ok_or("invalid_installation_layout")?.ancestors().collect::<Vec<_>>();
        chain.reverse();
        let mut locked=Vec::new();
        for dir in chain { locked.push(handle(dir,true)?); }
        locked.push(handle(&root.join("capsule"),true)?);
        let exe=read_file(&image)?;
        if plain(&fs::canonicalize(&image).map_err(|_|"unavailable_installation_identity")?)? != image {
            return Err("noncanonical_installation");
        }
        Ok((root,locked,exe))
    }

    pub(super) fn stdio_is_pipe()->bool {
        // SAFETY: borrowed standard-handle queries, no inheritance changes.
        unsafe { GetFileType(io::stdin().as_raw_handle())==FILE_TYPE_PIPE
            && GetFileType(io::stdout().as_raw_handle())==FILE_TYPE_PIPE }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;
    pub(super) fn read_file(_: &Path)->Check<File>{Err("windows_only")}
    pub(super) fn anchored_installation()->Check<(PathBuf,Vec<File>,File)>{Err("windows_only")}
    pub(super) fn stdio_is_pipe()->bool {false}
}

async fn run() -> Check<()> {
    let mut args=env::args_os().skip(1);
    let flag=args.next().and_then(|v|v.into_string().ok()).ok_or("exact_gray_review_switch_required")?;
    if args.next().is_some() || (flag != FLAG && flag != "--health") { return Err("exact_gray_review_switch_required"); }
    if !platform::stdio_is_pipe() { return Err("dedicated_supervisor_pipes_required"); }
    let token=env::var(ENV_TOKEN).ok().filter(|s|lower_hex(s)).ok_or("missing_scoped_http_token")?;
    let mac=hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256,token.as_bytes()),MAC_CONTEXT);
    let capsule=Capsule::open()?;
    let mode=capsule.mode;
    if flag=="--health" { return receipt(health(mode)); }
    let listener=tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST,0)).await.map_err(|_|"local_listener_failed")?;
    let port=listener.local_addr().map_err(|_|"local_listener_failed")?.port();
    let state=Arc::new(Service{capsule:Mutex::new(capsule),mode,mac,host:format!("127.0.0.1:{port}")});
    let app=Router::new().fallback(dispatch).with_state(state);
    let (end, stopped)=tokio::sync::oneshot::channel();
    std::thread::Builder::new().name("gray-review-supervisor".into()).spawn(move||{
        // A stop line, EOF or any malformed input all stop (never run a different action).
        let mut line=[0;9];
        let _=io::stdin().lock().read_exact(&mut line);
        let _=end.send(());
    }).map_err(|_|"supervisor_thread_failed")?;
    receipt(ready(mode,port))?;
    tokio::select!{
        result=axum::serve(listener,app).into_future()=>result.map_err(|_|"local_http_failed")?,
        _=stopped=>{},
        _=tokio::time::sleep(Duration::from_secs(21600))=>{},
    }
    receipt(json!({"event":"stopped","read_only":true}))
}

fn receipt(value:Value)->Check<()> {
    let mut output=io::stdout().lock();
    writeln!(output,"{value}").and_then(|_|output.flush()).map_err(|_|"supervisor_receipt_pipe_closed")
}

#[tokio::main(flavor="current_thread")]
async fn main(){
    if let Err(code)=run().await {
        eprintln!("{}",json!({"event":"error","error":code}));
        std::process::exit(2);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_allowlist_and_selector() {
        assert_eq!(route(&Method::GET,"/api/health"),Some(Route::Health));
        assert_eq!(route(&Method::GET,"/api/gray-review"),Some(Route::Home));
        assert_eq!(route(&Method::GET,"/api/gray-review/sessions/7"),Some(Route::History(7)));
        for target in ["/api/health?x=1","/api/gray-review/sessions/07","/api/gray-review/sessions/-7",
                       "/api/gray-review/sessions/9007199254740992","/api/gray-review/sessions/%37","/api/credentials","/ws/global","/api/batch","/api/exit"] {
            assert!(route(&Method::GET,target).is_none(),"{target}");
        }
        assert!(route(&Method::HEAD,"/api/health").is_none());
        assert!(route(&Method::POST,"/api/gray-review").is_none());
    }

    #[test]
    fn production_or_unknown_manifest_cannot_be_admitted() {
        let data=|source|json!({"schema":SCHEMA,"source_kind":source,"sqlite_sha256":"a".repeat(64),"sqlite_bytes":4096,"project_id":7});
        assert!(manifest(&serde_json::to_vec(&data("synthetic")).unwrap()).is_ok());
        assert_eq!(manifest(&serde_json::to_vec(&data("production")).unwrap()).err(),Some("production_projection_not_admitted"));
        let mut value=data("synthetic");
        value["db_path"]=json!("unused");
        assert_eq!(manifest(&serde_json::to_vec(&value).unwrap()).err(),Some("invalid_projection_manifest"));
    }

    fn synthetic()->Connection {
        let cx=Connection::open_in_memory().unwrap();
        cx.execute_batch(r#"CREATE TABLE projects(id INTEGER PRIMARY KEY,name TEXT);
        CREATE TABLE sessions(id INTEGER PRIMARY KEY,project_id INTEGER,title TEXT,status TEXT);
        CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id INTEGER,thread_id INTEGER,sender_type TEXT,msg_type TEXT,content TEXT,deleted INTEGER);
        INSERT INTO projects VALUES(1,'own'),(2,'sibling');
        INSERT INTO sessions VALUES(7,1,'same owner','active'),(8,2,'not allowed','active');
        INSERT INTO messages VALUES
        (11,7,NULL,'user','text','{"text":"hello"}',0),(12,8,NULL,'user','text','{"text":"sibling"}',0),
        (13,7,NULL,'agent','text','{"text":"deleted"}',1),(14,7,99,'agent','text','{"text":"side"}',0),
        (15,7,NULL,'system','text','{"text":"not user-visible"}',0),(16,7,NULL,'agent','text','{"text":"world"}',0);"#).unwrap();
        cx
    }

    #[test]
    fn projection_never_reads_sibling_side_deleted_or_system_rows() {
        let mut cx=synthetic();
        establish_projection(&mut cx,1,ReviewMode::Synthetic).unwrap();
        assert_eq!(home(&cx,1).unwrap()["sessions"].as_array().unwrap().len(),1);
        assert!(history(&cx,1,8).unwrap().is_none());
        assert_eq!(history(&cx,1,7).unwrap().unwrap()["messages"],
            json!([{"id":11,"sender":"user","text":"hello"},{"id":16,"sender":"agent","text":"world"}]));
        assert!(cx.execute("DELETE FROM messages",[]).is_err());
        assert!(cx.execute("ATTACH DATABASE ':memory:' AS fake",[]).is_err());
    }

    #[test]
    fn raw_or_overcomplete_catalog_is_rejected() {
        let mut cx=synthetic();
        cx.execute("CREATE TABLE credentials(secret TEXT)",[]).unwrap();
        assert_eq!(establish_projection(&mut cx,1,ReviewMode::Synthetic).err(),Some("projection_catalog_not_allowed"));
    }

    #[test]
    fn authorized_manifest_requires_exact_cohort_and_reports_real_mode() {
        let input=|kind,cohort:Option<Value>| {
            let mut value=json!({"schema":SCHEMA,"source_kind":kind,"sqlite_sha256":"b".repeat(64),"sqlite_bytes":4096,"project_id":7});
            if let Some(cohort)=cohort { value["parent_backup_sha256"]=cohort; }
            serde_json::to_vec(&value).unwrap()
        };
        let cohort=json!("c".repeat(64));
        let (_,mode)=manifest(&input("authorized_projection",Some(cohort.clone()))).unwrap();
        assert_eq!(mode,ReviewMode::AuthorizedProjection);
        assert_eq!(health(mode)["scope"],"authorized_projection");
        assert_eq!(ready(mode,1234)["scope"],"authorized_projection");
        let (_,old)=manifest(&input("synthetic",None)).unwrap();
        assert_eq!(health(old)["scope"],"synthetic");
        assert_eq!(ready(old,1234)["scope"],"synthetic");
        for invalid in [None,Some(Value::Null),Some(json!("C".repeat(64))),Some(json!("c".repeat(63)))] {
            assert!(manifest(&input("authorized_projection",invalid)).is_err());
        }
        assert!(manifest(&input("synthetic",Some(cohort))).is_err());
        assert!(manifest(&input("synthetic",Some(Value::Null))).is_err());
    }

    fn authorized_projection() -> Connection {
        let cx=synthetic();
        cx.execute_batch("DELETE FROM messages WHERE session_id=8; DELETE FROM sessions WHERE id=8;                          DELETE FROM projects WHERE id=2; UPDATE projects SET name='chatcoderChat' WHERE id=1").unwrap();
        cx
    }

    #[test]
    fn authorized_projection_requires_one_exact_named_owner_and_scoped_history() {
        let mut cx=authorized_projection();
        let live=ReviewMode::AuthorizedProjection;
        establish_projection(&mut cx,1,live).unwrap();
        assert_eq!(home(&cx,1).unwrap()["project"],json!({"id":1,"name":AUTHORIZED_PROJECT_NAME}));
        assert!(history(&cx,1,8).unwrap().is_none());
        assert_eq!(history(&cx,1,7).unwrap().unwrap()["messages"],
            json!([{"id":11,"sender":"user","text":"hello"},{"id":16,"sender":"agent","text":"world"}]));
        assert!(cx.execute("UPDATE projects SET name='changed'",[]).is_err());

        let mut wrong=authorized_projection();
        wrong.execute("UPDATE projects SET name='ChatCoderChat'",[]).unwrap();
        assert_eq!(establish_projection(&mut wrong,1,live).err(),Some("authorized_projection_owner_mismatch"));
        let mut wrong_id=authorized_projection();
        assert_eq!(establish_projection(&mut wrong_id,2,live).err(),Some("authorized_projection_owner_mismatch"));
    }

    #[test]
    fn authorized_projection_rejects_other_owner_or_extra_catalog() {
        let mode=ReviewMode::AuthorizedProjection;
        for edit in [
            "INSERT INTO projects VALUES(2,'elsewhere')",
            "INSERT INTO projects VALUES(2,'chatcoderChat')",
            "INSERT INTO sessions VALUES(8,2,'other','active')",
            "INSERT INTO messages VALUES(20,9,NULL,'user','text','{}',0)",
        ] {
            let mut mixed=authorized_projection();
            mixed.execute(edit,[]).unwrap();
            assert_eq!(establish_projection(&mut mixed,1,mode).err(),Some("authorized_projection_owner_mismatch"));
        }
        let mut extra=authorized_projection();
        extra.execute("CREATE TABLE credentials(secret TEXT)",[]).unwrap();
        assert_eq!(establish_projection(&mut extra,1,mode).err(),Some("projection_catalog_not_allowed"));
        let mut internal=authorized_projection();
        internal.execute_batch("ANALYZE").unwrap();
        assert_eq!(establish_projection(&mut internal,1,mode).err(),Some("projection_catalog_not_allowed"));
        let mut unkeyed=authorized_projection();
        unkeyed.execute_batch("DROP TABLE messages; CREATE TABLE messages(id INTEGER,session_id INTEGER,thread_id INTEGER,sender_type TEXT,msg_type TEXT,content TEXT,deleted INTEGER);").unwrap();
        assert_eq!(establish_projection(&mut unkeyed,1,mode).err(),Some("projection_columns_not_allowed"));
    }
}
