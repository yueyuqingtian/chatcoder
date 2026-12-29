//! plan-subagent-flow-1：子代理线程消息（任务输入 / 思考 / 中间文字 / 最终文字汇报 / 错误）的
//! 统一落库与 WS 广播。严格写入 messages(thread_id = aid) 并标注 is_subagent = true，
//! 使右侧子代理会话详情按真实时序像普通会话一样完整呈现，绝不污染主会话线程。
use crate::{App, session_life::{EntityKey, Phase, SessionLife}, store::*};
use std::sync::Arc;
use tokio::sync::watch;

fn insert_row(
    c: &Connection,
    sid: i64,
    tid: i64,
    aid: i64,
    sender_type: &str,
    msg_type: &str,
    content: &V,
    token_usage: i64,
) -> Result<Option<V>> {
    let sender_id = (sender_type == "agent").then_some(aid);
    // 校验子代理本身仍在运行、会话处于 active 且所属轮未被取消/中断/回滚。
    // 不强制主轮仍为 running：后台子代理可能在主代理收工后才产出最终文字汇报。
    let count = c.execute(
        "INSERT INTO messages(session_id,turn_id,thread_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
         SELECT ?1,?2,?3,?4,?5,?6,?7,?8,0 WHERE EXISTS(
             SELECT 1 FROM agents a JOIN sessions s ON s.id=a.session_id
             WHERE a.id=?3 AND a.session_id=?1 AND a.kind='sub' AND a.status='running'
               AND s.id=?1 AND s.status='active'
               AND EXISTS(SELECT 1 FROM turns t WHERE t.id=?2 AND t.session_id=?1 AND NOT t.inherited
                          AND t.status NOT IN ('cancelled','interrupted','rolled_back'))
         ) AND NOT EXISTS(SELECT 1 FROM audit_logs WHERE session_id=?1 AND turn_id=?2 AND action='turn.cancel')",
        params![sid, tid, aid, sender_type, sender_id, msg_type, content, token_usage],
    )?;
    if count != 1 {
        return Ok(None);
    }
    let msg = crate::generation::message(c, c.last_insert_rowid())?;
    if msg["session_id"] != sid
        || msg["turn_id"] != tid
        || msg["thread_id"] != aid
        || msg["msg_type"] != msg_type
    {
        return Ok(None);
    }
    Ok(Some(msg))
}

pub(super) async fn append(
    app: &App,
    sid: i64,
    tid: i64,
    aid: i64,
    sender_type: &'static str,
    msg_type: &'static str,
    content: V,
    token_usage: i64,
    life: Option<Arc<SessionLife>>,
    cancel_rx: Option<&watch::Receiver<bool>>,
) -> Result<()> {
    let is_err = msg_type == "error";
    if !is_err && cancel_rx.is_some_and(|r| *r.borrow()) {
        return Ok(());
    }
    if let Some(life) = life {
        let check = life.clone();
        let hub = app.hub.clone();
        let rx_db = cancel_rx.cloned();
        let rx_pub = cancel_rx.cloned();
        app.db
            .run_owned_write_then(
                move |c, book, _| {
                    if (!is_err && rx_db.as_ref().is_some_and(|r| *r.borrow()))
                        || check.phase() != Phase::Live
                        || !book
                            .get(EntityKey::Session(sid))
                            .is_some_and(|l| Arc::ptr_eq(&l, &check))
                    {
                        return Ok(None);
                    }
                    insert_row(c, sid, tid, aid, sender_type, msg_type, &content, token_usage)
                },
                move |saved| {
                    let Some(msg) = saved else { return };
                    if (!is_err && rx_pub.as_ref().is_some_and(|r| *r.borrow()))
                        || life.phase() != Phase::Live
                    {
                        return;
                    }
                    let frame = json!({
                        "session_id": sid,
                        "turn_id": tid,
                        "thread_id": aid,
                        "agent_id": aid,
                        "is_subagent": true,
                        "msg": msg,
                    });
                    #[cfg(feature = "concentrated-session-stop-preview")]
                    hub.publish_bound(sid, &life, "message.created", frame);
                    #[cfg(not(feature = "concentrated-session-stop-preview"))]
                    hub.publish(sid, "message.created", frame);
                },
                |_| (),
            )
            .await?;
        return Ok(());
    }
    let saved = app
        .db
        .run(true, move |c| {
            insert_row(c, sid, tid, aid, sender_type, msg_type, &content, token_usage)
        })
        .await?;
    if let Some(msg) = saved {
        app.hub.publish(
            sid,
            "message.created",
            json!({
                "session_id": sid,
                "turn_id": tid,
                "thread_id": aid,
                "agent_id": aid,
                "is_subagent": true,
                "msg": msg,
            }),
        );
    }
    Ok(())
}

/// 写入子代理的任务输入 / 续跑说明 / 跟进指令（右侧面板作为用户气泡展示）。
pub(super) async fn append_user(
    app: &App,
    sid: i64,
    tid: i64,
    aid: i64,
    text: &str,
    life: Option<Arc<SessionLife>>,
    cancel_rx: Option<&watch::Receiver<bool>>,
) -> Result<()> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    append(app, sid, tid, aid, "user", "text", json!({"text": trimmed}), 0, life, cancel_rx).await
}

/// 按真实时序写入本步产出的思考与文字（工具调用前为中间说明，结束步为最终汇报）。
pub(super) async fn append_step_outputs(
    app: &App,
    sid: i64,
    tid: i64,
    aid: i64,
    agent_name: &str,
    thinking: &str,
    text: &str,
    tokens: i64,
    life: Option<Arc<SessionLife>>,
    cancel_rx: Option<&watch::Receiver<bool>>,
) -> Result<()> {
    let thought = thinking.trim();
    if !thought.is_empty() {
        append(
            app,
            sid,
            tid,
            aid,
            "agent",
            "thinking",
            json!({"text": thought, "agent_id": aid, "agent_name": agent_name}),
            0,
            life.clone(),
            cancel_rx,
        )
        .await?;
    }
    let body = text.trim();
    if !body.is_empty() {
        append(
            app,
            sid,
            tid,
            aid,
            "agent",
            "text",
            json!({"text": body, "agent_id": aid, "agent_name": agent_name}),
            tokens.max(0),
            life,
            cancel_rx,
        )
        .await?;
    }
    Ok(())
}

/// 子代理异常失败时在线程末尾落库错误消息，让右侧面板明确显示失败原因。
pub(super) async fn append_error(
    app: &App,
    sid: i64,
    tid: i64,
    aid: i64,
    agent_name: &str,
    error_text: &str,
    life: Option<Arc<SessionLife>>,
) -> Result<()> {
    let body = error_text.trim();
    if body.is_empty() {
        return Ok(());
    }
    append(
        app,
        sid,
        tid,
        aid,
        "agent",
        "error",
        json!({"text": body, "agent_id": aid, "agent_name": agent_name}),
        0,
        life,
        None,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::Feed;
    use std::time::Instant;

    fn memory_db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            r#"CREATE TABLE sessions(id INTEGER PRIMARY KEY,status TEXT);
               CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id INTEGER,status TEXT,inherited INTEGER DEFAULT 0);
               CREATE TABLE agents(id INTEGER PRIMARY KEY,session_id INTEGER,turn_id INTEGER,kind TEXT,name TEXT,status TEXT);
               CREATE TABLE audit_logs(id INTEGER PRIMARY KEY,session_id INTEGER,turn_id INTEGER,action TEXT);
               CREATE TABLE messages(
                   id INTEGER PRIMARY KEY AUTOINCREMENT,
                   session_id INTEGER,turn_id INTEGER,thread_id INTEGER,
                   sender_type TEXT,sender_id INTEGER,msg_type TEXT,
                   content TEXT,token_usage INTEGER DEFAULT 0,deleted INTEGER DEFAULT 0,
                   created_at TEXT DEFAULT CURRENT_TIMESTAMP
               );
               INSERT INTO sessions VALUES(1,'active');
               INSERT INTO turns VALUES(10,1,'running',0);
               INSERT INTO agents VALUES(42,1,10,'sub','探索员','running');"#,
        )
        .unwrap();
        c
    }

    #[test]
    fn subagent_thread_rows_preserve_chronological_order_and_allow_parent_completed() {
        let c = memory_db();
        let u = insert_row(&c, 1, 10, 42, "user", "text", &json!({"text":"查一下入口"}), 0)
            .unwrap()
            .unwrap();
        let t1 = insert_row(&c, 1, 10, 42, "agent", "thinking", &json!({"text":"先列目录","agent_id":42}), 0)
            .unwrap()
            .unwrap();
        let m1 = insert_row(&c, 1, 10, 42, "agent", "text", &json!({"text":"我先查看目录。","agent_id":42}), 12)
            .unwrap()
            .unwrap();
        c.execute(
            "INSERT INTO messages(session_id,turn_id,thread_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
             VALUES(1,10,42,'agent',42,'tool_call','{\"tool\":\"fs_list\",\"call_key\":\"k1\",\"agent_id\":42}',0,0)",
            [],
        )
        .unwrap();
        c.execute(
            "INSERT INTO messages(session_id,turn_id,thread_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
             VALUES(1,10,42,'agent',42,'tool_result','{\"tool\":\"fs_list\",\"call_key\":\"k1\",\"agent_id\":42,\"ok\":true}',0,0)",
            [],
        )
        .unwrap();
        // 模拟主轮已先完成，后台子代理异步产出最终汇报。
        c.execute("UPDATE turns SET status='completed' WHERE id=10", []).unwrap();
        let fin = insert_row(&c, 1, 10, 42, "agent", "text", &json!({"text":"## 最终汇报\n入口在 main.rs","agent_id":42}), 80)
            .unwrap()
            .unwrap();
        assert!(u["id"].as_i64().unwrap() < t1["id"].as_i64().unwrap());
        assert!(t1["id"].as_i64().unwrap() < m1["id"].as_i64().unwrap());
        assert!(m1["id"].as_i64().unwrap() < fin["id"].as_i64().unwrap());
        assert_eq!(u["sender_type"], "user");
        assert!(u["sender_id"].is_null());
        assert_eq!(fin["thread_id"], 42);
        assert_eq!(fin["sender_id"], 42);
        let main_count: i64 = c
            .query_row("SELECT COUNT(*) FROM messages WHERE thread_id IS NULL", [], |r| r.get(0))
            .unwrap();
        assert_eq!(main_count, 0);
        // 轮次被撤回或取消后拒绝再写入。
        c.execute("UPDATE turns SET status='cancelled' WHERE id=10", []).unwrap();
        assert!(insert_row(&c, 1, 10, 42, "agent", "text", &json!({"text":"不应写入"}), 0).unwrap().is_none());
    }

    #[test]
    fn thread_scoped_feed_tags_deltas_and_skips_main_turn_live() {
        crate::turn_live::start(9_000_777, 10, 1);
        let hub = crate::ws::Hub::default();
        let scoped = hub.for_thread(42, Some(10));
        assert_eq!(scoped.thread_scope(), Some((42, Some(10))));
        let feed = Feed {
            room: None,
            hub: scoped,
            session: 9_000_777,
            agent: 42,
            started: Instant::now(),
        };
        feed.emit("token.delta", json!({"agent_id": 42, "delta": "子代理中间说明"}));
        let snap = crate::turn_live::snapshot(9_000_777).unwrap();
        assert_eq!(snap["live"], "");
        assert_eq!(snap["thinking"], "");
        crate::turn_live::clear(9_000_777, Some(10));
    }
}
