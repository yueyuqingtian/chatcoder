//! plan-20261217-kernel：登录用途与回调身份绑定，不能凭其他登录的标识换取账号。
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

fn finish(id: &str, code: &str) -> Input {
    let mut i = input(7, &[], json!({"code":code}));
    i.ids = HashMap::from([("login_id".into(), id.into())]);
    i
}
fn collab(idx: usize, body: V) -> Input {
    let (method, route) = crate::desktop_accounts::ROUTES[idx];
    Input {
        method: method.into(),
        route,
        ids: HashMap::from([("account_id".into(), "1".into())]),
        body,
        query: Default::default(),
    }
}
#[tokio::test]
async fn reject_invalid_import() {
    let r = wire::Remote::default();
    for v in [
        json!({}),
        json!({"access_token":"invalid","expires_at":"2020-01-01T00:00:00Z"}),
        json!({"access_token":"synthetic-credential"}),
    ] {
        assert!(r.import(v).await.is_err());
    }
}
#[tokio::test]
#[ignore = "使用 tools/bench-antigravity-tls.py 的一次性根证书和本机服务器"]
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
    let path = dir.join("antigravity.db");
    let db = Db::start(path.clone(), true, true, false).unwrap();
    db.run(true,|c|{
        c.execute("INSERT INTO providers(id,name,api_format,base_url,is_active,proxy_mode,credential_strategy) VALUES(1,'测试','antigravity',?,1,'direct','sticky')",[wire::GATEWAY])?;
        create(c,1)
    }).await.unwrap();
    let run = |idx| app.execute(&db, op(idx));
    assert_eq!(run(2).await.unwrap()["status"], "idle");

    for i in [1, 3, 4, 5, 6] {
        assert!(run(i).await.is_err())
    }
    let grant = run(0).await.unwrap();
    let id = grant["login_id"].as_str().unwrap();
    assert!(app.execute(&db, finish(id, "other")).await.is_err());
    assert!(app.cancel(id, None).is_err());
    assert!(run(0).await.is_err());
    assert_eq!(run(1).await.unwrap()["status"], "cancelled");
    assert!(
        app.execute(&db, input(2, &[("login_id", id)], json!({})))
            .await
            .is_err()
    );
    let token = env::var("CC_TEST_KEY").unwrap();
    let import = |t: &str| {
        input(
            6,
            &[],
            json!({"access_token":t,"expires_at":(chrono::Utc::now()+chrono::Duration::minutes(30)).to_rfc3339()}),
        )
    };
    assert!(app.execute(&db, import("redirect-test")).await.is_err());
    assert_eq!(run(2).await.unwrap()["status"], "idle");
    assert_eq!(
        app.execute(&db, import(&token)).await.unwrap()["tier"],
        "pro"
    );
    assert_eq!(run(4).await.unwrap()["added"], 1);
    assert_eq!(run(4).await.unwrap()["added"], 0);
    let quota = run(5).await.unwrap();
    assert_eq!(quota["pools"][0]["remaining_percent"], 40.);
    assert_eq!(quota["model_windows"][0]["used_percent"], 80.);
    assert!(!quota.to_string().contains(&token));
    let begin = collab(
        0,
        json!({"provider":"antigravity","method":"no_browser","activate":false}),
    );
    let first = app.collaboration(&db, &begin).await.unwrap().unwrap();
    let old = first["login_id"].as_str().unwrap();
    let parse = |v: &V| {
        reqwest::Url::parse(v["auth_url"].as_str().unwrap())
            .unwrap()
            .query_pairs()
            .into_owned()
            .collect::<HashMap<_, _>>()
    };
    let args = parse(&first);
    let wrong = format!("{}?state=other&code=test", &args["redirect_uri"]);
    assert!(app.execute(&db, finish(old, &wrong)).await.is_err());
    assert!(app.execute(&db, finish(old, "test")).await.is_err());
    let second = app.collaboration(&db, &begin).await.unwrap().unwrap();
    let id = second["login_id"].as_str().unwrap();
    let args = parse(&second);
    assert_eq!(args["code_challenge_method"], "S256");
    let good = format!(
        "{}?state={}&code={}",
        args["redirect_uri"], args["state"], args["code_challenge"]
    );
    let done = app.execute(&db, finish(id, &good)).await.unwrap();
    assert_eq!(done["status"], "completed");
    assert_eq!(done["account"]["email"], "local@example.invalid");
    assert!(!done.to_string().contains(&token));
    assert!(app.execute(&db, finish(id, &good)).await.is_err());
    drop(db);
    let db = Db::start(path, false, true, false).unwrap();
    assert_eq!(app.execute(&db, op(2)).await.unwrap()["status"], "success");
    app.execute(&db, op(3)).await.unwrap();
    assert_eq!(app.execute(&db, op(2)).await.unwrap()["status"], "idle");
    for idx in [4, 3] {
        let a = app
            .collaboration(&db, &collab(idx, json!({})))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(a["is_active"], idx == 3);
        assert_eq!(a["buckets"].as_array().unwrap().len(), 2);
    }
    assert!(app.collaboration(&db, &collab(5, json!({}))).await.is_err());
}
