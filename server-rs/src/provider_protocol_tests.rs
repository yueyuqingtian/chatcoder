//! plan-20261217-kernel：仅测试二进制可注入一次性证书；不改系统根证书和正式出站规则。
use super::*;

#[tokio::test]
#[ignore = "由 tools/bench-byok-protocols.py 启动本机服务和独立目录"]
async fn desktop() {
    let dir = env::current_dir().unwrap();
    assert_eq!(PathBuf::from(env::var_os("CC_TEST_TLS_DIR").unwrap()), dir);
    let path = dir.join("profile/chatcoder.sqlite3");
    let create = !path.exists();
    let profile = desktop_profile::Profile::open(&path, create, true, false).unwrap();
    let settings = config::Config::new(&path, true);
    let db = Db::start(path, create, true, false).unwrap();
    profile.seal(&db.path, create).unwrap();
    let bind = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let port = bind.local_addr().unwrap().port();
    let guard = profile.guard(port).unwrap();
    let root =
        reqwest::Certificate::from_der(&std::fs::read(dir.join("root.der")).unwrap()).unwrap();
    let tls = env::var("CC_TEST_TLS_PORT").unwrap().parse().unwrap();
    let mut engine = generation::Engine::init().unwrap();
    engine.wire = wire::Transport::fixture(tls, root);
    let state = assemble(db, settings, engine, true).unwrap();
    generation::recover(&state).await.unwrap();
    let registry = kernel::Registry::builtin().unwrap();
    let app = app_router(state, true, Some(guard), &registry);
    let ready = dir.join("port");
    let mut file = std::fs::File::create_new(ready).unwrap();
    std::io::Write::write_all(&mut file, port.to_string().as_bytes()).unwrap();
    drop(file);
    axum::serve(bind, app)
        .with_graceful_shutdown(async {
            // 驱动正常结束或意外退出后由管道 EOF 统一关停，避免遗留服务。
            tokio::task::spawn_blocking(|| {
                let _ = std::io::stdin().read_line(&mut String::new());
            })
            .await
            .unwrap();
        })
        .await
        .unwrap();
}
