//! plan-20261217-kernel：模拟授权服务器只存在于测试二进制，正式构建的站点不可覆写。
use super::*;
use std::{env, fs};
fn op(idx: usize, id: i64, query: &[(&str, &str)]) -> Input {
    let (method, route) = ROUTES[idx];
    Input {
        method: method.into(),
        route,
        ids: HashMap::from([("provider_id".into(), id.to_string())]),
        query: query
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        body: json!({}),
    }
}
fn seed(c: &Connection) -> Result<()> {
    for id in 1..=2 {
        c.execute("INSERT INTO providers(id,name,api_format,base_url,is_active,proxy_mode,credential_strategy) VALUES(?,'测试','workbuddy',?,1,'direct','sticky')",params![id,BASE])?;
        create(c, id)?;
    }
    Ok(())
}
#[cfg(windows)]
#[test]
fn scope_and_catalog() {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch(include_str!("../sql/tables.sql")).unwrap();
    seed(&c).unwrap();
    let snapshot = vault::read(&c, 1).unwrap();
    let sample = || vault::Account {
        refresh: Default::default(),
        token: zeroize::Zeroizing::new("synthetic-secret".into()),
        uid: "uid".into(),
        enterprise: "".into(),
        label: "示例".into(),
    };
    snapshot.save(&c, sample()).unwrap();
    assert!(snapshot.save(&c, sample()).is_err());
    let next = vault::read(&c, 1).unwrap();
    assert!(next.save(&c, sample()).is_err());
    let first = &next.entries[0];
    assert_eq!(next.open(first).unwrap().uid, "uid");
    assert!(vault::read(&c, 2).unwrap().open(first).is_err());
    assert!(remove(&c, 1).is_err());
    assert!(next.logout(&c, Some(first.id + 1)).is_err());
    c.execute(
        "UPDATE providers SET base_url='https://example.invalid' WHERE id=1",
        [],
    )
    .unwrap();
    assert!(next.verify(&c).is_err());
    c.execute("UPDATE providers SET base_url=? WHERE id=1", [BASE])
        .unwrap();
    next.logout(&c, None).unwrap();
    remove(&c, 1).unwrap();
    create(&c, 1).unwrap();
    assert!(snapshot.verify(&c).is_err());
}
#[tokio::test]
#[ignore = "通过 tools/bench-workbuddy-tls.py 提供受控回环响应"]
async fn flow_over_tls() {
    let dir = std::path::PathBuf::from(env::var_os("CC_TEST_TLS_DIR").unwrap());
    let port = env::var("CC_TEST_TLS_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let cert = reqwest::Certificate::from_der(&fs::read(dir.join("root.der")).unwrap()).unwrap();
    let remote = wire::Remote {
        fixture: Some((port, cert)),
    };
    let app = Accounts {
        remote: remote.clone(),
        ..Default::default()
    };
    let path = dir.join("wb.db");
    let db = Db::start(path.clone(), true, true, false).unwrap();
    db.run(true, seed).await.unwrap();
    let req = |idx| op(idx, 1, &[]);
    let call = |idx| app.execute(&db, req(idx));
    assert_eq!(call(2).await.unwrap()["status"], "idle");
    for i in [1, 3, 4, 5, 6] {
        assert!(call(i).await.is_err())
    }
    for _ in 0..2 {
        assert!(call(0).await.is_err())
    }
    let pending = call(0).await.unwrap();
    let nonce = pending["login_id"].as_str().unwrap();
    assert!(call(0).await.is_err());
    assert!(
        app.execute(&db, op(1, 1, &[("login_id", "wrong")]))
            .await
            .is_err()
    );
    assert_eq!(
        app.execute(&db, op(2, 1, &[("login_id", nonce), ("inspect", "true")]))
            .await
            .unwrap()["auth_url"],
        pending["auth_url"]
    );
    assert_eq!(call(2).await.unwrap()["status"], "pending");
    assert_eq!(call(1).await.unwrap()["ok"], true);
    assert!(
        app.execute(&db, op(2, 1, &[("login_id", nonce)]))
            .await
            .is_err()
    );
    call(0).await.unwrap();
    let delayed = app.clone();
    let other = db.clone();
    let task = tokio::spawn(async move { delayed.execute(&other, op(2, 1, &[])).await });
    for _ in 0..300 {
        if dir.join("waiting").exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(dir.join("waiting").exists());
    call(1).await.unwrap();
    fs::write(dir.join("released"), []).unwrap();
    assert_eq!(task.await.unwrap().unwrap()["status"], "cancelled");
    assert_eq!(call(2).await.unwrap()["status"], "idle");
    let mut ids = Vec::new();
    for index in 1..=2 {
        call(0).await.unwrap();
        let result = call(2).await.unwrap();
        assert_eq!(result["accounts"].as_array().unwrap().len(), index);
        assert!(
            !result
                .to_string()
                .contains(&env::var("CC_TEST_KEY").unwrap())
        );
        ids.push(result["credential_id"].as_i64().unwrap().to_string());
    }
    assert_eq!(call(4).await.unwrap()["synced"], 2);
    // plan-auth23-2 另一个回合在轮换前发出，迟到的 401 必须复用已写入的凭据。
    let failed=format!("{}-6",env::var("CC_TEST_KEY").unwrap());
    let cid=ids[1].parse().unwrap();
    let recover=||refresh::recover(&db,&remote,1,cid,&failed,"u6","ent");
    let (a,b)=tokio::join!(recover(),recover());
    assert!(a.is_ok()&&b.is_ok());
    assert!(refresh::recover(&db,&remote,1,cid,&failed,"u5","ent").await.is_err());
    db.run(true, |c| {
        c.execute("UPDATE models SET is_active=0,context_window=35000", [])?;
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(call(4).await.unwrap()["synced"], 2);
    drop(db);
    let db = Db::start(path, false, true, false).unwrap();
    let app = Accounts {
        remote,
        ..Default::default()
    };
    db.run(false,|c|{
        let stored=vault::read(c,1)?;
        assert!(stored.open(&stored.entries[1])?.refresh.ends_with("-renewed"));
        assert!(!stored.open(&stored.entries[0])?.refresh.ends_with("-renewed"));
        assert_eq!(c.query_row("SELECT count(*) FROM models WHERE is_active=0 AND context_window=35000 AND api_key IS NULL",[],|r|r.get::<_,i64>(0))?,2);
        // 回归断言：models.name 必须以无引号纯文本落库。
        assert_eq!(c.query_row("SELECT count(*) FROM models WHERE name LIKE '\"%' OR name LIKE '%\"'",[],|r|r.get::<_,i64>(0))?,0);
        Ok(())
    }).await.unwrap();
    assert_eq!(
        app.execute(&db, req(5)).await.unwrap()["credentials"][0]["credits"],
        V::Null
    );
    let data = app
        .execute(&db, op(5, 1, &[("refresh", "true")]))
        .await
        .unwrap();
    assert_eq!(data["credentials"][0]["credits"], 12.25);
    assert_eq!(data["credentials"][1]["credits"], 42.);
    assert_eq!(app.execute(&db, req(5)).await.unwrap(), data);
    let arg = [("credential_id", ids[1].as_str())];
    assert!(app.execute(&db, op(6, 2, &arg)).await.is_err());
    let claim = || app.execute(&db, op(6, 1, &arg));
    for expected in ["claimed", "already_claimed", "failed"] {
        let result = claim().await.unwrap();
        assert_eq!(result["results"][0]["status"], expected);
        assert_eq!(result["results"].as_array().unwrap().len(), 1);
    }
    app.execute(&db, op(3, 1, &arg)).await.unwrap();
    assert!(app.execute(&db, op(4, 1, &arg)).await.is_err());
    assert_eq!(
        app.execute(&db, req(2)).await.unwrap()["accounts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    app.execute(&db, req(3)).await.unwrap();
    assert_eq!(app.execute(&db, req(2)).await.unwrap()["status"], "idle");
}
