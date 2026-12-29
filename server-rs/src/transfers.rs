//! 合成库或显式配置的附件目录。文件名只允许一个普通文件，上传不装载、解压或执行内容。
use crate::store::*;
use axum::{
    extract::{FromRequest, Multipart, Request},
    http::HeaderValue,
    response::{IntoResponse, Response},
};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
const LIMIT: usize = 10 * 1024 * 1024;
pub fn valid(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    !name.is_empty()
        && !name.ends_with(['.', ' '])
        && !name.contains(['/', '\\', ':', '?', '*', '"', '<', '>', '|'])
        && !name.chars().any(char::is_control)
        && !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit())
}
pub fn office(path: &Path) -> Result<()> {
    let bad = || fail(422, "文档已损坏或加密，无法预览");
    let file = fs::File::open(path).map_err(|_| bad())?;
    // plan-fix24-8：放宽 Word 文档只读预览上限至 50MB / 解压 150MB（上传仍保持 LIMIT = 10MB）。
    if file.metadata().map_err(|_| bad())?.len() > 50 * 1024 * 1024 {
        return Err(fail(413, "文件超过 50MB 预览上限"));
    }
    let zip = zip::ZipArchive::new(file).map_err(|_| bad())?;
    if zip
        .decompressed_size()
        .is_none_or(|size| size > 150 * 1024 * 1024)
    {
        return Err(fail(413, "文档解压后过大，无法预览"));
    }
    Ok(())
}
fn esc(s: &str) -> String {
    const SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'.')
        .remove(b'-')
        .remove(b'_')
        .remove(b'~');
    percent_encoding::utf8_percent_encode(s, SET).to_string()
}
fn ext(path: &Path) -> String {
    path.extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
}
fn mime(path: &Path, upload: bool) -> &'static str {
    match ext(path).as_str() {
        "webm" if upload => "audio/webm",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "jfif" => "image/jpeg",
        "m4v" => "video/mp4",
        "ogv" => "video/ogg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "opus" => "audio/opus",
        _ => mime_guess::from_path(path)
            .first_raw()
            .unwrap_or("application/octet-stream"),
    }
}
fn category(path: &Path) -> &'static str {
    match ext(path).as_str() {
        "png" | "jpg" | "jpeg" | "jfif" | "gif" | "webp" | "bmp" | "avif" | "svg" => "image",
        "csv" | "tsv" | "xlsx" | "xls" => "spreadsheet",
        "docx" | "pdf" => "document",
        "" | "txt" | "md" | "json" | "yaml" | "yml" | "xml" | "html" | "htm" | "log" | "py"
        | "js" | "ts" | "tsx" | "jsx" | "java" | "go" | "rs" | "c" | "cpp" | "h" | "sh" | "sql"
        | "markdown" | "mjs" | "cjs" | "jsonc" | "toml" | "ini" | "cfg" | "conf" | "css"
        | "scss" | "vue" | "svelte" | "bat" | "ps1" | "cs" | "kt" | "swift" | "rb" | "php"
        | "dart" | "lock" | "gitignore" | "env" => "text",
        _ => "file",
    }
}
pub async fn receive(req: Request) -> Result<(String, Vec<u8>)> {
    let mut multipart = Multipart::from_request(req, &())
        .await
        .map_err(|_| fail(400, "附件格式不正确"))?;
    let invalid = |err: axum::extract::multipart::MultipartError| {
        fail(err.status().as_u16(), "附件数据不完整")
    };
    while let Some(mut file) = multipart.next_field().await.map_err(invalid)? {
        if file.name() != Some("file") {
            continue;
        }
        let name = file.file_name().unwrap_or("unknown").trim().to_owned();
        if !valid(&name) {
            return Err(fail(400, "非法文件名"));
        }
        let mut bytes = vec![];
        while let Some(chunk) = file.chunk().await.map_err(invalid)? {
            if chunk.len() + bytes.len() > LIMIT {
                return Err(fail(413, "文件过大: 10240KB, 超过 10MB 限制"));
            }
            bytes.extend_from_slice(&chunk)
        }
        return Ok((name, bytes));
    }
    Err(crate::input::invalid("body", "file", "missing", V::Null))
}
pub fn save(root: PathBuf, name: String, bytes: Vec<u8>,owner:Option<(i64,i64)>) -> Result {
    let bad = || fail(500, "无法写入上传目录");
    fs::create_dir_all(&root).map_err(|_| bad())?;
    let mut key = [0u8; 8];
    SystemRandom::new().fill(&mut key).map_err(|_| bad())?;
    let id = format!("{:016x}", u64::from_be_bytes(key));
    let dir = root.canonicalize().map_err(|_| bad())?.join(&id);
    fs::create_dir(&dir).map_err(|_| bad())?;
    let target = dir.join(&name);
    let Ok(mut file) = fs::File::create_new(&target) else {
        let _ = fs::remove_dir(&dir);
        return Err(bad());
    };
    if file.write_all(&bytes).and_then(|_| file.flush()).is_err() {
        drop(file);
        let _ = fs::remove_file(&target);
        let _ = fs::remove_dir(&dir);
        return Err(bad());
    }
    let metadata = json!({"file_id":id,"filename":name,"path":format!("{id}/{name}"),"url":format!("/api/uploads/{id}/{}",esc(&name)),"size":bytes.len(),"mime_type":mime(&target,true),"type":category(&target)});
    crate::model_uploads::issued(&root, &metadata, &bytes,owner);
    Ok(metadata)
}
pub async fn send(req: Request, path: PathBuf, download: bool) -> Result<Response> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let ext = ext(&path);
    let kind = if download || matches!(ext.as_str(), "htm" | "html" | "js" | "mjs" | "xhtml") {
        "attachment"
    } else {
        "inline"
    };
    let encoded = esc(&name);
    let disposition = if encoded == name {
        format!("{kind}; filename=\"{name}\"")
    } else {
        format!("{kind}; filename*=utf-8''{encoded}")
    };
    let mut res = tower_http::services::ServeFile::new(&path)
        .try_call(req)
        .await
        .map_err(|_| fail(404, "文件不存在"))?
        .into_response();
    if res.status() == 404 {
        return Err(fail(404, "文件不存在"));
    }
    let h = res.headers_mut();
    h.insert("content-type", HeaderValue::from_static(mime(&path, false)));
    h.insert(
        "content-disposition",
        HeaderValue::from_str(&disposition).map_err(|_| fail(400, "非法文件名"))?,
    );
    h.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        "content-security-policy",
        HeaderValue::from_static(if ext == "pdf" {
            "default-src 'none'"
        } else {
            "sandbox; default-src 'none'"
        }),
    );
    Ok(res)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filenames() {
        for name in ["", "..", "CON.txt", "a\\b", "1:2", "COM1", "lpt9.ini", "a."] {
            assert!(!valid(name))
        }
        for name in ["sample.txt", "图 1.png", "d-1_2.md"] {
            assert!(valid(name))
        }
        assert_eq!(esc("白+.txt"), "%E7%99%BD%2B.txt");
    }
}
