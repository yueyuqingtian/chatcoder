//! plan-20261217-kernel：只通过一次性回环 TLS 验证完整登录链路，外部服务不参与自动化。
use super::*;
use std::{env, fs};
fn input(index: usize, id: i64, body: V) -> Input {
    let (method, route) = ROUTES[index];
    Input {
        route,
        method: method.into(),
        ids: HashMap::from([("provider_id".into(), id.to_string())]),
        body,
        query: Default::default(),
    }
}
fn setup(c: &Connection) -> Result<()> {
    for (id, kind) in [(1, "kiro"), (2, "kiro"), (3, "openai")] {
        c.execute("INSERT INTO providers(id,name,api_format,base_url,is_active,proxy_mode,credential_strategy)
            VALUES(?,'测试',?,'https://q.us-east-1.amazonaws.com',1,'direct','sticky')",params![id,kind])?;
        if id != 3 {
            create(c, id, "https://q.us-east-1.amazonaws.com")?;
        }
    }
    Ok(())
}
fn body(value: &str) -> V {
    json!({"access_token":value,"region":"us-east-1","expires_at":(chrono::Utc::now()+chrono::Duration::hours(1)).to_rfc3339(),
       "profile_arn":"arn:aws:codewhisperer:us-east-1:123456789012:profile/test"})
}
#[test]
fn reject_old_or_wrong_import() {
    for (field, value) in [
        ("region", "us-east-1.invalid"),
        ("profile_arn", "https://test.invalid"),
        ("access_token", "secret in header"),
        ("base_url", "https://test.invalid"),
    ] {
        let mut item = body("private-synthetic-kiro");
        item[field] = json!(value);
        let Err(err) = Login::parse(item) else {
            panic!("未拒绝错误的导入参数")
        };
        assert!(!err.1.to_string().contains("private-synthetic-kiro"));
    }
    // 凭证永久有效：已过期的登录资料也允许导入并保存。
    let mut expired = body("private-synthetic-kiro");
    expired["expires_at"] = json!("2000-01-01T00:00:00Z");
    assert!(Login::parse(expired).is_ok());
}
#[cfg(windows)]
#[test]
fn encrypted_session_is_bound_to_provider() {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch(include_str!("../sql/tables.sql")).unwrap();
    setup(&c).unwrap();
    let a = read(&c, 1).unwrap();
    let profile = Login::parse(body("synthetic-kiro-priv")).unwrap();
    write(&c, &a, Some(&profile)).unwrap();
    assert!(write(&c, &a, Some(&profile)).is_err());
    let active = read(&c, 1).unwrap();
    let mut wrong = active.clone();
    wrong.id = 2;
    assert!(wrong.open().is_err());
    assert!(remove(&c, 1).is_err());
    assert!(read(&c, 3).is_err());
    assert!(active.open().is_ok());
    assert!(
        !active
            .cipher
            .as_ref()
            .unwrap()
            .contains("synthetic-kiro-priv")
    );
    assert_eq!(sync(&c, 1).unwrap()["synced"], 8);
    c.execute("UPDATE models SET context_window=333,is_active=0,is_multimodal=0,reasoning_efforts='[]' WHERE provider_id=1",[]).unwrap();
    sync(&c, 1).unwrap();
    assert_eq!(c.query_row("SELECT count(*) FROM models WHERE context_window=333 AND is_active=0 AND is_multimodal=0 AND reasoning_efforts='[]' AND api_key IS NULL",[],|r|r.get::<_,i64>(0)).unwrap(),8);
    write(&c, &active, None).unwrap();
    assert!(sync(&c, 1).is_err());
    assert!(active.verify(&c).is_err());
    remove(&c, 1).unwrap();
    create(&c, 1, "https://q.us-east-1.amazonaws.com").unwrap();
    assert!(a.verify(&c).is_err());
}
#[tokio::test]
#[ignore = "需要 tools/bench-kiro-tls.py 的临时回环证书和受控应答"]
async fn import_over_tls() {
    let dir = std::path::PathBuf::from(env::var_os("CC_TEST_TLS_DIR").unwrap());
    let port = env::var("CC_TEST_TLS_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let root = reqwest::Certificate::from_der(&fs::read(dir.join("root.der")).unwrap()).unwrap();
    let remote = Remote {
        fixture: Some((port, root)),
    };
    let path = dir.join("kiro.db");
    let db = Db::start(path.clone(), true, true, false).unwrap();
    db.run(true, setup).await.unwrap();
    let token = env::var("CC_TEST_KEY").unwrap();
    let session = Accounts {
        remote: remote.clone(),
        ..Default::default()
    };
    let start = || input(0, 1, body(&token));
    let op = |i| input(i, 1, json!({}));
    let force = || {
        let mut i = op(5);
        i.query.insert("force".into(), "true".into());
        i
    };
    assert!(session.execute(&db, op(1)).await.is_err());
    assert_eq!(
        session.execute(&db, op(2)).await.unwrap()["status"],
        "pending"
    );
    for code in [401, 502, 502] {
        let err = session.execute(&db, start()).await.unwrap_err();
        assert_eq!(err.0.as_u16(), code);
        assert!(!err.1.to_string().contains(&token));
        assert!(session.execute(&db, op(4)).await.is_err());
    }
    let copy = session.clone();
    let other = db.clone();
    let req = start();
    let late = tokio::spawn(async move { copy.execute(&other, req).await });
    for _ in 0..200 {
        if dir.join("waiting").exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(dir.join("waiting").exists());
    assert!(session.execute(&db, start()).await.is_err());
    assert_eq!(session.execute(&db, op(1)).await.unwrap()["ok"], true);
    assert_eq!(late.await.unwrap().unwrap()["status"], "cancelled");
    assert_eq!(
        session.execute(&db, op(2)).await.unwrap()["status"],
        "pending"
    );
    assert_eq!(
        session.execute(&db, start()).await.unwrap()["status"],
        "logged_in"
    );
    assert_eq!(session.execute(&db, op(4)).await.unwrap()["synced"], 8);
    drop(session);
    drop(db);
    let db = Db::start(path, false, true, false).unwrap();
    let session = Accounts {
        remote,
        ..Default::default()
    };
    assert_eq!(
        session.execute(&db, op(2)).await.unwrap()["status"],
        "logged_in"
    );
    assert!(session.execute(&db, input(5, 2, json!({}))).await.is_err());
    for idx in [6, 6, 7] {
        let reply = session
            .execute(&db, if idx == 7 { force() } else { op(5) })
            .await
            .unwrap();
        assert_eq!(reply["remaining"], (100 - idx) as f64);
        assert!(!reply.to_string().contains(&token));
    }
    let copy = session.clone();
    let other = db.clone();
    let req = force();
    let stale = tokio::spawn(async move { copy.execute(&other, req).await });
    for _ in 0..200 {
        if dir.join("in-flight").exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(dir.join("in-flight").exists());
    assert_eq!(session.execute(&db, op(3)).await.unwrap()["ok"], true);
    fs::write(dir.join("released"), []).unwrap();
    assert_eq!(stale.await.unwrap().unwrap_err().0.as_u16(), 409);
    for i in [1, 3, 4, 5] {
        assert!(session.execute(&db, op(i)).await.is_err());
    }
    assert_eq!(
        session.execute(&db, op(2)).await.unwrap()["status"],
        "pending"
    );
}
