//! plan-core4-1228：真实服务路由、模型回环 HTTP、SQLite 与事件总线联测，不使用用户凭据。
use crate::App;
use std::sync::{Arc,Mutex,atomic::{AtomicUsize,Ordering}};
use axum::{Router,Json,routing::post};
use super::*;

#[derive(Default)]
struct Recorded {
    active:AtomicUsize,peak:AtomicUsize,parts:Mutex<Vec<String>>,
}
async fn sample(rec:Arc<Recorded>,request:V)->Json<V>{
    let active=rec.active.fetch_add(1,Ordering::SeqCst)+1;
    rec.peak.fetch_max(active,Ordering::SeqCst);
    let input=request["messages"][1]["content"].as_str().unwrap_or("");
    rec.parts.lock().unwrap().push(input.to_owned());
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    rec.active.fetch_sub(1,Ordering::SeqCst);
    let body=if input.starts_with('第') {
        if input.contains("保留中段决策"){ "保留中段决策".to_string() }else{"分块已核对".to_string()}
    }else{
        let note=if input.contains("保留中段决策"){"保留中段决策"}else{"完成"};
        ["核心诉求与目标","关键技术概念与约束","涉及文件与代码","错误、修复与已排除方案","用户原话与关键纠偏","待办事项","当前进度","下一步行动与关键上下文"]
            .iter().map(|s|format!("## {s}\n- {note}")).collect::<Vec<_>>().join("\n")
    };
    Json(json!({"choices":[{"message":{"role":"assistant","content":body},"finish_reason":"stop"}]}))
}
async fn fixture()->(tempfile::TempDir,App,Arc<Recorded>,tokio::task::JoinHandle<()>) {
    let log=Arc::new(Recorded::default());
    let state=log.clone();
    let fake=Router::new().route("/chat/completions",post(move|Json(body):Json<V>|sample(state,body)));
    let socket=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address=socket.local_addr().unwrap();
    let server=tokio::spawn(async move{axum::serve(socket,fake).await.unwrap();});
    let dir=tempfile::tempdir().unwrap();
    let path=dir.path().join("manual.db");
    let db=Db::start(path.clone(),true,true,false).unwrap();
    db.run_sessions(true,move|c,_,delta|{
        c.execute("INSERT INTO models(id,name,intelligence_level,context_window,source_type,is_active,is_multimodal,api_format,base_url)
            VALUES(1,'synthetic',1,1000000,'custom',1,1,'openai',?)",[format!("http://{address}")])?;
        c.execute_batch(r#"INSERT INTO sessions(id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,model_id,shared_context)
            VALUES(17,'合成历史','active',0,'agent',880000,'none',0,1,'{"fixed_overhead_tokens":20000,"last_est_raw_tokens":520000}');
            INSERT INTO turns(id,session_id,status,token_usage) VALUES(7,17,'completed',0);"#)?;
        delta.born(crate::session_life::EntityKey::Session(17));
        for i in 0..180{
            let marker=if i==83{"保留中段决策"}else{""};
            let body=format!("片段编号-{i:03}-{marker} {}", "甲乙丙丁戊".repeat(994));
            c.execute("INSERT INTO messages(session_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
                VALUES(17,7,?,'text',?,0,0)",params![if i%2==0{"user"}else{"agent"},json!({"text":body})])?;
        }
        Ok(())
    }).await.unwrap();
    let settings=crate::config::Config::new(&path,true);
    let engine=crate::generation::Engine{wire:crate::wire::Transport::local_compact_fixture(address),
        slots:Arc::new(tokio::sync::Semaphore::new(2)),lifecycle:Default::default()};
    (dir,crate::assemble(db,settings,engine,true).unwrap(),log,server)
}

#[tokio::test]
async fn manual_http_million_window_cross_chunk_retrieval_and_real_post_usage(){
    let (_dir,app,log,server)=fixture().await;
    let tracker=llm::Tracker::seed(&app,17,1_000_000).await;
    assert!(tracker.used_tokens(580_000)>900_000);
    let registry=crate::kernel::Registry::builtin().unwrap();
    let router=crate::app_router(app.clone(),false,None,&registry);
    let socket=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr=socket.local_addr().unwrap();
    let host=tokio::spawn(async move{axum::serve(socket,router).await.unwrap();});
    let client=reqwest::Client::builder().no_proxy().build().unwrap();
    let root=format!("http://{addr}/api/sessions/17");
    let response=client.post(format!("{root}/compact")).json(&json!({})).send().await.unwrap();
    let status=response.status();
    let body=response.json::<V>().await.unwrap();
    assert!(status.is_success(),"{status} {body}");
    let post=body["post_compact_tokens"].as_i64().unwrap();
    assert!((50_000..=100_000).contains(&post),"{post}");
    let response=client.get(format!("{root}/compactions/native-17-7-1/messages"))
        .query(&[("q","保留中段决策"),("page_size","1")]).send().await.unwrap().json::<V>().await.unwrap();
    assert_eq!(response["total"],1,"{response}");
    assert_eq!(response["items"][0]["message_id"],84);
    let usage=app.db.run(false,|c|crate::messages::usage(c,17)).await.unwrap();
    assert_eq!(usage["total"],post);
    assert_eq!(usage["source"],"est_after_compact");
    let n=log.peak.load(Ordering::SeqCst);
    assert!((2..=3).contains(&n));
    let parts=log.parts.lock().unwrap();
    assert!(parts.len()>5);
    assert!(parts.last().unwrap().contains("保留中段决策"));
    for i in 0..160{assert!(parts.iter().any(|s|s.contains(&format!("片段编号-{i:03}"))));}
    println!("1M 合成历史，压缩后 {post}，摘要请求 {} 次，峰值并发 {n}",parts.len());
    host.abort();server.abort();
}

#[tokio::test]
async fn manual_ignores_stale_result_after_a_new_turn_begins(){
    let (_dir,app,log,server)=fixture().await;
    let start=manual::run(&app,17);
    let mutate=async{
        tokio::time::timeout(std::time::Duration::from_secs(10),async{
            while log.parts.lock().unwrap().is_empty(){tokio::task::yield_now().await;}
        }).await.unwrap();
        assert_eq!(manual::run(&app,17).await.unwrap_err().0,409);
        app.db.run(true,|c|{c.execute("UPDATE sessions SET message_revision=message_revision+1 WHERE id=17",[])?;Ok(())}).await.unwrap();
    };
    let (out,_)=tokio::join!(start,mutate);
    assert_eq!(out.unwrap_err().0,409);
    let count=app.db.run(false,|c|Ok(c.query_row("SELECT count(*) FROM messages WHERE msg_type='summary'",[],|r|r.get::<_,i64>(0))?)).await.unwrap();
    assert_eq!(count,0);
    server.abort();
}

#[tokio::test]
async fn single_large_batch_keeps_protocol_pair_and_archive_in_the_next_turn(){
    let (_dir,app,_log,server)=fixture().await;
    let id=app.db.run(true,|c|{
        c.execute("UPDATE messages SET deleted=1 WHERE session_id=17",[])?;
        for (kind,data) in [
            ("tool_call",json!({"tool":"fs_read","call_key":"L","args":{"path":"src/a.rs"}})),
            ("tool_result",json!({"tool":"fs_read","call_key":"L","output":format!("{}中段回查{}","甲".repeat(41_000),"乙".repeat(42_000))})),
        ]{
            c.execute("INSERT INTO messages(session_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
                VALUES(17,7,'agent',?,?,0,0)",params![kind,data])?;
        }
        Ok(c.last_insert_rowid())
    }).await.unwrap();
    let outcome=super::manual::run(&app,17).await.unwrap();
    assert!(outcome["post_compact_tokens"].as_u64().unwrap()<=100_000);
    app.db.run(false,move|c|{
        let replay=crate::generation::agent_history::load_with_ids(c,17,usize::MAX,None)?;
        assert_eq!(replay.len(),3);
        assert!(replay[0].0["content"].as_str().unwrap().contains("<compacted-summary>"));
        assert_eq!(replay[1].0["tool_calls"][0]["id"],"L");
        assert_eq!(replay[2].0["tool_call_id"],"L");
        assert!(replay[2].0["content"].as_str().unwrap().contains(&format!("message_id={id}")));
        assert_eq!(c.query_row("SELECT count(*) FROM compaction_entries WHERE message_id=? AND instr(body_text,'中段回查')>0",[id],|r|r.get::<_,i64>(0))?,1);
        Ok(())
    }).await.unwrap();
    server.abort();
}
