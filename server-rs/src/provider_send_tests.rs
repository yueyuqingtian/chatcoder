//! plan-20261217-kernel：仅由本地 HTTPS 测试驱动注入临时信任根，不修改系统信任存储。
use super::*;
use crate::{key_vault, provider_transport as provider};
use std::{env, fs};

#[tokio::test]
#[ignore = "由 tools/bench-byok-tls.py 启动一次性回环 TLS 服务"]
async fn dialogue_over_tls() {
    let dir = std::path::PathBuf::from(env::var_os("CC_TEST_TLS_DIR").unwrap());
    let port = env::var("CC_TEST_TLS_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let root = reqwest::Certificate::from_der(&fs::read(dir.join("root.der")).unwrap()).unwrap();
    let wire = Transport::fixture(port, root);
    let path = dir.join("dialogue.db");
    let db = Db::start(path.clone(), true, true, false).unwrap();
    let base = format!("https://byok.invalid:{port}/v1");
    let record = key_vault::seal(1, 2, &env::var("CC_TEST_KEY").unwrap()).unwrap();
    let proof = provider::prepare_grant(1, 2, &base, "openai", &record).unwrap();
    let stamp=db.run(true,move|c|{
        c.execute("INSERT INTO providers(id,name,api_format,is_active,base_url,proxy_mode,credential_strategy)
            VALUES(1,'demo','openai',1,?,'direct','sticky')",[&base])?;
        c.execute_batch("INSERT INTO models(id,name,provider_id,intelligence_level,source_type,is_active,is_multimodal,api_format)
            VALUES(1,'example',1,1,'byok',1,0,'openai');
            INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
            VALUES(1,'A','a',0,0,0,0),(2,'B','b',0,0,0,0);
            INSERT INTO sessions(id,project_id,model_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
            VALUES(1,1,1,'active',0,'agent',0,'none',0)")?;
        c.execute("INSERT INTO provider_credentials(id,provider_id,api_key,priority,is_active,status) VALUES(2,1,?,1,1,'ok')",[record])?;
        provider::grant(c,1,2,&base,"openai",&proof)?;
        Ok(provider::select(c,1)?.unwrap().stamp())
    }).await.unwrap();
    drop(db);
    let db = Db::start(path, false, true, false).unwrap();
    let request = json!({"model_id":1,"session_id":1,"project_id":1,"provider_revision":stamp,
        "content":"回环验证","client_request_id":"one-user-send-0001"});
    let launch = |body: V| {
        let transport = wire.clone();
        db.run(true, move |c| {
            let mut input = Input {
                method: "POST".into(),
                route: "/api/turns",
                ids: Default::default(),
                query: Default::default(),
                body,
            };
            create(c, &mut input, &transport, true, None, None, None)
        })
    };
    for field in [
        "project_id",
        "client_request_id",
        "provider_revision",
        "model_id",
    ] {
        let mut bad = request.clone();
        bad[field] = V::Null;
        assert!(launch(bad).await.is_err());
    }
    let start = launch(request.clone()).await.unwrap();
    let original = start.job.binding.clone().unwrap();
    let feed = Feed {
        room: None,
        hub: Default::default(),
        session: 1,
        agent: start.job.aid,
        started: Instant::now(),
    };
    let mut reply = Reply::start(start.job.format);
    reply.binding = Some((original.clone(), db.clone(), start.job.tid));
    wire.send(&start.request, &mut reply, &feed).await.unwrap();
    assert_eq!(reply.text, "已收到回环请求");
    db.run(true, move |c| {
        let rows = save(c, &start.job, &reply, "completed", None, 15, None)?;
        assert_eq!(rows.last().unwrap()["content"]["text"], "已收到回环请求");
        Ok(())
    })
    .await
    .unwrap();
    assert!(launch(request.clone()).await.is_err());
    let mut retry = request;
    retry["client_request_id"] = json!("second-user-send-0002");
    let redirected = launch(retry).await.unwrap();
    let mut response = Reply::start(redirected.job.format);
    response.binding = Some((original.clone(), db.clone(), redirected.job.tid));
    // plan-core4-1228：与摘要请求共用传输层，固定一次重试，验证重试后仍拒绝跟随重定向。
    let error = wire
        .send_with_intervals(&redirected.request, &mut response, &feed, &mut || false, &[0.05])
        .await
        .map(|_| ())
        .unwrap_err();
    assert!(error.1.to_string().contains("307"));
    for mutation in [
        "UPDATE sessions SET project_id=2",
        "UPDATE sessions SET model_id=NULL",
        "UPDATE models SET name='other'",
        "UPDATE models SET is_active=0",
        "UPDATE providers SET is_active=0",
        "UPDATE provider_credentials SET is_active=0",
        "UPDATE provider_credentials SET extra=NULL",
        "DELETE FROM provider_credentials",
    ] {
        db.run(true, move |c| {
            c.execute(mutation, [])?;
            Ok(())
        })
        .await
        .unwrap();
        assert!(original.authorize(&db, redirected.job.tid).await.is_err());
        db.run(true, |c| {
            c.execute_batch(
                "UPDATE sessions SET project_id=1,model_id=1;
            UPDATE models SET name='example',is_active=1;UPDATE providers SET is_active=1;
            UPDATE provider_credentials SET is_active=1;",
            )?;
            Ok(())
        })
        .await
        .unwrap();
    }
}
