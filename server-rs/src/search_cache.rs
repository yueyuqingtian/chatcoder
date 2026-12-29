//! plan-20261217-kernel：热搜索的主要成本是逐行 JSON 提取。只复用相同会话版本的短摘要，
//! 不保留整页正文，不记录关键词。取版本与执行查询共享同一只读事务。
use crate::{input::Input, store::*};
use std::{
    collections::VecDeque,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

const CAPACITY: usize = 64;
const MAX_RESULTS: usize = 32;
#[derive(PartialEq)]
struct Key {
    session: i64,
    project: Option<i64>,
    created: String,
    revision: i64,
    thread: Option<i64>,
    before: Option<i64>,
    limit: i64,
    query: String,
}
struct Ticket {
    generation: u64,
    key: Key,
    at: Instant,
}
struct Item {
    key: Key,
    value: Arc<V>,
    at: Instant,
}
#[derive(Default)]
struct State {
    generation: u64,
    items: VecDeque<Item>,
}
#[derive(Clone, Default)]
pub struct Cache {
    state: Arc<Mutex<State>>,
    hits: Arc<AtomicU64>,
    misses: Arc<AtomicU64>,
    disabled: bool,
}
impl Cache {
    pub fn new(writable: bool) -> Self {
        Self {
            disabled: !writable || std::env::var_os("CHATCODER_DISABLE_SEARCH_CACHE").is_some(),
            ..Self::default()
        }
    }
    pub fn clear(&self) {
        let mut state = self.state.lock().unwrap();
        state.generation = state.generation.wrapping_add(1);
        state.items.clear();
    }
    pub fn snapshot(&self) -> V {
        json!({"enabled":!self.disabled,"capacity":CAPACITY,"size":self.state.lock().unwrap().items.len(),
            "hits":self.hits.load(Ordering::Relaxed),"misses":self.misses.load(Ordering::Relaxed)})
    }
    // plan-20261217-kernel：先归还读连接并完成编码。只有仍在等待的请求可以提交缓存；
    // SQL 返回后被撤销、超时、回滚或旧代的结果都不能占用热搜索槽位。
    pub async fn response(&self, db: &Db, input: Input) -> Result<axum::response::Response> {
        use axum::response::IntoResponse;
        let owner = self.clone();
        let (response, pending) = db
            .run_then(
                false,
                move |c| owner.lookup(c, &input),
                |(value, ticket)| {
                    let response = axum::Json(&value).into_response();
                    (response, ticket.map(|t| (t, value)))
                },
            )
            .await?;
        if let Some((ticket, value)) = pending {
            if let Some(ctx) = crate::supervisor::active() {
                ctx.check()?;
            }
            if response.status().is_success() {
                self.publish(ticket, value);
            }
        }
        Ok(response)
    }
    fn lookup(&self, c: &Connection, input: &Input) -> Result<(V, Option<Ticket>)> {
        if self.disabled {
            return crate::messages::handle(c, input).map(|v| (v, None));
        }
        let session = input.id("session_id")?;
        let thread = input.int("thread_id")?;
        let Some(q) = input
            .query
            .get("q")
            .filter(|q| !q.is_empty() && q.chars().count() <= 200)
        else {
            return crate::messages::handle(c, input).map(|v| (v, None));
        };
        let before = input.bounds("before_id", 1, i64::MAX)?;
        let limit = input.limit(100, 200)?;
        let generation = self.state.lock().unwrap().generation;
        let record = c
            .prepare_cached(
                "SELECT project_id,created_at,message_revision FROM sessions WHERE id=?",
            )?
            .query_row([session], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        let Some((project, created, revision)) = record else {
            return crate::messages::handle(c, input).map(|v| (v, None));
        };
        let key = Key {
            session,
            project,
            created,
            revision,
            thread,
            before,
            limit,
            query: q.clone(),
        };
        let now = Instant::now();
        let hit = {
            let state = self.state.lock().unwrap();
            state
                .items
                .iter()
                .rev()
                .find(|item| {
                    item.key == key && now.duration_since(item.at) < Duration::from_secs(30)
                })
                .map(|item| item.value.clone())
        };
        if let Some(value) = hit {
            self.hits.fetch_add(1, Ordering::Relaxed);
            return Ok(((*value).clone(), None));
        }
        self.misses.fetch_add(1, Ordering::Relaxed);
        let value = crate::messages::handle(c, input)?;
        let ticket = value["items"]
            .as_array()
            .is_some_and(|items| items.len() <= MAX_RESULTS)
            .then_some(Ticket {
                generation,
                key,
                at: now,
            });
        Ok((value, ticket))
    }
    fn publish(&self, ticket: Ticket, value: V) {
        let mut state = self.state.lock().unwrap();
        let now = Instant::now();
        let ttl = Duration::from_secs(30);
        if ticket.generation != state.generation || now.duration_since(ticket.at) >= ttl {
            return;
        }
        state
            .items
            .retain(|item| item.key != ticket.key && now.duration_since(item.at) < ttl);
        if state.items.len() >= CAPACITY {
            state.items.pop_front();
        }
        state.items.push_back(Item {
            key: ticket.key,
            value: Arc::new(value),
            at: ticket.at,
        });
    }
    #[cfg(test)]
    fn search(&self, c: &Connection, input: &Input) -> Result {
        let (value, ticket) = self.lookup(c, input)?;
        if let Some(ticket) = ticket {
            self.publish(ticket, value.clone());
        }
        Ok(value)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    #[test]
    fn session_thread_cursor_revision_and_retirement() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(crate::store::BASE).unwrap();
        c.execute_batch(r#"INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
            VALUES(1,'active',0,'agent',0,'none',0),(2,'active',0,'agent',0,'none',0);
            INSERT INTO messages(id,session_id,sender_type,msg_type,content,token_usage,deleted)
            VALUES(7,1,'user','text','{"text":"first"}',0,0),(8,2,'user','text','{"text":"first"}',0,0)"#).unwrap();
        let cache = Cache::default();
        let mut i = Input {
            route: "/api/turns/sessions/{session_id}/messages/search",
            method: "GET".into(),
            ids: HashMap::from([("session_id".into(), "1".into())]),
            query: HashMap::from([("q".into(), "first".into())]),
            body: V::Null,
        };
        // 模拟 SQL 已经结束、响应仍未交还时断开，以及归档强刷发生在编码期间。
        let pending = cache.lookup(&c, &i).unwrap();
        assert!(pending.1.is_some());
        drop(pending);
        assert_eq!(cache.snapshot()["size"], 0);
        let (stale, ticket) = cache.lookup(&c, &i).unwrap();
        cache.clear();
        cache.publish(ticket.unwrap(), stale);
        assert_eq!(cache.snapshot()["size"], 0);
        let a = cache.search(&c, &i).unwrap();
        assert_eq!(a["items"][0]["id"], 7);
        assert_eq!(cache.search(&c, &i).unwrap(), a);
        assert_eq!(cache.snapshot()["hits"], 1);
        i.ids.insert("session_id".into(), "2".into());
        assert_eq!(cache.search(&c, &i).unwrap()["items"][0]["id"], 8);
        for (k, v) in [("thread_id", "4"), ("before_id", "8")] {
            i.query.insert(k.into(), v.into());
            assert_eq!(cache.search(&c, &i).unwrap()["items"], json!([]));
            i.query.remove(k);
        }
        c.execute_batch("UPDATE messages SET deleted=1 WHERE id=8; UPDATE sessions SET message_revision=1 WHERE id=2;").unwrap();
        assert_eq!(cache.search(&c, &i).unwrap()["items"], json!([]));
        cache.clear();
        assert_eq!(cache.snapshot()["size"], 0);
        assert!(!cache.snapshot().to_string().contains("first"));
    }
}
