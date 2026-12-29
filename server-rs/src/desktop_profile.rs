//! 独立的 Rust 桌面资料库。首次只接空目录，重开同时要求标记、应用号和独占锁。
//! 旧 CLI / 一次性 preview 不被此路径接管；桌面不隐式发现或迁移已有资料。
use axum::{
    extract::Request,
    http::{HeaderMap, Method, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use ring::digest::{SHA256, digest};
use rusqlite::{Connection, OpenFlags};
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

#[path="collab_profile.rs"]
pub(crate) mod collab_profile;
const ORIGIN: &str = "chatcoder-ui://workspace";
const TOKEN: &str = "x-chatcoder-desktop";
const MAGIC: &[u8] = b"ChatCoder:rust-desktop:v1\n";
pub(crate) const APP_ID: i64 = 0x43435231;
pub(crate) const PROFILE_MARKER_NAME: &str = ".chatcoder-rust-profile";
type Check<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Clone)]
pub(super) struct Guard {
    host: String,
    fingerprint: ring::digest::Digest,
}

pub(super) struct Profile {
    pub desktop: bool,
    signature: Option<ring::digest::Digest>,
    _lock: Option<File>,
}

pub(super) fn ordinary(path: &Path) -> bool {
    if !path.is_absolute()
        || path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use std::path::{Component, Prefix};
        if !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
        {
            return false;
        }
        if path.components().skip(2).any(|c| {
            !matches!(c, Component::Normal(v) if !v.to_string_lossy().contains(':')
                && !v.to_string_lossy().ends_with(['.', ' ']))
        }) {
            return false;
        }
        path.ancestors().all(|p| {
            p.symlink_metadata()
                .is_ok_and(|m| m.file_attributes() & 0x400 == 0)
        })
    }
    #[cfg(not(windows))]
    path.ancestors()
        .all(|p| p.symlink_metadata().is_ok_and(|m| !m.is_symlink()))
}

pub(super) fn single_file(path: &Path) -> bool {
    if !ordinary(path) || !path.is_file() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        let Ok(file) = File::open(path) else {
            return false;
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: 仅查询本函数持有的已开文件，输出结构在调用期间可写。
        let found = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
        found != 0 && info.nNumberOfLinks == 1
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        path.metadata().is_ok_and(|m| m.nlink() == 1)
    }
    #[cfg(not(any(unix, windows)))]
    false
}

fn existing(path: &Path, dir: bool) -> bool {
    match path.symlink_metadata() {
        Ok(_) if dir => ordinary(path) && path.is_dir(),
        Ok(_) => single_file(path),
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

fn lock(root: &Path, create: bool) -> Check<File> {
    let marker = root.join(PROFILE_MARKER_NAME);
    let file = root.join("chatcoder.sqlite3");
    if create {
        if fs::read_dir(root)?.next().is_some() {
            return Err("桌面首次启动只允许空白专用目录".into());
        }
    } else if !single_file(&marker)
        || !single_file(&file)
        || !existing(&root.join("workspace"), true)
        || ![
            "settings.json",
            "chatcoder.sqlite3-wal",
            "chatcoder.sqlite3-shm",
            "chatcoder.sqlite3-journal",
        ]
        .iter()
        .all(|name| existing(&root.join(name), false))
    {
        return Err("资料库文件缺失、指向链接或不属于独立桌面".into());
    }
    let mut marker = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(create)
        .open(&marker)?;
    marker
        .try_lock()
        .map_err(|_| "资料库已由其他桌面实例打开")?;
    if create {
        marker.write_all(MAGIC)?;
        marker.sync_all()?;
    } else {
        let mut buf = [0u8; MAGIC.len()];
        if marker.metadata()?.len() != buf.len() as u64
            || marker.read_exact(&mut buf).is_err()
            || buf != MAGIC
        {
            return Err("桌面资料库标记不匹配".into());
        }
        let conn = Connection::open_with_flags(&file, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let app: i64 = conn.pragma_query_value(None, "application_id", |r| r.get(0))?;
        if app != APP_ID {
            return Err("非本机 Rust 桌面资料库，拒绝修改".into());
        }
        crate::schema_copy::verify_desktop_tables(&conn)?;
    }
    Ok(marker)
}

impl Profile {
    pub fn open(path: &Path, create: bool, writable: bool, index: bool) -> Check<Self> {
        let origin = env::var_os("CHATCODER_DESKTOP_ORIGIN");
        let profile = env::var_os("CHATCODER_DESKTOP_PROFILE").map(PathBuf::from);
        let token = env::var_os("CHATCODER_DESKTOP_TOKEN");
        let desktop = origin.as_deref() == Some(std::ffi::OsStr::new(ORIGIN));
        if profile.is_none() && token.is_none() {
            if origin.is_some() && (!desktop || !create) {
                return Err("一次性桌面试验要求新建独立数据库及指定来源".into());
            }
            return Ok(Self {
                desktop,
                signature: None,
                _lock: None,
            });
        }
        let root = profile.ok_or("缺少桌面资料专用目录")?;
        let cfg = env::var_os("CHATCODER_USER_CONFIG").map(PathBuf::from);
        let workspace = env::var_os("WORKSPACE_ROOT").map(PathBuf::from);
        if !desktop
            || !writable
            || index
            || !ordinary(&root)
            || !root.is_dir()
            || path != root.join("chatcoder.sqlite3")
            || cfg != Some(root.join("settings.json"))
            || workspace.is_some_and(|p| p != root.join("workspace"))
        {
            return Err("桌面路径或启动参数不匹配".into());
        }
        let token = token
            .and_then(|s| s.into_string().ok())
            .ok_or("缺少本机桌面授权")?;
        if token.len() != 64
            || !token
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err("本机桌面授权格式不正确".into());
        }
        Ok(Self {
            desktop,
            signature: Some(digest(&SHA256, token.as_bytes())),
            _lock: Some(lock(&root, create)?),
        })
    }

    pub fn seal(&self, file: &Path, create: bool) -> Check<()> {
        if self.signature.is_some() && create {
            let conn = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
            crate::schema_copy::verify_desktop_tables(&conn)?;
            conn.pragma_update(None, "application_id", APP_ID)?;
            let saved: i64 = conn.pragma_query_value(None, "application_id", |r| r.get(0))?;
            if saved != APP_ID {
                return Err("未能写入桌面资料库应用标记".into());
            }
        }
        Ok(())
    }

    pub fn guard(&self, port: u16) -> Option<Guard> {
        self.signature.map(|fingerprint| Guard {
            fingerprint,
            host: format!("127.0.0.1:{port}"),
        })
    }
}

fn single(headers: &HeaderMap, key: &str, value: &str) -> bool {
    let mut it = headers.get_all(key).iter();
    it.next().is_some_and(|s| s == value) && it.next().is_none()
}

impl Guard {
    fn accepts(&self, req: &Request) -> bool {
        let headers = req.headers();
        let origin = single(headers, "origin", ORIGIN);
        if !single(headers, "host", &self.host) || (headers.contains_key(header::ORIGIN) && !origin)
        {
            return false;
        }
        if req.method() == Method::OPTIONS {
            return origin && headers.contains_key(header::ACCESS_CONTROL_REQUEST_METHOD);
        }
        if req.method() == Method::GET
            && req.uri().path() == "/api/health"
            && !headers.contains_key(TOKEN)
        {
            return true;
        }
        let mut it = headers.get_all(TOKEN).iter();
        it.next().is_some_and(|v| {
            v.len() == 64 && digest(&SHA256, v.as_bytes()).as_ref() == self.fingerprint.as_ref()
        }) && it.next().is_none()
    }
    pub(super) async fn serve(self, mut req: Request, next: Next) -> Response {
        if !self.accepts(&req) {
            return crate::store::fail(403, "请从本机工作台操作").into_response();
        }
        let health = matches!(*req.method(), Method::GET | Method::HEAD)
            && req.uri().path() == "/api/health";
        let supplied = req.headers().contains_key(TOKEN);
        req.headers_mut().remove(TOKEN);
        // 只在已核 Host / Origin 的专用桌面入口提供简短探活。
        // 匿名请求不进入含 PID、路径和索引诊断的已授权分发。
        let mut response = if health && !supplied {
            axum::Json(serde_json::json!({
                "service":"chatcoder","status":"ok","engine":"rust",
                "version":crate::desktop_info::version()
            })).into_response()
        } else {
            next.run(req).await
        };
        if health {
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                axum::http::HeaderValue::from_static("no-store"),
            );
        }
        response
    }
}
