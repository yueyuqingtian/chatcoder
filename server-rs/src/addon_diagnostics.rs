//! Diagnostics report actual runtime state. Disk probes read metadata only.
use super::{checkpoints, disk};
use crate::{git, input::Input, store::*};
use std::{
    env,
    net::Ipv4Addr,
    sync::atomic::{AtomicU16, Ordering},
    time::Duration,
};
static PORT: AtomicU16 = AtomicU16::new(0);
pub fn set_port(port: u16) {
    PORT.store(port, Ordering::Release)
}

async fn port_status() -> V {
    let port = PORT.load(Ordering::Acquire);
    if port == 0 {
        return json!({"ok":false,"detail":"未取得当前监听端口"});
    }
    let addr = (Ipv4Addr::LOCALHOST, port);
    let status =
        tokio::time::timeout(Duration::from_secs(2), tokio::net::TcpStream::connect(addr)).await;
    let ok = matches!(status, Ok(Ok(_)));
    let detail = if ok {
        format!("127.0.0.1:{port} 端口可连接")
    } else {
        format!("127.0.0.1:{port} 连接失败")
    };
    json!({"ok":ok,"detail":detail})
}
// plan-align23-1 / plan-fix19-24 不启动发行版，只通过系统自带的状态命令核对可用性。
// Windows 上 wsl.exe --status 在未安装时返回退出码 50，属于可选组件未安装，不应计入故障项。
fn decode_wsl_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if bytes.len() >= 2 && bytes.len() % 2 == 0 && bytes.iter().skip(1).step_by(2).any(|&b| b == 0) {
        let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        return String::from_utf16_lossy(&units).replace('\0', "");
    }
    String::from_utf8_lossy(bytes).replace('\0', "")
}
async fn wsl_status() -> V {
    if !cfg!(windows){return json!({"ok":false,"status":"not_applicable","detail":"当前系统不适用 WSL"});}
    let Some(root)=env::var_os("SystemRoot").map(std::path::PathBuf::from).filter(|p|p.is_absolute()) else {
        return json!({"ok":false,"status":"unknown","detail":"无法定位系统目录，未检测 WSL"});
    };
    let bin=root.join("System32").join("wsl.exe");
    if !bin.is_file(){return json!({"ok":false,"status":"not_installed","detail":"WSL 未安装（可选组件；如需 Linux 环境可运行 wsl --install）"});}
    let mut cmd=tokio::process::Command::new(bin);
    cmd.arg("--status").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    match tokio::time::timeout(Duration::from_secs(3),cmd.output()).await{
        Ok(Ok(out)) if out.status.success()=>json!({"ok":true,"status":"available","detail":"WSL 状态检查通过"}),
        Ok(Ok(out))=>{
            let text=format!("{} {}",decode_wsl_output(&out.stdout),decode_wsl_output(&out.stderr));
            let lower=text.to_ascii_lowercase();
            let not_installed=out.status.code()==Some(50)
                || text.contains("未安装适用于 Linux 的 Windows 子系统")
                || lower.contains("not installed")
                || lower.contains("no installed distributions");
            if not_installed{
                json!({"ok":false,"status":"not_installed","detail":"WSL 未安装（可选组件；如需 Linux 环境可运行 wsl --install）"})
            }else{
                let snippet=text.lines().map(str::trim).find(|l|!l.is_empty()).unwrap_or("状态查询失败");
                json!({"ok":false,"status":"unavailable","detail":format!("WSL 状态查询失败：{}",snippet.chars().take(120).collect::<String>())})
            }
        }
        Err(_)=>json!({"ok":false,"status":"timeout","detail":"WSL 状态检查超时"}),
        _=>json!({"ok":false,"status":"unavailable","detail":"WSL 状态查询失败"}),
    }
}
async fn git_status() -> V {
    let Ok(cwd) = env::current_dir() else {
        return json!({"ok":false,"detail":"当前目录不可用"});
    };
    match tokio::time::timeout(Duration::from_secs(10), git::run(&cwd, &["--version"])).await {
        Ok(Ok(version)) => json!({"ok":true,"detail":version.trim()}),
        _ => json!({"ok":false,"detail":"无法获取 Git 版本"}),
    }
}
fn permissions() -> Result {
    // The diagnostics endpoint must not create a file just to probe access.
    let writable = env::current_dir()
        .and_then(|p| p.metadata())
        .is_ok_and(|m| m.is_dir() && !m.permissions().readonly());
    Ok(
        json!({"ok":writable,"detail":if writable{"当前目录无只读标记（未试写）"}else{"当前目录只读或不可访问"}}),
    )
}

fn wants_inventory(i: &Input) -> bool {
    // The dispatcher normalizes HEAD to the same GET semantics, before stripping its body.
    i.method == "GET"
        && i.route == "/api/diagnostics"
        && i.query.get("include_checkpoint_inventory").map(String::as_str) == Some("1")
}

fn unavailable_inventory(error: &Fault) -> bool {
    // Invalid setup, owner denial and the request deadline are not optional component failures.
    matches!(error.0.as_u16(), 413 | 500 | 503)
}

fn report(checks: V, database: V, inventory: Result, opted: bool) -> Result {
    let ok = checks
        .as_object()
        .unwrap()
        .values()
        .all(|v| v["ok"] == true || matches!(v["status"].as_str(), Some("not_applicable" | "not_installed")));
    let (checkpoints, incomplete) = match inventory {
        Ok(stats) => (stats, false),
        Err(e) if opted && unavailable_inventory(&e) => (json!([]), true),
        Err(e) => return Err(e),
    };
    let mut response = json!({"ok":ok,"checks":checks,"database":database,"checkpoints":checkpoints});
    if incomplete {
        response["checkpoint_inventory"] = json!("unavailable");
    }
    Ok(response)
}

pub(super) async fn status(db: &Db, i: &Input) -> Result {
    let (git, port, workspace, stats,wsl) = tokio::join!(
        git_status(),
        port_status(),
        disk(permissions),
        checkpoints::stats(db),wsl_status()
    );
    let platform = match env::consts::OS {
        "windows" => "Windows",
        "macos" => "Darwin",
        "linux" => "Linux",
        value => value,
    };
    let checks = json!({
        "git":git,"backend_port":port,
        "platform":{"ok":true,"detail":format!("{} {}",platform,env::consts::ARCH)},
        "wsl":wsl,
        "workspace_writable":workspace?
    });
    let opted = wants_inventory(i);
    if opted && stats.as_ref().is_err_and(unavailable_inventory)
        && let Some(ctx) = crate::supervisor::active()
    {
        // Do not transform a canceled/shutdown request into an apparently successful read.
        ctx.check()?;
    }
    let mut result=report(
        checks,
        json!({"kind":"sqlite","path":db.path,"wal":db.wal,"busy_timeout_ms":1200,"autoflush":false}),
        stats,
        opted,
    )?;
    if opted{
        let items=db.run(false,crate::schema_copy::migration_intent::list).await?;
        result["pending_migration"]=V::Array(items);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(method: &str, flag: Option<&str>) -> Input {
        Input {
            route: "/api/diagnostics",
            method: method.into(),
            ids: Default::default(),
            query: flag.map(|value| [("include_checkpoint_inventory".to_owned(), value.to_owned())].into())
                .unwrap_or_default(),
            body: V::Null,
        }
    }

    #[test]
    fn checkpoint_failure_is_partial_only_for_an_exact_opt_in() {
        let checks = json!({"git":{"ok":true,"detail":"fixture"},"backend_port":{"ok":false}});
        let db = json!({"kind":"sqlite"});
        let old = json!({"ok":false,"checks":checks,"database":db,"checkpoints":[]});
        assert!(wants_inventory(&read("GET", Some("1"))));
        for (method, flag) in [("GET", None), ("GET", Some("true")), ("GET", Some(" 1")), ("POST", Some("1"))] {
            assert!(!wants_inventory(&read(method, flag)));
        }
        for opted in [false, true] {
            assert_eq!(report(checks.clone(), db.clone(), Ok(json!([])), opted).unwrap(), old);
            let rows = json!([{"workspace":"fixture", "file_count":2}]);
            let normal = report(checks.clone(), db.clone(), Ok(rows.clone()), opted).unwrap();
            assert_eq!(normal["checkpoints"], rows);
            assert!(normal.get("checkpoint_inventory").is_none());
        }
        for status in [413, 500, 503] {
            let legacy = report(checks.clone(), db.clone(), Err(fail(status, "private fixture")), false)
                .unwrap_err();
            assert_eq!(legacy.0.as_u16(), status);
            assert_eq!(legacy.1["message"], "private fixture");

            let partial = report(checks.clone(), db.clone(), Err(fail(status, "private fixture")), true)
                .unwrap();
            let mut expected = old.clone();
            expected["checkpoint_inventory"] = json!("unavailable");
            assert_eq!(partial, expected);
            assert!(!partial.to_string().contains("private fixture"));
        }
        let healthy_checks = report(json!({"git":{"ok":true}}), db.clone(),
            Err(fail(503, "private fixture")), true).unwrap();
        assert_eq!(healthy_checks["ok"], true);
        assert_eq!(healthy_checks["checkpoint_inventory"], "unavailable");

        for terminal in [400, 403, 504] {
            assert_eq!(report(checks.clone(), db.clone(), Err(fail(terminal, "original failure")), true)
                .unwrap_err().0.as_u16(), terminal);
        }
    }
}
