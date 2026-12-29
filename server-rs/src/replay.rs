//! plan-20261216-rust：仅验收构建启用 stdin 驱动。没有夹具 HTTP 端点，正式版本不包含此模块。
use crate::{App, store::*};
use std::io::{BufRead, Read};
use tokio::time::{Duration, Instant, sleep_until};

const SID: i64 = 910001;
const TID: i64 = 201;
const STAMP: &str = "2026-11-01T05:00:00Z";

fn insert(c: &Connection, m: &V) -> Result<()> {
    c.prepare_cached("INSERT INTO messages(id,session_id,turn_id,thread_id,sender_type,sender_id,msg_type,content,token_usage,deleted,created_at) VALUES(?1,?2,?3,NULL,?4,1,?5,?6,0,0,?7)")?.execute(params![
 m["id"].as_i64(),SID,m["turn_id"].as_i64(),m["sender_type"].as_str(),m["msg_type"].as_str(),m["content"],STAMP
 ])?;
    Ok(())
}

pub async fn setup(app: App) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let mut line = String::new();
    std::io::stdin()
        .lock()
        .take(4 * 1024 * 1024)
        .read_line(&mut line)?;
    let mut data: V = serde_json::from_str(&line)?;
    if data["version"] != "chatcoder-replay-v1"
        || data["sessionId"] != SID
        || data["messages"].as_array().map(Vec::len) != Some(2000)
        || data["turns"].as_array().map(Vec::len) != Some(200)
        || data["events"].as_array().map(Vec::len) != Some(714)
    {
        return Err("不是指定版本的合成数据".into());
    }
    let events = data["events"].take();
    app.db.run_sessions(true,move|c,_,delta|{
 c.execute("INSERT INTO sessions(id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used) VALUES(?1,'合成测试','active',0,'agent',0,'none',0)",[SID])?;
 delta.born(crate::session_life::EntityKey::Session(SID));
 for t in data["turns"].as_array().unwrap(){
 c.execute("INSERT INTO turns(id,session_id,status,token_usage,started_at,completed_at) VALUES(?,?,'completed',0,?,?)",params![t["id"].as_i64(),SID,STAMP,t["completed_at"].as_str()])?;
 }
 for m in data["messages"].as_array().unwrap(){insert(c,m)?}
 Ok(())
 }).await.map_err(|e|format!("合成数据写入失败：{}",e.0))?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        if std::io::stdin()
            .lock()
            .take(128)
            .read_line(&mut line)
            .is_ok()
            && line.trim() == "start"
        {
            let _ = sender.send(());
        }
    });
    tokio::spawn(async move {
        if receiver.await.is_ok()
            && let Err(e) = play(app, events).await
        {
            eprintln!("回放异常：{}", e.0);
        }
    });
    Ok(())
}
async fn play(app: App, events: V) -> Result<()> {
    let mut abort = app.jobs.begin(SID, TID);
    app.db.run(true,move|c|{
 c.execute("INSERT INTO turns(id,session_id,status,token_usage,started_at) VALUES(?,?,'running',0,?)",params![TID,SID,STAMP])?;
 Ok(())
 }).await?;
    app.hub.publish(SID, "turn.started", json!({"turn_id":TID}));
    let start = Instant::now();
    let mut text = String::new();
    let mut output = None;
    let mut stopped = false;
    for (idx, row) in events.as_array().unwrap().iter().enumerate() {
        let millis = row["at_ms"]
            .as_f64()
            .filter(|n| (0.0..=4200.0).contains(n))
            .ok_or_else(|| fail(400, "时间轴不正确"))?;
        if row["seq"].as_u64() != Some(idx as u64 + 1) {
            return Err(fail(400, "输入顺序存在缺口"));
        }
        tokio::select! {
        biased;
        _=&mut abort=>{stopped=true;break}
        _=sleep_until(start+Duration::from_secs_f64(millis/1000.))=>{}
        }
        let p = &row["payload"];
        let name = row["event"].as_str().unwrap_or_default();
        match name {
            "token.delta" => text.push_str(p["delta"].as_str().unwrap_or_default()),
            "tool.result" => output = Some(p.clone()),
            _ => return Err(fail(400, "回放只允许文本与工具结果")),
        }
        app.hub.publish(SID, name, p.clone());
    }
    app.jobs.finish(SID, TID);
    let rows=app.db.run(true,move|c|{
 let mut items=vec![];
 let mut add=|kind:&str,content:V|->Result<()>{
 let m=json!({"id":2001+items.len(),"session_id":SID,"turn_id":TID,"thread_id":null,"sender_type":"agent","sender_id":1,"msg_type":kind,"content":content,"token_usage":0,"created_at":STAMP});
 insert(c,&m)?;items.push(m);Ok(())
 };
 if let Some(o)=output{add("tool_result",json!({"tool":"fs_read","call_key":o["call_key"],"ok":o["ok"],"output":o["output_preview"]}))?}
 if !text.is_empty(){add("text",json!({"text":text}))?}
 c.execute("UPDATE sessions SET message_revision=message_revision+1 WHERE id=?",[SID])?;
 c.execute("UPDATE turns SET status=?,completed_at=CURRENT_TIMESTAMP WHERE id=?",params![if stopped{"cancelled"}else{"completed"},TID])?;
 Ok(items)
 }).await?;
    for message in rows {
        app.hub
            .publish(SID, "message.created", json!({"msg":message}))
    }
    app.hub.publish(
        SID,
        "turn.completed",
        json!({"turn_id":TID,"status":if stopped{"cancelled"}else{"completed"}}),
    );
    app.hub
        .publish(SID, "session.completed", json!({"turn_id":TID}));
    Ok(())
}
