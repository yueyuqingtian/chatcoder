//! 内容指纹缓存。只在归属与文件授权成功后调用；每次从磁盘重读，同一快照用于摘要与解析。
use crate::{
    input::Input,
    office::{MB, broken, limit},
    store::*,
};
use axum::{
    body::Bytes,
    response::{IntoResponse, Response},
};
use ring::digest::{Context, SHA256};
use std::{collections::VecDeque, fs::File, io::Read, path::Path, sync::Mutex};
struct Entry {
    key: [u8; 32],
    body: Bytes,
}
static CACHE: Mutex<VecDeque<Entry>> = Mutex::new(VecDeque::new());
const BUDGET: usize = 8 * MB;
fn hash(path: &Path, bytes: &[u8], i: &Input) -> [u8; 32] {
    let mut ctx = Context::new(&SHA256);
    let mut add = |data: &[u8]| {
        ctx.update(&data.len().to_be_bytes());
        ctx.update(data)
    };
    add(path.as_os_str().as_encoded_bytes());
    add(i.route.as_bytes());
    // 所有查询项均参与，缺省和显式空值不合并。
    let mut query = i.query.iter().collect::<Vec<_>>();
    query.sort_by(|a, b| a.0.cmp(b.0));
    for (key, value) in query {
        add(key.as_bytes());
        add(value.as_bytes());
    }
    add(bytes);
    let mut key = [0; 32];
    key.copy_from_slice(ctx.finish().as_ref());
    key
}
fn encode(body: Bytes) -> Response {
    ([("content-type", "application/json")], body).into_response()
}
pub fn serve(path: &Path, i: &Input) -> Result<Response> {
    let mut bytes = vec![];
    let f = File::open(path).map_err(|_| broken())?;
    let is_slides = i.route == "/api/preview/slides";
    // plan-fix24-8：企业 PPTX 模板内嵌母版图常见超过 10MB，放宽幻灯片预览至 50MB、表格至 20MB。
    let max_file = if is_slides { 50 * MB } else { 20 * MB };
    let max_label = if is_slides { "50MB" } else { "20MB" };
    if f.metadata().map_err(|_| broken())?.len() > max_file as u64 {
        return Err(fail(413, &format!("文件超过 {max_label} 预览上限")));
    }
    f.take((max_file + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| broken())?;
    if bytes.len() > max_file {
        return Err(fail(413, &format!("文件超过 {max_label} 预览上限")));
    }
    let key = hash(path, &bytes, i);
    if let Some(hit) = CACHE.lock().unwrap().iter().find(|e| e.key == key) {
        return Ok(encode(hit.body.clone()));
    }
    let parsed = if is_slides {
        crate::slides::read(path, bytes)?
    } else {
        crate::sheets::handle(path, i, bytes)?
    };
    let body = Bytes::from(serde_json::to_vec(&parsed).map_err(|_| broken())?);
    if body.len() > 32 * MB {
        return Err(limit());
    }
    if body.len() <= BUDGET {
        let mut cache = CACHE.lock().unwrap();
        cache.retain(|e| e.key != key);
        while cache.len() >= 4
            || body.len() + cache.iter().map(|e| e.body.len()).sum::<usize>() > BUDGET
        {
            cache.pop_front();
        }
        cache.push_back(Entry {
            key,
            body: body.clone(),
        })
    }
    Ok(encode(body))
}
