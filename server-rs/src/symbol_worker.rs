//! 单独进程顺序扫描。只构建工作区自己的索引库，不加载主库。
use crate::{store::*, symbol_parse};
use rusqlite::OpenFlags;
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
const SCHEMA:&str="
CREATE TABLE IF NOT EXISTS symbols(id INTEGER PRIMARY KEY AUTOINCREMENT,file_path TEXT NOT NULL,kind TEXT NOT NULL,name TEXT NOT NULL,qualified_name TEXT,line_start INTEGER,line_end INTEGER,signature TEXT,doc TEXT,parent_id INTEGER,hash TEXT);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);
CREATE INDEX IF NOT EXISTS idx_symbols_kind ON symbols(kind);
CREATE TABLE IF NOT EXISTS files(file_path TEXT PRIMARY KEY,mtime REAL,size INTEGER,sha1 TEXT,symbol_count INTEGER,updated_at REAL);";
const STATE: &str = "CREATE TABLE IF NOT EXISTS index_state(key TEXT PRIMARY KEY,value TEXT)";
fn blocked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}
pub fn safe_root(path: &Path) -> bool {
    path.is_absolute()
        && path.parent().is_some()
        && path
            .symlink_metadata()
            .is_ok_and(|m| m.is_dir() && !blocked(&m))
}
fn io_error(_: std::io::Error) -> Fault {
    fail(409, "无法访问索引工作区")
}
pub fn open(ws: &Path, state: bool, write: bool) -> Result<Option<Connection>> {
    if !safe_root(ws) {
        return if write {
            Err(fail(400, "工作区不可用"))
        } else {
            Ok(None)
        };
    }
    let dir = ws.join(".chatcoder");
    if !dir.exists() {
        if !write {
            return Ok(None);
        }
        if let Err(e) = fs::create_dir(&dir)
            && e.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err(io_error(e));
        }
    }
    if !safe_root(&dir) {
        return Err(fail(400, "索引目录必须是普通目录"));
    }
    let name = if state {
        "index_state.db"
    } else {
        "symbols.db"
    };
    let path = dir.join(name);
    for suffix in ["", "-wal", "-shm", "-journal"] {
        if let Ok(md) = dir.join(format!("{name}{suffix}")).symlink_metadata()
            && (blocked(&md) || !md.is_file())
        {
            return Err(fail(400, "索引中不能使用链接"));
        }
    }
    if !write && !path.is_file() {
        return Ok(None);
    }
    let flags = if write {
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let db = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NOFOLLOW)?;
    db.busy_timeout(Duration::from_millis(if state { 400 } else { 750 }))?;
    db.execute_batch("PRAGMA trusted_schema=OFF;")?;
    if write {
        db.execute_batch("PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;")?;
        db.execute_batch(if state { STATE } else { SCHEMA })?;
    }
    Ok(Some(db))
}
pub fn counts(c: &Connection) -> Result {
    Ok(c.query_row("SELECT count(*),(SELECT count(*) FROM symbols),max(updated_at) FROM files",[],|r|
     Ok(json!({"available":true,"files":r.get::<_,i64>(0)?,"symbols":r.get::<_,i64>(1)?,"last_updated":r.get::<_,Option<f64>>(2)?})))?)
}
fn accepted(path: &Path) -> bool {
    matches!(
        ext(path).as_str(),
        "py" | "pyi"
            | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "vue"
            | "svelte"
            | "java"
            | "kt"
            | "go"
            | "rs"
            | "cs"
            | "c"
            | "cpp"
            | "cc"
            | "h"
            | "hpp"
            | "rb"
            | "php"
            | "swift"
            | "scala"
            | "sh"
            | "ps1"
            | "sql"
    )
}
fn ext(path: &Path) -> String {
    path.extension()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}
fn emit(v: V) -> Result<()> {
    writeln!(std::io::stdout().lock(), "{v}").map_err(io_error)
}
fn collect(ws: &Path, max: usize) -> Result<Vec<PathBuf>> {
    let mut found = vec![];
    let mut pending = vec![ws.to_path_buf()];
    let mut start = Instant::now();
    while let Some(path) = pending.pop() {
        if !safe_root(&path) {
            continue;
        }
        let Ok(mut entries) = fs::read_dir(&path).map(|scan| scan.flatten().collect::<Vec<_>>())
        else {
            continue;
        };
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            if start.elapsed() > Duration::from_millis(250) {
                emit(
                    json!({"status":"scanning","progress":(1+found.len()/500).min(10),"files_scanned":found.len()}),
                )?;
                start = Instant::now()
            }
            let p = entry.path();
            let Ok(md) = p.symlink_metadata() else {
                continue;
            };
            if blocked(&md) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if md.is_dir() {
                if !matches!(
                    name.as_str(),
                    "node_modules"
                        | ".git"
                        | "__pycache__"
                        | ".venv"
                        | "venv"
                        | "dist"
                        | "build"
                        | ".next"
                        | ".nuxt"
                        | "target"
                        | ".idea"
                        | ".vscode"
                        | ".chatcoder"
                        | ".mypy_cache"
                        | ".ruff_cache"
                        | ".pytest_cache"
                ) {
                    pending.push(p)
                }
            } else if md.is_file() && accepted(&p) && !name.starts_with(".env") {
                found.push(p);
                if max != 0 && found.len() >= max {
                    return Ok(found);
                }
            }
        }
    }
    Ok(found)
}
fn opt(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(default)
}
fn seconds(stamp: SystemTime) -> f64 {
    stamp
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}
fn scan(ws: &Path, rebuild: bool) -> Result<()> {
    let mut c = open(ws, false, true)?.ok_or_else(|| fail(404, "索引库缺失"))?;
    let max = opt("CHATCODER_SYMBOL_INDEX_MAX_FILES", 0);
    let cap = opt("CHATCODER_SYMBOL_INDEX_MAX_FILE_BYTES", 1500000).min(16 * 1024 * 1024);
    let mut old: HashMap<String, (String, f64, i64)> = c
        .prepare("SELECT file_path,sha1,mtime,size FROM files")?
        .query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?, r.get(3)?))))?
        .collect::<rusqlite::Result<_>>()?;
    emit(json!({"status":"scanning","progress":1,"files_scanned":0}))?;
    let files = collect(ws, max)?;
    let total = files.len();
    let mut last = Instant::now();
    emit(json!({"status":"parsing","progress":10,"files_total":total,"files_scanned":0}))?;
    for (index, path) in files.into_iter().enumerate() {
        if last.elapsed() > Duration::from_millis(250) {
            emit(
                json!({"status":"parsing","progress":10+index*85/total.max(1),"files_scanned":index,"files_total":total}),
            )?;
            last = Instant::now();
        }
        let rel = path
            .strip_prefix(ws)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let prev = old.remove(&rel);
        let Ok(meta) = path.symlink_metadata() else {
            continue;
        };
        if blocked(&meta) || !meta.is_file() || meta.len() > cap as u64 {
            continue;
        }
        let Ok(mtime) = meta.modified().map(seconds) else {
            continue;
        };
        let bytes = meta.len() as i64;
        if !rebuild && prev.as_ref().is_some_and(|x| x.1 == mtime && x.2 == bytes) {
            continue;
        }
        let Ok(file) = fs::File::open(&path) else {
            continue;
        };
        let mut data = vec![];
        if file.take(cap as u64 + 1).read_to_end(&mut data).is_err() || data.len() as i64 != bytes {
            continue;
        }
        let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, &data);
        let sha = digest
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        if !rebuild && prev.as_ref().is_some_and(|v| v.0 == sha) {
            c.execute(
                "UPDATE files SET mtime=?,size=? WHERE file_path=?",
                params![mtime, bytes, rel],
            )?;
            continue;
        }
        let items = symbol_parse::parse(
            &String::from_utf8_lossy(&data),
            matches!(ext(&path).as_str(), "py" | "pyi"),
        );
        let tx = c.transaction()?;
        tx.execute("DELETE FROM symbols WHERE file_path=?", [&rel])?;
        {
            let mut stmt=tx.prepare_cached("INSERT INTO symbols (file_path,kind,name,qualified_name,line_start,line_end,signature,doc,parent_id,hash) VALUES(?,?,?,?,?,?,?,?,?,?)")?;
            for s in &items {
                stmt.execute(params![
                    rel,
                    s.kind,
                    s.name,
                    s.qualified,
                    s.start,
                    s.end,
                    s.signature,
                    s.doc,
                    s.parent,
                    sha
                ])?;
            }
        }
        tx.execute("INSERT OR REPLACE INTO files(file_path,mtime,size,sha1,symbol_count,updated_at)VALUES(?,?,?,?,?,?)",params![rel,mtime,bytes,sha,items.len() as i64,seconds(SystemTime::now())])?;
        tx.commit()?;
    }
    let tx = c.transaction()?;
    for path in old.keys() {
        if !Path::new(path)
            .components()
            .all(|p| matches!(p, std::path::Component::Normal(_)))
        {
            continue;
        }
        if let Ok(false) = ws.join(path).try_exists() {
            tx.execute("DELETE FROM symbols WHERE file_path=?", [path])?;
            tx.execute("DELETE FROM files WHERE file_path=?", [path])?;
        }
    }
    tx.commit()?;
    let stats = counts(&c)?;
    emit(
        json!({"status":"ready","files":stats["files"],"symbols":stats["symbols"],"progress":100,
   "last_updated":stats["last_updated"].as_f64().unwrap_or_else(||seconds(SystemTime::now()))}),
    )
}
pub fn run() -> bool {
    let mut line = String::new();
    if std::io::stdin().read_line(&mut line).is_err() {
        return false;
    }
    let Ok((path, force)) = serde_json::from_str::<(String, bool)>(&line) else {
        return false;
    };
    // 管道在父进程退出后关闭；防止独立 worker 变成孤儿继续写入。
    std::thread::spawn(|| {
        let _ = std::io::stdin().read(&mut [0u8]);
        std::process::exit(2);
    });
    scan(Path::new(&path), force).is_ok()
}
