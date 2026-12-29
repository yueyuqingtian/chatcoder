//! plan-20261216-native-qa：桌面状态查询不拉起进程，主动操作只来自已启用的本机壳层。
use crate::{input::Input, store::*};
use axum::http::{HeaderMap, header::ORIGIN};
use std::{env, path::PathBuf};

#[cfg(windows)]
#[path = "desktop_picker.rs"]
mod picker;
#[cfg(windows)]
#[path = "desktop_probe.rs"]
mod probe;
#[cfg(windows)]
#[path = "desktop_cancel.rs"]
pub(crate) mod cancel;
#[cfg(windows)]
pub(crate) use probe::PipeCallErr;
#[cfg(windows)]
#[path = "desktop_actions.rs"]
mod actions;
#[cfg(windows)]
#[path = "desktop_tools.rs"]
pub(crate) mod tools;

pub(crate) fn offer(tools_out: &mut Vec<V>) {
    #[cfg(windows)]
    if enabled() && crate::global::limits().desktop_controls
        && resolve(candidates()).is_some()
    {
        tools_out.push(actions::schema());
        tools_out.extend(tools::schemas());
    }
    #[cfg(not(windows))]
    let _ = tools_out;
}

#[cfg(windows)]
pub(crate) async fn pipe(data: &V, limit: std::time::Duration) -> Result {
    if !enabled() || !crate::global::limits().desktop_controls {
        return Err(fail(403, "桌面应用操作已关闭"));
    }
    let path = path().await?.ok_or_else(|| fail(409, "电脑操控内核不可用，请在设置中检测"))?;
    probe::pipe_call(path, data, limit).await
}

#[cfg(windows)]
pub(crate) async fn pipe_classified(
    data: &V,
    limit: std::time::Duration,
) -> std::result::Result<V, probe::PipeCallErr> {
    if !enabled() || !crate::global::limits().desktop_controls {
        return Err(probe::PipeCallErr::NotDispatched(fail(403, "桌面应用操作已关闭")));
    }
    let path = path()
        .await
        .map_err(probe::PipeCallErr::NotDispatched)?
        .ok_or_else(|| probe::PipeCallErr::NotDispatched(fail(409, "电脑操控内核不可用，请在设置中检测")))?;
    probe::pipe_call_classified(path, data, limit).await
}

#[cfg(windows)]
pub(crate) async fn caps() -> Option<V> {
    if !enabled() || !crate::global::limits().desktop_controls {
        return None;
    }
    let path = path().await.ok()??;
    probe::ensure_caps(path).await
}

pub(crate) async fn control(args: &V) -> Result {
    #[cfg(windows)]
    if enabled() && crate::global::limits().desktop_controls {
        let path = path().await?.ok_or_else(|| fail(409, "电脑操控内核不可用，请在设置中检测"))?;
        return probe::control(path, args).await;
    }
    let _ = args;
    Err(fail(403, "桌面应用操作已关闭或当前平台不支持"))
}
#[cfg(windows)]
#[path = "desktop_reveal.rs"]
mod reveal;

pub(crate) fn version() -> &'static str {
    // 与 FastAPI 的 health / update-check 同为服务协议版本，不冒充桌面安装包的发版源。
    "0.4.0"
}
pub(crate) fn needs_host(route: &str) -> bool {
    matches!(
        route,
        "/api/desktop/probe" | "/api/utils/pick-directory" | "/api/utils/open-path"
    )
}
pub(crate) fn allowed_origin(headers: &HeaderMap, desktop: bool) -> bool {
    let mut origins = headers.get_all(ORIGIN).iter();
    desktop
        && origins
            .next()
            .is_some_and(|v| v == "chatcoder-ui://workspace")
        && origins.next().is_none()
}
fn enabled() -> bool {
    cfg!(windows) && env::var_os("CHATCODER_DESKTOP_INTERACTIVE").is_some_and(|v| v == "1")
}

/// 服务启动后默认后台拉起电脑操控内核，保证设置页与工具调用开箱即用。
pub(crate) fn warm_start() {
    #[cfg(windows)]
    if enabled() && crate::global::limits().desktop_controls {
        tokio::spawn(async {
            if let Ok(Some(exe)) = path().await {
                if let Err(err) = probe::ensure_started(exe).await {
                    eprintln!("[desktop-core] 默认启动失败: {}", err.1);
                }
            }
        });
    }
}
fn candidates() -> Vec<PathBuf> {
    let mut paths = vec![];
    if let Some(path) = env::var_os("CHATCODER_DESKTOP_CORE_EXE") {
        // 显式指定的内核缺失时不悄悄执行其他位置的程序。
        paths.push(PathBuf::from(path));
    } else if let Some(dir) = env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from))
    {
        paths.push(dir.join("_internal/desktop-core/desktop-core.exe"));
        paths.push(dir.join("desktop-core/desktop-core.exe"));
    }
    paths
}
#[cfg(windows)]
fn local(path: &std::path::Path) -> bool {
    use std::path::{Component, Prefix};
    path.is_absolute()
        && matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
        && path
            .components()
            .skip(2)
            .all(|c| matches!(c,Component::Normal(v) if !v.to_string_lossy().contains(':')))
}
fn resolve(paths: Vec<PathBuf>) -> Option<PathBuf> {
    paths.into_iter().find(|p| {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if !local(p)
                || p.ancestors().any(|a| {
                    !a.symlink_metadata()
                        .is_ok_and(|m| m.file_attributes() & 0x400 == 0)
                })
            {
                return false;
            }
        }
        p.is_absolute()
            && p.file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("desktop-core.exe"))
            && p.symlink_metadata().is_ok_and(|m| m.is_file())
    })
}
async fn path() -> Result<Option<PathBuf>> {
    tokio::task::spawn_blocking(|| resolve(candidates()))
        .await
        .map_err(|_| fail(500, "内核路径检查中断"))
}
async fn status() -> Result {
    let path = path().await?;
    #[cfg(windows)]
    let running = path.is_some() && probe::running().await;
    #[cfg(not(windows))]
    let running = false;
    Ok(
        json!({"core_found":path.is_some(),"core_path":path.unwrap_or_default().to_string_lossy(),"running":running,"info":{}}),
    )
}
async fn detect() -> Result {
    if !enabled() {
        return Err(fail(403, "未获本机桌面检测许可"));
    }
    #[cfg(windows)]
    {
        let path = path().await?.ok_or_else(|| fail(400,"内核不可用：桌面操控内核未找到。请在 tools/desktop-core 下运行 build.ps1 编译，或用 CHATCODER_DESKTOP_CORE_EXE 指定路径。"))?;
        probe::detect(path).await
    }
    #[cfg(not(windows))]
    Err(fail(400, "当前平台不支持桌面内核"))
}
fn unsupported(reason: &str) -> V {
    json!({"path":null,"canceled":false,"unsupported":true,"reason":reason})
}
async fn pick(i: &Input) -> Result {
    if !i.body.is_null() && !i.body.is_object() {
        return Err(fail(422, "请选择目录参数对象"));
    }
    let title = i
        .text("title")?
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("选择文件夹");
    let initial = i.text("initial")?;
    if title.contains('\0')
        || title.chars().count() > 200
        || initial.is_some_and(|t| t.contains('\0') || t.len() > 32767)
    {
        return Err(fail(422, "选择窗口标题或初始目录无效"));
    }
    if enabled() {
        #[cfg(windows)]
        return picker::pick(title.to_owned(), initial.map(PathBuf::from)).await;
    }
    Ok(unsupported("本机未启用原生选择窗口，请使用目录浏览器"))
}
pub(crate) async fn handle(i: &Input, _db: &Db) -> Result {
    match i.route {
        "/api/update-check" => {
            Ok(json!({"ok":true,"current":version(),"latest":null,"has_update":false}))
        }
        "/api/desktop/status" => status().await,
        "/api/desktop/probe" => detect().await,
        "/api/utils/pick-directory" => pick(i).await,
        #[cfg(windows)]
        "/api/utils/open-path" => reveal::handle(i, _db).await,
        #[cfg(not(windows))]
        "/api/utils/open-path" => Err(fail(403, "本机目录定位仅支持已启用的 Windows 桌面")),
        _ => Err(fail(404, "接口不存在")),
    }
}
pub(crate) async fn shutdown() {
    #[cfg(windows)]
    probe::shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn origin_requires_exactly_one_desktop_origin() {
        let mut h = HeaderMap::new();
        assert!(!allowed_origin(&h, true));
        h.insert(ORIGIN, "http://127.0.0.1:5173".parse().unwrap());
        assert!(!allowed_origin(&h, true));
        h.insert(ORIGIN, "chatcoder-ui://workspace".parse().unwrap());
        assert!(!allowed_origin(&h, false));
        assert!(allowed_origin(&h, true));
        h.append(ORIGIN, "chatcoder-ui://workspace".parse().unwrap());
        assert!(!allowed_origin(&h, true));
        assert!(!needs_host("/api/desktop/status"));
        assert!(needs_host("/api/utils/pick-directory"));
        assert!(needs_host("/api/utils/open-path"));
    }
    #[cfg(windows)]
    #[test]
    fn initial_dirs_are_local() {
        for p in [
            r"..\temp",
            r"C:foo",
            r"C:\work\..\temp",
            r"\\host\share\file",
            r"C:\abc:stream",
        ] {
            assert!(!local(std::path::Path::new(p)));
        }
        assert!(local(std::path::Path::new(r"C:\新目录")));
    }
    #[tokio::test]
    async fn picker_invalid_body_never_opens_a_window() {
        for body in [
            json!([]),
            json!({"title":1}),
            json!({"initial":false}),
            json!({"title":"a\0"}),
        ] {
            let i = Input {
                route: "/api/utils/pick-directory",
                method: "POST".into(),
                ids: Default::default(),
                query: Default::default(),
                body,
            };
            assert_eq!(pick(&i).await.unwrap_err().0, 422);
        }
    }
}
