//! plan-20261217-kernel：受控回环检查回调、一次性额度操作和跨组织隔离。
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
fn reject_invalid_scope() {
    for (idx, k, v) in [
        (6, "period", "HOURLY"),
        (7, "protocol", "javascript"),
        (6, "start_date", "2025-02-29"),
        (10, "url", "other"),
    ] {
        let i = input(idx, &[(k, v)], json!({}));
        assert!(args(&i, i.route.rsplit('/').next().unwrap()).is_err());
    }
    assert!(args(&input(9, &[], json!({"window_type":"DAILY"})), "reset").is_err());
}
#[tokio::test]
#[ignore = "使用 tools/bench-ta3-tls.py 的一次性根证书和本机服务器"]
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
    let path = dir.join("ta3.db");
    let db = Db::start(path.clone(), true, true, false).unwrap();
    db.run(true,|c|{
        c.execute("INSERT INTO providers(id,name,api_format,base_url,is_active,proxy_mode,credential_strategy) VALUES(1,'测试','ta3',?,1,'direct','sticky')",[storage::BASES[0]])?;
        create(c,1)
    }).await.unwrap();
    let run = |idx| app.execute(&db, op(idx));
    assert_eq!(run(2).await.unwrap()["status"], "idle");
    for i in [1, 3, 4, 5, 6, 7, 8, 9, 10] {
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
    let link = grant["authorize_url"].as_str().unwrap();
    let url = Url::parse(link).unwrap();
    assert_eq!(url.host_str(), Some("newcoder-inner.yinhaiyun.com"));
    let values = url.query_pairs().into_owned().collect::<HashMap<_, _>>();
    assert_eq!(values["code_challenge_method"], "SM3");
    assert_eq!(values["client_id"], "ide-vscode");
    let uri = &values["redirect_uri"];
    let client = reqwest::Client::builder()
        .no_proxy()
        .resolve(
            "localhost",
            (
                std::net::Ipv4Addr::LOCALHOST,
                Url::parse(uri).unwrap().port().unwrap(),
            )
                .into(),
        )
        .build()
        .unwrap();
    fs::write(dir.join("challenge"), &values["code_challenge"]).unwrap();
    assert_eq!(
        client
            .get(uri)
            .query(&[("state", "wrong"), ("code", "wrong")])
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(run(2).await.unwrap()["status"], "pending");
    assert_eq!(
        client
            .get(uri)
            .query(&[
                ("state", values["state"].as_str()),
                ("code", "synthetic-grant")
            ])
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let mut account = V::Null;
    for _ in 0..100 {
        account = run(2).await.unwrap();
        if account["status"] != "pending" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(account["status"], "logged_in");
    assert!(run(1).await.is_err());
    assert_eq!(
        run(10).await.unwrap()["url"],
        "https://newcoder-inner.yinhaiyun.com/newcoder/index.html"
    );
    db.run(true,|c|{
        c.execute("INSERT INTO models(id,tenant_id,provider_id,name,provider,intelligence_level,context_window,
          source_type,is_active,is_multimodal,api_format,base_url,reasoning_efforts,ta3_meta)
          VALUES(120,1,1,'deepseek-test','ta3',2,123456,'byok',1,0,'ta3',?,'[]',?)",
          params!["https://newcoder-inner.yinhaiyun.com/ta3api/ai/dispatch/v2",
           json!({"orgId":"org2","profileId":"old-catalogue","requestHeaders":{},"identity":{},"completionOptions":{},"chatOptions":{},"endpoints":{}})])?;
        Ok(())
    }).await.unwrap();
    // plan-auth23-2 验证旧目录自动补齐与 401 静默恢复，不经过手动登录按钮。
    app.repair_catalogues(db.clone()).await;
    db.run(false,|c|{
        assert_eq!(c.query_row("SELECT count(*) FROM models WHERE id=120 AND name='deepseek-test' AND base_url IS NULL
          AND context_window=123456 AND is_multimodal=0 AND json_type(ta3_meta,'$.cc_ta3_model_birth_v1')='text'",[],|r|r.get::<_,i64>(0))?,1);
        assert!(remove(c,1).is_err());
        assert_eq!(c.query_row("SELECT count(*) FROM models WHERE api_key IS NULL AND base_url IS NULL AND json_extract(ta3_meta,'$.orgId')='org2'",[],|r|r.get::<_,i64>(0))?,2);
        // 回归断言：models.name 必须以无引号纯文本落库，否则私人发送能力按 &str 查回必然失配。
        assert_eq!(c.query_row("SELECT count(*) FROM models WHERE name LIKE '\"%' OR name LIKE '%\"'",[],|r|r.get::<_,i64>(0))?,0);
        Ok(())
    }).await.unwrap();
    let before = db.run(true, |c| {
        let row = storage::read(c, 1)?;
        let login = row.open()?;
        Ok((row.dispatch_context(1, "test", "birth"),
            c.query_row("SELECT catalog FROM ta3_auth WHERE provider_id=1", [], |r| r.get::<_,String>(0))?,
            login.expires))
    }).await.unwrap();
    drop(db);
    let db = Db::start(path, false, true, false).unwrap();
    let app = Accounts {
        remote,
        ..Default::default()
    };
    let run = |idx| app.execute(&db, op(idx));
    assert_eq!(run(2).await.unwrap()["account"]["orgId"], "org2");
    db.run(false, move |c| {
        let row=storage::read(c,1)?;
        let login=row.open()?;
        // plan-auth23-2 重启后读回轮换后的令牌，禁止重启时丢失刷新能力。
        assert!(login.refresh_token.ends_with("-renewed"));
        assert_eq!(login.expires, before.2);
        assert_eq!(before.0,row.dispatch_context(1,"test","birth"));
        assert!(before.1 == c.query_row("SELECT catalog FROM ta3_auth WHERE provider_id=1", [], |r| r.get::<_,String>(0))?);
        Ok(())
    }).await.unwrap();
    let forbidden=run(4).await.unwrap_err();
    assert_eq!(forbidden.0.as_u16(),403);
    assert_eq!(run(2).await.unwrap()["status"],"logged_in");
    verify_dispatch_owners(&db).await;
    let token = env::var("CC_TEST_KEY").unwrap();
    let quota = run(5).await.unwrap();
    assert!(!quota.to_string().contains(&token));
    assert_eq!(quota["windows"][0]["percentUsed"], 100);
    let trend = app
        .execute(
            &db,
            input(6, &[("period", "DAILY"), ("call_source", "CLI")], json!({})),
        )
        .await
        .unwrap();
    assert_eq!(trend["points"][0]["tokenCount"], 33);
    let model = app
        .execute(
            &db,
            input(
                7,
                &[("model", "alpha & beta"), ("protocol", "OPENAI")],
                json!({}),
            ),
        )
        .await
        .unwrap();
    assert_eq!(model["models"][0]["load"]["grade"], "LOW");
    assert!(
        app.execute(
            &db,
            input(
                9,
                &[],
                json!({"grant":quota["grant"],"window_type":"MONTHLY"})
            )
        )
        .await
        .is_err()
    );
    let overdraft = || input(8, &[], json!({"remark":"合成测试","grant":quota["grant"]}));
    assert_eq!(
        app.execute(&db, overdraft()).await.unwrap()["status"],
        "APPLIED"
    );
    assert!(app.execute(&db, overdraft()).await.is_err());
    let q = run(5).await.unwrap();
    let reset = || input(9, &[], json!({"window_type":"WEEKLY","grant":q["grant"]}));
    assert_eq!(
        app.execute(&db, reset()).await.unwrap()["status"],
        "PENDING"
    );
    assert!(app.execute(&db, reset()).await.is_err());
    let grant = run(5).await.unwrap()["grant"].clone();
    run(3).await.unwrap();
    assert!(
        app.execute(&db, input(8, &[], json!({"grant":grant})))
            .await
            .is_err()
    );
    assert_eq!(run(2).await.unwrap()["status"], "idle");
}

// plan-fix21-1 用续期后的同一目录核验不同运行身份的授权与失效条件，不向真实模型发送请求。
async fn verify_dispatch_owners(db: &Db) {
    let (main, child, room) = db.run(true, |c| {
        let mid = c.query_row("SELECT id FROM models WHERE name='deepseek-test'", [], |r| r.get::<_,i64>(0))?;
        let revision = dispatch::revision(c, mid).expect("模型应保留派发授权");
        c.execute_batch("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
            VALUES(1,'测试项目','test',0,0,0,0);")?;
        c.execute("INSERT INTO sessions(id,project_id,model_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
            VALUES(1,1,?,'active',0,'agent',0,'none',0)", [mid])?;
        c.execute_batch("INSERT INTO messages(id,session_id,sender_type,msg_type,content,token_usage,deleted)
            VALUES(1,1,'user','text','{}',0,0);
            INSERT INTO turns(id,session_id,user_message_id,status,token_usage,started_at)
            VALUES(1,1,1,'running',0,CURRENT_TIMESTAMP);
            UPDATE messages SET turn_id=1 WHERE id=1;")?;
        c.execute("INSERT INTO agents(id,kind,name,model_id,session_id,turn_id,status)
            VALUES(1,'main','主',?1,1,1,'running'),(2,'sub','子',?1,1,1,'running')", [mid])?;
        let (main, request) = dispatch::select(c, 1, mid, &json!({
            "model_id":mid,"project_id":1,"mode":"agent","ta3_send_intent":"manual_tools_v1",
            "client_request_id":"isolated-dispatch-0001","provider_revision":revision
        }))?.unwrap();
        main.remember(c, 1, 1, &request)?;
        let text=json!({"model_id":mid,"ta3_send_intent":"manual_text_v1"});
        let (child, _) = dispatch::select(c, 1, mid, &text)?.unwrap();
        let members = json!([{"agent":"chatcoder","model":mid.to_string()}]);
        c.execute("INSERT INTO collaboration_rooms(id,project_id,title,members,contexts,updated,archived,pinned,default_mode,roles_config)
            VALUES(1,1,'协作',?,'{}',CURRENT_TIMESTAMP,0,0,'parallel','{}')", [members])?;
        c.execute_batch("INSERT INTO collaboration_rounds(id,room_id,prompt,jobs,started,running,mode,resources)
            VALUES(1,1,'测试','[]',CURRENT_TIMESTAMP,1,'parallel','{}');")?;
        let (room, _) = dispatch::select(c, -1, mid, &text)?.unwrap();
        Ok((main,child,room))
    }).await.unwrap();
    assert!(child.authorize(db, 1, 1, 2, 0).await.is_err());
    let headers=main.authorize(db, 1, 1, 1, 0).await.unwrap();
    assert!(headers.contains_key("api-key") && headers.contains_key("authorization"));
    assert!(child.authorize(db, 1, 1, 2, 0).await.is_ok());
    assert!(child.authorize(db, 1, 1, 2, 0).await.is_err());
    assert!(room.authorize(db, -1, 1, 0, 0).await.is_ok());
    assert!(room.authorize(db, 1, 1, 0, 0).await.is_err());
    db.run(true, |c| {
        c.execute("UPDATE collaboration_rounds SET running=0 WHERE id=1", [])?;
        Ok(())
    }).await.unwrap();
    assert!(room.authorize(db, -1, 1, 0, 0).await.is_err());
}
