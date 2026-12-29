//! plan-20261217-kernel：仅使用自建受控站点，错误状态、重复写入与撤销失败分别校验。
use super::*;
use std::{env, fs};

fn input(idx: usize, query: &[(&str, &str)], body: V) -> Input {
    let (method, route) = ROUTES[idx];
    Input {
        method: method.into(),
        route,
        ids: HashMap::from([("provider_id".into(), "1".into())]),
        query: query
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        body,
    }
}
fn op(idx: usize) -> Input {
    input(idx, &[], json!({}))
}

#[test]
fn empty_or_custom_not_synced() {
    for v in [
        json!({}),
        json!({"function_configs":[]}),
        json!({"function_configs":[{"function":"assistant","config_info_list":[{"config_name":"a","display_config":{"is_custom_model":true}}]}]}),
    ] {
        assert!(wire::catalog(&v).is_err())
    }
}
#[tokio::test]
#[ignore = "使用 tools/bench-trae-tls.py 的一次性根证书和本机服务器"]
async fn desktop_over_tls() {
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
    let path = dir.join("trae.db");
    let db = Db::start(path.clone(), true, true, false).unwrap();
    db.run(true,|c|{
        c.execute("INSERT INTO providers(id,name,api_format,base_url,is_active,proxy_mode,credential_strategy) VALUES(1,'测试','trae',?,1,'direct','sticky')",[storage::BASE])?;
        create(c,1)
    }).await.unwrap();
    let run = |idx| app.execute(&db, op(idx));
    assert_eq!(run(2).await.unwrap()["status"], "idle");
    for i in [1, 3, 4] {
        assert!(run(i).await.is_err())
    }
    let cancelled = run(0).await.unwrap();
    assert!(run(0).await.is_err());
    assert_eq!(run(1).await.unwrap()["ok"], true);
    let grant = run(0).await.unwrap();
    assert_ne!(cancelled["login_id"], grant["login_id"]);
    assert!(
        app.execute(
            &db,
            input(
                1,
                &[("login_id", cancelled["login_id"].as_str().unwrap())],
                json!({})
            )
        )
        .await
        .is_err()
    );

    let url = reqwest::Url::parse(grant["authorize_url"].as_str().unwrap()).unwrap();
    let q = url.query_pairs().into_owned().collect::<HashMap<_, _>>();
    assert_eq!(q["client_id"], "test-client");
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let raw = json!({"AuthCode":q["code_challenge"]}).to_string();
    let send = |s: &str| {
        http.get(&q["auth_callback_url"])
            .query(&[("state", s), ("authCodeInfo", raw.as_str())])
            .send()
    };
    assert_eq!(send("wrong").await.unwrap().status(), 400);
    assert_eq!(run(2).await.unwrap()["status"], "pending");
    assert_eq!(send(&q["state"]).await.unwrap().status(), 200);
    tokio::time::sleep(Duration::from_millis(40)).await;
    let done = run(2).await.unwrap();
    assert_eq!(done["status"], "logged_in");
    assert_eq!(done["account"]["label"], "测试账号");
    let token = env::var("CC_TEST_KEY").unwrap();
    assert!(!done.to_string().contains(&token));
    let a = run(4).await.unwrap();
    assert_eq!(a["synced"], 1);
    assert_eq!(a["models"][0]["name"], "DeepSeek-V4-Flash");
    assert!(!a.to_string().contains(&token));
    db.run(true, |c| {
        c.execute(
            "UPDATE models SET context_window=123456 WHERE provider_id=1",
            [],
        )?;
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(run(4).await.unwrap()["synced"], 1);
    drop(db);
    let db = Db::start(path, false, true, false).unwrap();
    assert_eq!(
        app.execute(&db, op(2)).await.unwrap()["status"],
        "logged_in"
    );
    db.run(false,|c|{
 assert_eq!(c.query_row("SELECT count(*) FROM models WHERE provider_id=1 AND context_window=123456 AND is_multimodal AND json_extract(trae_meta,'$.is_available') AND json_extract(trae_meta,'$.thinking')",[],|r|r.get::<_,i64>(0))?,1);
 // 回归断言：models.name 必须以无引号纯文本落库。
 assert_eq!(c.query_row("SELECT count(*) FROM models WHERE name LIKE '\"%' OR name LIKE '%\"'",[],|r|r.get::<_,i64>(0))?,0);
 Ok(())
 }).await.unwrap();
    let result = app.execute(&db, op(3)).await.unwrap();
    assert_eq!(result["local_cleared"], true);
    assert_eq!(result["remote_revoked"], false);
    assert_eq!(app.execute(&db, op(2)).await.unwrap()["status"], "idle");
    assert!(app.execute(&db, op(4)).await.is_err());
}
