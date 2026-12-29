//! Local-only extension mutations. Every filesystem root must come from the host.
use crate::{App, input::Input, microapps::blocked, store::*};
use std::{
    env,
    path::{Component, Path, PathBuf},
    time::Duration,
};
use tokio::sync::Semaphore;

#[path = "addon_market.rs"]
mod browse;
#[path = "addon_checkpoints.rs"]
mod checkpoints;
#[path = "addon_community.rs"]
mod community;
#[path = "addon_diagnostics.rs"]
mod diagnostics;
#[path = "addon_exports.rs"]
mod exports;
#[path = "addon_plugins.rs"]
mod extras;
#[path = "addon_git.rs"]
mod git_catalog;
#[path = "addon_install.rs"]
mod install;
#[path = "addon_micro.rs"]
mod micro;
#[path = "addon_provider.rs"]
mod provider;
#[path = "addon_scan.rs"]
mod scan;
#[path = "addon_skills.rs"]
mod skills;
pub use diagnostics::set_port;

pub const ROUTES: &[(&str, &str)] = &[
    ("GET PUT", "/api/community/blocklist"),
    ("GET", "/api/community/identity"),
    ("GET", "/api/community/list"),
    ("GET", "/api/community/detail"),
    ("POST", "/api/community/install"),
    ("GET", "/api/market/browse"),
    ("POST", "/api/market/install"),
    ("POST", "/api/providers/{provider_id}/test"),
    ("POST", "/api/providers/{provider_id}/scan"),
    ("POST", "/api/microapps/import"),
    ("DELETE", "/api/microapps/{appId}/{version}"),
    ("POST", "/api/skills/import-local"),
    ("POST", "/api/skills/repos/import"),
    ("POST", "/api/skills/scan"),
    ("POST", "/api/mcp-servers/scan"),
    ("POST", "/api/memories/consolidate"),
    ("GET", "/api/diagnostics"),
    ("POST", "/api/diagnostics/checkpoints/cleanup"),
    ("POST", "/api/plugins/install-dir"),
    ("POST", "/api/plugins/install-git"),
    ("POST", "/api/skills/repos/{repo_id}/sync"),
    ("DELETE", "/api/plugins/{name}"),
];

pub fn accepts_upload(path: &str) -> bool {
    path == "/api/microapps/import"
}
pub async fn upload(
    app: &App,
    _i: Input,
    req: axum::extract::Request,
) -> Result<axum::response::Response> {
    use axum::response::IntoResponse;
    require_write(app)?;
    let result = micro::upload(req).await?;
    app.disk.clear();
    Ok(axum::Json(result).into_response())
}

fn require_write(app: &App) -> Result<()> {
    if !app.db.writable() {
        return Err(fail(403, "当前数据库为只读"));
    }
    Ok(())
}

static IO: Semaphore = Semaphore::const_new(3);
async fn disk<T: Send + 'static>(action: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    let permit = tokio::time::timeout(Duration::from_secs(2), IO.acquire())
        .await
        .map_err(|_| fail(503, "本地扩展读写繁忙"))?
        .map_err(|_| fail(503, "服务正在关闭"))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        action()
    })
    .await
    .map_err(|_| fail(500, "本地扩展处理异常"))?
}

fn local(path: &Path) -> Result<()> {
    if !path.is_absolute() {
        return Err(fail(403, "仅允许本机绝对路径"));
    }
    let mut current = PathBuf::new();
    for part in path.components() {
        match part {
            Component::RootDir => {}
            Component::Prefix(prefix) if matches!(prefix.kind(), std::path::Prefix::Disk(_)) => {}
            Component::Normal(name) if valid_name(&name.to_string_lossy()) => {}
            _ => return Err(fail(403, "仅允许本机常规路径")),
        }
        current.push(part);
        if blocked(&current) {
            return Err(fail(403, "目录包含链接，已取消操作"));
        }
    }
    Ok(())
}

// Also reject Windows aliases on other platforms so a library is portable.
fn valid_name(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name
            .chars()
            .any(|ch| ch.is_control() || r#":/\<>|?*""#.contains(ch))
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    !matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) && !["COM", "LPT"].iter().any(|key| {
        stem.strip_prefix(key)
            .is_some_and(|s| s.chars().count() == 1 && "0123456789¹²³".contains(s))
    })
}
fn root(var: &str) -> Result<PathBuf> {
    let p = env::var_os(var)
        .map(PathBuf::from)
        .filter(|p| p.parent().is_some() && p.file_name().is_some())
        .ok_or_else(|| fail(403, "宿主未授权本机资源目录"))?;
    local(&p)?;
    Ok(p)
}
fn library() -> Result<PathBuf> {
    root("CHATCODER_MICROAPP_ROOT")
}
fn source(name: &str) -> Result<PathBuf> {
    let base = root("CHATCODER_ADDON_SOURCE_ROOT")?;
    let p = PathBuf::from(name);
    if !p.starts_with(&base) {
        return Err(fail(403, "目录不在宿主授权范围内"));
    }
    local(&p)?;
    if !p.exists() {
        return Err(fail(404, "路径不存在"));
    }
    Ok(p)
}
pub(crate) fn random() -> Result<String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| fail(500, "不能生成随机标识"))?;
    Ok(format!("{:032x}", u128::from_be_bytes(bytes)))
}

pub async fn handle(app: &App, i: Input) -> Result {
    if i.method != "GET" {
        require_write(app)?
    }
    match i.route {
        "/api/microapps/{appId}/{version}" => disk(move || micro::delete(i)).await,
        "/api/plugins/install-git" | "/api/skills/repos/{repo_id}/sync" => {
            git_catalog::handle(app, i).await
        }
        "/api/skills/import-local" => skills::import(&app.db, i).await,
        "/api/skills/repos/import" => exports::repo(&app.db, i).await,
        "/api/skills/scan" => scan::skills(&app.db, i).await,
        "/api/mcp-servers/scan" => scan::connectors().await,
        "/api/market/browse" => browse::browse(&app.db, i).await,
        "/api/market/install" => install::install(app.db.clone(), i).await,
        "/api/providers/{provider_id}/test" | "/api/providers/{provider_id}/scan" => {
            provider::run(&app.db, &app.settings, i).await
        }
        "/api/memories/consolidate" => exports::memory(&app.db, i).await,
        "/api/plugins/install-dir" | "/api/plugins/{name}" => {
            extras::change(app.db.clone(), i).await
        }
        "/api/diagnostics" => diagnostics::status(&app.db, &i).await,
        "/api/diagnostics/checkpoints/cleanup" => checkpoints::cleanup(app.db.clone(), i).await,
        p if p.starts_with("/api/community/") => {
            let writable = app.db.writable();
            let settings = env::var_os("CHATCODER_USER_CONFIG")
                .map(PathBuf::from)
                .unwrap_or_else(|| app.db.path.with_extension("settings.json"));
            disk(move || community::handle(i, writable, &settings)).await
        }
        _ => Err(fail(404, "接口不存在")),
    }
}
