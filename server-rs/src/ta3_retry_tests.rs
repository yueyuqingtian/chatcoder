//! plan-tr23-1 本机回环模拟目录和派发，全程使用临时库与合成密钥。
use super::{dispatch, storage, wire::Catalog};
use crate::{
    store::*,
    wire::{Feed, Reply, SendEnd, Transport},
};
use axum::{Json, Router, extract::Request, http::StatusCode};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

const OLD: &str = "llm-fixture-initial";
const NEW: &str = "llm-fixture-rotated";
const TOKEN: &str = "session-fixture-initial";

fn setup(c: &Connection, base: &str) -> Result<dispatch::Binding> {
    c.execute("INSERT INTO providers(id,name,api_format,base_url,is_active,proxy_mode,credential_strategy)
            VALUES(1,'测试','ta3',?,1,'direct','sticky')",[base])?;
    storage::create(c, 1)?;
    let login = storage::Login {
        token: Zeroizing::new(TOKEN.into()),
        refresh_token: Zeroizing::new("refresh-fixture".into()),
        label: "测试".into(),
        org: "org".into(),
        expires: 0,
    };
    let row = storage::read(c, 1)?;
    row.save(c, Some(login.clone()))?;
    let row = storage::read(c, 1)?;
    let cap = dispatch::candidate(
        base,
        &[],
        &json!({"apiKey":OLD,
        "apiBaseOpenAI":format!("{base}/ai/dispatch/v2")}),
        "openai",
        TOKEN,
    )
    .unwrap();
    row.sync(
        c,
        login,
        "org".into(),
        Catalog {
            models: vec![json!({"name":"fixture","context_window":8000})],
            private: BTreeMap::from([("fixture".into(), cap)]),
        },
    )?;
    let mid = c.query_row("SELECT id FROM models WHERE name='fixture'", [], |r| {
        r.get::<_, i64>(0)
    })?;
    c.execute_batch(
        "INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
        VALUES(1,'项目','test',0,0,0,0);",
    )?;
    c.execute("INSERT INTO sessions(id,project_id,model_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
        VALUES(1,1,?,'active',0,'agent',0,'none',0)",[mid])?;
    c.execute_batch(
        "INSERT INTO messages(id,session_id,sender_type,msg_type,content,token_usage,deleted)
        VALUES(1,1,'user','text','{}',0,0);
        INSERT INTO turns(id,session_id,user_message_id,status,token_usage,started_at)
        VALUES(1,1,1,'running',0,CURRENT_TIMESTAMP);
        UPDATE messages SET turn_id=1 WHERE id=1;",
    )?;
    c.execute(
        "INSERT INTO agents(id,kind,name,model_id,session_id,turn_id,status)
        VALUES(1,'main','主',?1,1,1,'running'),(2,'sub','甲',?1,1,1,'running'),
              (3,'sub','乙',?1,1,1,'running'),(4,'sub','丙',?1,1,1,'running'),
              (5,'sub','丁',?1,1,1,'running')",
        [mid],
    )?;
    let (main, request) = dispatch::select(
        c,
        1,
        mid,
        &json!({"model_id":mid,"project_id":1,
        "mode":"agent","ta3_send_intent":"manual_tools_v1","client_request_id":"tr23-fixture-0001",
        "provider_revision":dispatch::revision(c,mid)}),
    )?
    .unwrap();
    main.remember(c, 1, 1, &request)?;
    Ok(main)
}

fn request() -> V {
    json!({"model":"fixture","stream":true,"messages":[{"role":"user","content":"读取"}],
        "tools":[{"type":"function","function":{"name":"Read","parameters":{"type":"object"}}}]})
}

struct Fixture {
    _dir: tempfile::TempDir,
    db: Db,
    main: dispatch::Binding,
    wire: Transport,
    counts: Arc<Mutex<BTreeMap<String, usize>>>,
    server: tokio::task::JoinHandle<()>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}
impl Fixture {
    async fn new(replies: Vec<u16>, rotate: bool) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/ta3api", listener.local_addr().unwrap());
        let dir = tempfile::tempdir().unwrap();
        let db = Db::start(dir.path().join("tr23.sqlite"), true, true, false).unwrap();
        let url = base.clone();
        let main = db.run(true, move |c| setup(c, &url)).await.unwrap();
        main.authorize(&db, 1, 1, 1, 0).await.unwrap();
        let counts = Arc::new(Mutex::new(BTreeMap::<String, usize>::new()));
        let calls = counts.clone();
        let router=Router::new().fallback(move |req:Request| {
            let k=req.uri().path().rsplit('/').next().unwrap().to_owned();
            let mut lock=calls.lock().unwrap();
            let n=lock.entry(k.clone()).or_default();
            *n+=1;
            let auth=req.headers().get("authorization").and_then(|v|v.to_str().ok()).unwrap_or("");
            let mut status=200;
            let data=match k.as_str() {
                "completions"=>{
                    status=replies.get(*n-1).copied().unwrap_or(200);
                    if status==401 { assert_eq!(auth,format!("Bearer {OLD}")); }
                    if rotate && status==200 { assert_eq!(auth,format!("Bearer {NEW}")); }
                    if status==204 { json!({}) } else {
                        json!({"choices":[{"message":{"content":"完成"},"finish_reason":"stop"}]})
                    }
                },
                "list-organizations"=>{
                    if auth==format!("Bearer {TOKEN}") {status=401;}
                    else {assert_eq!(auth,"Bearer session-fixture-new");}
                    json!({"data":{"organizations":[{"id":"org"}]}})
                },
                "token"=>json!({"access_token":"session-fixture-new","refresh_token":"refresh-fixture-new"}),
                "list-assistants"=>json!({"data":{"assistants":[{"configResult":{"config":{"models":[{
                    "model":"fixture","protocol":"openai","apiKey":if rotate {NEW}else{OLD},
                    "apiBaseOpenAI":format!("{base}/ai/dispatch/v2")
                }]}}}]}}),
                _=>panic!("非预期的回环请求"),
            };
            async move {(StatusCode::from_u16(status).unwrap(),Json(data))}
        });
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            _dir: dir,
            db,
            main,
            wire: Transport::init().unwrap(),
            counts,
            server,
        }
    }
    fn count(&self, method: &str) -> usize {
        self.counts
            .lock()
            .unwrap()
            .get(method)
            .copied()
            .unwrap_or(0)
    }
    fn child(&self, aid: i64) -> dispatch::Binding {
        self.main.clone().for_readonly_child(1, 1, aid).unwrap()
    }
    async fn send(
        &self,
        aid: i64,
        schedule: &[f64],
        mut stop: impl FnMut() -> bool + Send,
    ) -> Result<String> {
        let mut reply = Reply::start(self.main.format);
        reply.ta3 = Some((self.child(aid), self.db.clone(), 1));
        reply.set_agent_tools(true);
        reply.text = "上一步".into();
        let feed = Feed {
            room: None,
            hub: Default::default(),
            agent: aid,
            session: 1,
            started: Instant::now(),
        };
        match self
            .wire
            .send_with_intervals(&request(), &mut reply, &feed, &mut stop, schedule)
            .await?
        {
            SendEnd::Complete => Ok(reply.text),
            SendEnd::HostClosing => Ok("取消".into()),
        }
    }
}

#[tokio::test]
async fn parallel_children_share_refresh_and_keep_separate_steps() {
    let f = Fixture::new(vec![401, 401], true).await;
    let (a, b) = tokio::join!(f.send(2, &[], || false), f.send(3, &[], || false));
    assert_eq!(a.unwrap(), "上一步完成");
    assert_eq!(b.unwrap(), "上一步完成");
    assert_eq!(f.count("list-assistants"), 1);
    assert_eq!(f.count("token"), 1);
    assert_eq!(f.count("completions"), 4);
    assert!(f.main.authorize(&f.db, 1, 1, 1, 1).await.is_ok());
    assert_eq!(f.send(4, &[], || false).await.unwrap(), "上一步完成");
    assert!(f.child(2).authorize(&f.db, 1, 1, 2, 0).await.is_err());
    assert!(f.child(2).authorize(&f.db, 1, 1, 3, 1).await.is_err());
    assert!(f.child(2).authorize(&f.db, 1, 1, 2, 1).await.is_ok());
    f.db.run(true, |c| {
        let current = storage::read(c, 1)?;
        let login = current.open()?;
        assert_eq!(login.refresh_token.as_str(), "refresh-fixture-new");
        current.save(c, Some(login))?;
        Ok(())
    })
    .await
    .unwrap();
    assert!(f.main.authorize(&f.db, 1, 1, 1, 2).await.is_err());
}

#[tokio::test]
async fn no_rotation_and_forbidden_enter_progressive_retry_and_recover() {
    // plan-r0108-2：非取消错误（含 401/403/400）均进入渐进重试，凭据未轮换且全部耗尽或遇成功响应按预期收口。
    let f = Fixture::new(vec![401, 403, 400], false).await;
    assert_eq!(f.send(2, &[0., 0.], || false).await.unwrap_err().0.as_u16(), 401);
    assert_eq!(f.send(3, &[0., 0.], || false).await.unwrap(), "上一步完成");
    assert_eq!(f.count("list-assistants"), 1);
    assert!(f.count("completions") >= 3);
}

#[tokio::test]
async fn retries_obey_intervals_empty_step_and_cancellation() {
    let f = Fixture::new(vec![429, 503, 204, 200, 503, 503, 503, 503], false).await;
    let start = Instant::now();
    assert_eq!(
        f.send(2, &[0.02, 0.04, 0.01], || false).await.unwrap(),
        "上一步完成"
    );
    assert!(start.elapsed() >= Duration::from_millis(70));
    assert_eq!(f.count("completions"), 4);
    let err = f.send(3, &[0.0], || false).await.unwrap_err();
    assert_eq!(err.0.as_u16(), 503);
    assert!(err.1["message"].as_str().unwrap().contains("重试 1 次"));
    assert_eq!(f.send(4, &[], || false).await.unwrap_err().0.as_u16(), 503);
    assert_eq!(
        f.send(5, &[1.], || f.count("completions") >= 8)
            .await
            .unwrap(),
        "取消"
    );
    assert_eq!(f.count("completions"), 8);
    assert_eq!(f.count("token"), 0);
    let total =
        f.db.run(false, |c| {
            Ok(c.query_row(
                "SELECT count(*) FROM audit_logs WHERE action='native.provider.child_read_step'",
                [],
                |r| r.get::<_, i64>(0),
            )?)
        })
        .await
        .unwrap();
    assert_eq!(total, 4);
}

#[tokio::test]
async fn resumed_history_has_its_own_baseline_and_cancel_revokes_retry() {
    let f = Fixture::new(vec![], false).await;
    let mut b = f.child(2);
    b.resume_child(&f.db, 1).await.unwrap();
    let mut req = request();
    req["messages"].as_array_mut().unwrap().extend([
        json!({"role":"assistant","content":"","tool_calls":[{"id":"a","function":{"name":"Read"}}]}),
        json!({"role":"tool","content":"文本","tool_call_id":"a","name":"Read"})]);
    assert_eq!(b.step(&req).unwrap(), 0);
    let mut attempt = dispatch::Attempt::new(&(b, f.db.clone(), 1), 1, 2, &req, None).unwrap();
    attempt.headers(&f.wire.ta3_accounts).await.unwrap();
    f.db.run(true,|c|{
        c.execute("INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(1,1,'turn.cancel','{}')",[])?;
        Ok(())
    }).await.unwrap();
    assert!(attempt.headers(&f.wire.ta3_accounts).await.is_err());
}

#[tokio::test]
async fn missing_dispatch_repairs_only_the_same_login() {
    let f = Fixture::new(vec![], true).await;
    f.db.run(true,|c|{
        c.execute("UPDATE ta3_auth SET catalog=json_remove(catalog,'$.cc_ta3_dispatch_v1') WHERE provider_id=1",[])?;
        Ok(())
    }).await.unwrap();
    assert_eq!(f.send(2, &[], || false).await.unwrap(), "上一步完成");
    assert_eq!(f.count("list-assistants"), 1);
    f.db.run(true, |c| {
        let row = storage::read(c, 1)?;
        row.save(c, Some(row.open()?))?;
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(
        f.send(3, &[0.], || false).await.unwrap_err().0.as_u16(),
        409
    );
    assert_eq!(f.count("list-assistants"), 1);
    assert_eq!(f.count("completions"), 1);
}

#[tokio::test]
async fn transient_404_retries_while_model_not_found_404_stops() {
    let f = Fixture::new(vec![404, 404, 200], false).await;
    assert_eq!(f.send(2, &[0.01, 0.01, 0.01], || false).await.unwrap(), "上一步完成");
    assert_eq!(f.count("completions"), 3);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/ta3api", listener.local_addr().unwrap());
    let dir = tempfile::tempdir().unwrap();
    let db = Db::start(dir.path().join("tr23-404.sqlite"), true, true, false).unwrap();
    let url = base.clone();
    let main = db.run(true, move |c| setup(c, &url)).await.unwrap();
    main.authorize(&db, 1, 1, 1, 0).await.unwrap();
    let calls = Arc::new(Mutex::new(0usize));
    let hit = calls.clone();
    let router = Router::new().fallback(move |_: Request| {
        let mut n = hit.lock().unwrap();
        *n += 1;
        let permanent = *n == 1;
        async move {
            if permanent {
                (StatusCode::NOT_FOUND, Json(json!({"error":{"message":"model missing","code":"model_not_found"}})))
            } else {
                (StatusCode::NOT_FOUND, Json(json!({"message":"Not Found Bearer llm-leak123456"})))
            }
        }
    });
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let wire = Transport::init().unwrap();
    let mut reply_a = Reply::start(main.format);
    reply_a.ta3 = Some((main.clone().for_readonly_child(1, 1, 2).unwrap(), db.clone(), 1));
    reply_a.set_agent_tools(true);
    let feed_a = Feed { room: None, hub: Default::default(), agent: 2, session: 1, started: Instant::now() };
    // plan-align23-1 直接匹配失败分支，断言不依赖成功类型实现 Debug。
    let Err(err_a) = wire.send_with_intervals(&request(), &mut reply_a, &feed_a, &mut || false, &[0.0, 0.0]).await else {panic!("重试耗尽必须返回错误")};
    assert_eq!(err_a.0.as_u16(), 404);
    assert_eq!(*calls.lock().unwrap(), 3);
    assert!(err_a.1["message"].as_str().unwrap().contains("已自动重试 2 次仍失败"));

    let mut reply_b = Reply::start(main.format);
    reply_b.ta3 = Some((main.clone().for_readonly_child(1, 1, 3).unwrap(), db.clone(), 1));
    reply_b.set_agent_tools(true);
    let feed_b = Feed { room: None, hub: Default::default(), agent: 3, session: 1, started: Instant::now() };
    let Err(err_b) = wire.send_with_intervals(&request(), &mut reply_b, &feed_b, &mut || false, &[0.0, 0.0]).await else {panic!("重试耗尽必须返回错误")};
    assert_eq!(err_b.0.as_u16(), 404);
    assert_eq!(*calls.lock().unwrap(), 6);
    let msg = err_b.1["message"].as_str().unwrap();
    assert!(msg.contains("已自动重试 2 次仍失败"));
    assert!(!msg.contains("llm-leak123456"));
    server.abort();
}
