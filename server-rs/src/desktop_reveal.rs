//! plan-20261216-native-qa：仅定位宿主明确允许的本机路径；文件只选中，不交给默认程序。
use super::{enabled, local};
use crate::{input::Input, store::*};
use std::{
    env, fs,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::{Semaphore, oneshot};
use windows::{
    Win32::{
        System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize},
        UI::{
            Shell::{SHOpenFolderAndSelectItems, SHParseDisplayName, ShellExecuteW},
            WindowsAndMessaging::SW_SHOWNORMAL,
        },
    },
    core::{HSTRING, PCWSTR, w},
};
use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;

static SLOTS: Semaphore = Semaphore::const_new(1);
struct Location {
    path: PathBuf,
    folder: bool,
}

fn denied() -> Fault {
    fail(403, "只能在宿主指定的本机工作区内定位文件或目录")
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum Target {
    Explorer,
    VsCode,
    Terminal,
    Idea,
}

fn request(i: &Input) -> Result<(String, Target)> {
    let path = i.required("path")?.trim();
    let raw = if i.body.get("target").is_some() {
        i.required("target")?
    } else {
        "explorer"
    };
    let target = if raw.is_empty() {
        "explorer".to_owned()
    } else {
        raw.trim().to_lowercase()
    };
    let kind = match target.as_str() {
        "explorer" => Target::Explorer,
        "vscode" => Target::VsCode,
        "terminal" => Target::Terminal,
        "idea" => Target::Idea,
        _ => return Err(fail(400, format!("不支持的打开方式：{target}"))),
    };
    if path.is_empty() {
        return Err(fail(400, "路径为空"));
    }
    if path.encode_utf16().count() > 32766 || path.contains('\0') {
        return Err(fail(400, "路径无效"));
    }
    Ok((path.into(), kind))
}

fn validate(root: &Path, target: &Path) -> Result<Location> {
    if !local(root) || !local(target) || root.parent().is_none() || !target.starts_with(root) {
        return Err(denied());
    }
    let drive = root.ancestors().last().ok_or_else(denied)?;
    let name = HSTRING::from(drive.as_os_str());
    // DRIVE_FIXED = 3；不允许 UNC、网络映射盘或可移动设备。
    if unsafe { GetDriveTypeW(name.as_ptr()) } != 3 {
        return Err(denied());
    }
    for part in target.components().skip(2) {
        let Some(word) = part.as_os_str().to_str() else {
            return Err(denied());
        };
        if word.ends_with([' ', '.'])
            || word.chars().any(|c| c.is_control())
            || word.contains([':', '*', '?', '<', '>', '"', '|'])
        {
            return Err(denied());
        }
    }
    // 从盘符开始逐段检查，遇到重解析点立即停止，不先访问其后的目标。
    let mut current = PathBuf::new();
    let mut folder = false;
    for component in target.components() {
        current.push(component);
        if !current.is_absolute() {
            continue;
        }
        let meta = fs::symlink_metadata(&current).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound && current.starts_with(root) {
                fail(404, "文件或目录不存在")
            } else {
                denied()
            }
        })?;
        folder = meta.is_dir();
        if meta.file_attributes() & 0x400 != 0
            || (!folder && (current != target || !meta.is_file()))
            || (current == root && !folder)
        {
            return Err(denied());
        }
    }
    if !folder
        && target.extension().is_some_and(|ext| {
            ["lnk", "url", "website", "search-ms", "library-ms"]
                .iter()
                .any(|e| ext.eq_ignore_ascii_case(e))
        })
    {
        return Err(denied());
    }
    let anchor = root.canonicalize().map_err(|_| denied())?;
    let full = target.canonicalize().map_err(|_| denied())?;
    if !full.starts_with(anchor) {
        return Err(denied());
    }
    Ok(Location {
        path: target.to_owned(),
        folder,
    })
}

fn show(loc: &Location) -> bool {
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }
    let name = HSTRING::from(loc.path.as_os_str());
    // 专用 STA 持有 Shell 对象；仅文件夹使用固定 explore 动作，不接收命令或可执行文件。
    unsafe {
        if CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_err() {
            return false;
        }
        let _apartment = Apartment;
        if loc.folder {
            return ShellExecuteW(
                None,
                w!("explore"),
                &name,
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
            .0 as isize
                > 32;
        }
        let mut pidl = std::ptr::null_mut();
        let parsed = SHParseDisplayName(&name, None, &mut pidl, 0, None);
        if pidl.is_null() {
            return false;
        }
        let ok = parsed.is_ok() && SHOpenFolderAndSelectItems(pidl, None, 0).is_ok();
        CoTaskMemFree(Some(pidl.cast()));
        ok
    }
}

fn find_in_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn resolve_vscode() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(code) = env::var_os("CHATCODER_DESKTOP_CODE_EXE").map(PathBuf::from)
        && local(&code)
        && code.file_name().is_some_and(|n| n.eq_ignore_ascii_case("Code.exe"))
    {
        candidates.push(code);
    }
    if let Some(local_app) = env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local_app).join("Programs\\Microsoft VS Code\\Code.exe"));
    }
    for key in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(pf) = env::var_os(key) {
            candidates.push(PathBuf::from(pf).join("Microsoft VS Code\\Code.exe"));
        }
    }
    for extra in [
        "D:\\environment\\Microsoft VS Code\\Code.exe",
        "D:\\aiTools\\Microsoft VS Code\\Code.exe",
        "D:\\Microsoft VS Code\\Code.exe",
        "C:\\Microsoft VS Code\\Code.exe",
    ] {
        candidates.push(PathBuf::from(extra));
    }
    if let Some(p) = find_in_path(&["Code.exe", "code.cmd"]) {
        if p.file_name().is_some_and(|n| n.eq_ignore_ascii_case("code.cmd"))
            && let Some(exe) = p.parent().and_then(|d| d.parent()).map(|r| r.join("Code.exe"))
            && exe.is_file()
        {
            candidates.push(exe);
        } else {
            candidates.push(p);
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn launch_target(loc: &Location, target: Target) -> bool {
    match target {
        Target::Explorer => show(loc),
        Target::VsCode => {
            let Some(bin) = resolve_vscode() else {
                return false;
            };
            std::process::Command::new(bin)
                .arg("-r")
                .arg(&loc.path)
                .spawn()
                .is_ok()
        }
        Target::Terminal => {
            let dir = if loc.folder {
                loc.path.as_path()
            } else {
                loc.path.parent().unwrap_or(loc.path.as_path())
            };
            // plan-fix24-9：WindowsApps\wt.exe 为执行别名，不做 is_file()/stat 探测，直接尝试启动；失败再用 Start-Process 拉起可见 PowerShell。
            if let Some(local_app) = env::var_os("LOCALAPPDATA") {
                let wt = PathBuf::from(local_app).join("Microsoft\\WindowsApps\\wt.exe");
                if std::process::Command::new(wt).arg("-d").arg(dir).spawn().is_ok() {
                    return true;
                }
            }
            if let Some(wt) = find_in_path(&["wt.exe"])
                && std::process::Command::new(wt).arg("-d").arg(dir).spawn().is_ok()
            {
                return true;
            }
            std::process::Command::new("powershell.exe")
                .env("CHATCODER_TERM_DIR", dir)
                .args([
                    "-NoLogo",
                    "-NoProfile",
                    "-WindowStyle",
                    "Hidden",
                    "-Command",
                    "Start-Process -FilePath 'powershell.exe' -WorkingDirectory $env:CHATCODER_TERM_DIR -ArgumentList '-NoLogo','-NoProfile','-NoExit'",
                ])
                .spawn()
                .is_ok()
        }
        Target::Idea => false,
    }
}

async fn dispatch(
    i: &Input,
    active: bool,
    base: Option<PathBuf>,
    action: impl FnOnce(&Location, Target) -> bool + Send + 'static,
) -> Result {
    let root = base.filter(|_| active).ok_or_else(denied)?;
    let (target, kind) = request(i)?;
    if kind == Target::Idea {
        return Ok(json!({"ok":false,"error":"IDEA 集成已退役"}));
    }
    let ticket = SLOTS
        .try_acquire()
        .map_err(|_| fail(409, "已有目录定位请求进行中"))?;
    let (tx, rx) = oneshot::channel();
    std::thread::Builder::new()
        .name("cc-local-reveal".into())
        .spawn(move || {
            let _held = ticket;
            let result = validate(&root, Path::new(&target)).map(|loc| {
                if tx.is_closed() {
                    return V::Null;
                }
                if action(&loc, kind) {
                    json!({"ok":true})
                } else {
                    json!({"ok":false,"error":match kind {
                        Target::VsCode => "未找到 VS Code 或启动失败",
                        Target::Terminal => "未能打开系统终端",
                        _ => "未能在资源管理器中定位，请改用原桌面服务",
                    }})
                }
            });
            drop(_held);
            let _ = tx.send(result);
        })
        .map_err(|_| fail(503, "本机目录请求不可用"))?;
    tokio::time::timeout(Duration::from_secs(10), rx)
        .await
        .map_err(|_| fail(504, "本机目录请求超时"))?
        .map_err(|_| fail(503, "本机目录请求已中断"))?
}

// plan-flow22-1 仅核对登记项目的根目录，渲染端不能指定新的授权根。
fn norm_win_key(raw: &str) -> String {
    let unified = raw.trim().replace('/', "\\");
    let stripped = unified.trim_end_matches('\\');
    if stripped.len() == 2 && stripped.ends_with(':') {
        format!("{stripped}\\").to_ascii_lowercase()
    } else {
        stripped.to_ascii_lowercase()
    }
}

fn registered_root(c: &Connection, project: i64, session: Option<i64>, expected: &str) -> Result<PathBuf> {
    let path: String = c.query_row(
        "SELECT p.path FROM projects p WHERE p.id=?1 AND p.archived=0
         AND (?2 IS NULL OR EXISTS(SELECT 1 FROM sessions s WHERE s.id=?2
         AND s.project_id=p.id AND s.status!='archived'))",
        params![project, session], |row| row.get(0)
    ).optional()?.ok_or_else(denied)?;
    if norm_win_key(&path) != norm_win_key(expected) {
        return Err(denied());
    }
    Ok(PathBuf::from(path))
}

pub(super) async fn handle(i: &Input, db: &Db) -> Result {
    if !enabled() { return Err(denied()); }
    let mut base = env::var_os("CHATCODER_DESKTOP_OPEN_ROOT").map(PathBuf::from);
    if base.is_none() && env::var_os("CHATCODER_DESKTOP_OPEN_PROJECT").is_some_and(|v| v == "1") {
        let project = i.number("project_id")?.filter(|id| *id > 0).ok_or_else(denied)?;
        let session = i.number("session_id")?;
        let (path, _) = request(i)?;
        base = Some(db.run(false, move |c| registered_root(c, project, session, &path)).await?);
    }
    dispatch(i, true, base, launch_target).await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn input(path: &Path) -> Input {
        Input {
            route: "/api/utils/open-path",
            method: "POST".into(),
            ids: Default::default(),
            query: Default::default(),
            body: json!({"path":path}),
        }
    }
    #[test]
    fn registered_folder_requires_exact_live_owner() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE projects(id INTEGER,path TEXT,archived INTEGER);
            CREATE TABLE sessions(id INTEGER,project_id INTEGER,status TEXT);
            INSERT INTO projects VALUES(1,'D:/demo',0),(2,'D:/old',1);
            INSERT INTO sessions VALUES(2,1,'active'),(3,9,'active'),(4,1,'archived');").unwrap();
        assert!(registered_root(&db, 1, None, "D:/demo").is_ok());
        assert!(registered_root(&db, 1, None, "d:\\demo\\").is_ok());
        assert!(registered_root(&db, 1, Some(2), "D:/demo").is_ok());
        assert!(registered_root(&db, 1, Some(2), "D:\\demo").is_ok());
        for sid in [3, 4, 5] { assert!(registered_root(&db, 1, Some(sid), "D:/demo").is_err()); }
        assert!(registered_root(&db, 1, None, "D:/demo/file").is_err());
        assert!(registered_root(&db, 2, None, "D:/old").is_err());
    }
    fn never(_: &Location, _: Target) -> bool {
        panic!("不应执行交互")
    }
    #[tokio::test]
    async fn mock_local_selection_and_folder_only() {
        let base =
            env::temp_dir().join(format!("chatcoder-synthetic-reveal-{}", std::process::id()));
        fs::create_dir(&base).unwrap();
        let file = base.join("示例 文本.txt");
        fs::write(&file, b"sample").unwrap();
        let root = Some(base.clone());
        let mut req = input(&file);
        assert_eq!(
            dispatch(&req, false, root.clone(), never)
                .await
                .unwrap_err()
                .0,
            403
        );
        assert_eq!(dispatch(&req, true, None, never).await.unwrap_err().0, 403);
        assert_eq!(
            dispatch(&req, true, root.clone(), |p, k| !p.folder && k == Target::Explorer)
                .await
                .unwrap(),
            json!({"ok":true})
        );
        assert_eq!(
            dispatch(&input(&base), true, root.clone(), |p, k| p.folder && k == Target::Explorer)
                .await
                .unwrap()["ok"],
            true
        );
        assert_eq!(
            dispatch(&input(&base.join("missing")), true, root.clone(), never)
                .await
                .unwrap_err()
                .0,
            404
        );
        assert_eq!(
            dispatch(&input(base.parent().unwrap()), true, root.clone(), never)
                .await
                .unwrap_err()
                .0,
            403
        );
        for (label, expected) in [("vscode", Target::VsCode), ("terminal", Target::Terminal)] {
            req.body["target"] = json!(label);
            assert_eq!(
                dispatch(&req, true, root.clone(), move |_, k| k == expected).await.unwrap()["ok"],
                true
            );
        }
        req.body["target"] = json!("idea");
        assert_eq!(
            dispatch(&req, true, root.clone(), never).await.unwrap()["ok"],
            false
        );
        req.body["target"] = json!("unsupported");
        assert_eq!(
            dispatch(&req, true, root.clone(), never)
                .await
                .unwrap_err()
                .0,
            400
        );
        req.body["target"] = V::Null;
        assert_eq!(
            dispatch(&req, true, root.clone(), never)
                .await
                .unwrap_err()
                .0,
            422
        );
        fs::remove_file(file).unwrap();
        fs::remove_dir(base).unwrap();
    }
}
