//! plan-20261216-rust：每个频道独立序号、环形补偿和慢订阅者保护。
use crate::{
    App,
    session_life::{EntityKey, Phase, SessionBook, SessionLife},
    store::*,
};
use axum::{
    extract::{
        Path, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    response::Response,
};
use std::{
    collections::{HashMap, VecDeque},
    future::{Future, pending, poll_fn},
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::{Duration, Instant},
};
use tokio::sync::{broadcast, watch};

type Life = Option<Arc<SessionLife>>;
type LifeWatch = Option<watch::Receiver<Phase>>;

#[derive(Clone)]
struct Frame {
    seq: u64,
    raw: Arc<str>,
    life: Life,
}

#[derive(Default, Clone)]
pub struct Hub(Arc<Mutex<HashMap<String, Channel>>>, Option<SessionBook>, Option<(i64, Option<i64>)>);
struct Channel {
    tx: broadcast::Sender<Frame>,
    log: VecDeque<Frame>,
    seq: u64,
    size: usize,
    managed_session_cursor: bool,
    // Negotiated cursor identity, owned by this replay ring (not an authorization token).
    // Old clients neither initialize it nor receive a new wire field.
    cursor_generation: Option<String>,
    used: Instant,
    epoch: Arc<()>,
    life: Life,
}
impl Channel {
    fn new(key: &str, life: Life) -> Self {
        // plan-1223-subagent-pop-1：4 路并发子代理共享会话通道，容量从 1024 扩至 4096 避免广播滞后。
        let cap = if key.starts_with('r') && key != "rooms" { 8 } else { 4096 };
        // Keep only the last assigned number on the existing managed
        // session life. The replay ring and socket epoch can still be evicted.
        let managed_session_cursor = life.is_some() && key.starts_with('s');
        let seq = if managed_session_cursor { life.as_ref().unwrap().replay_high_water() } else { 0 };
        Self {
            tx: broadcast::channel(cap).0,
            log: VecDeque::new(),
            seq,
            size: 0,
            managed_session_cursor,
            cursor_generation: None,
            used: Instant::now(),
            epoch: Arc::new(()),
            life,
        }
    }
}
fn phase(life: Option<&SessionLife>) -> Phase {
    life.map_or(Phase::Live, SessionLife::phase)
}
fn same_life(a: &Life, b: &Life) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => Arc::ptr_eq(a, b),
        (None, None) => true,
        _ => false,
    }
}

/// The authorization scope of a subscription, not a client-provided room or
/// session number and not a reference to a channel recreated by bare name.
#[derive(Clone)]
pub(crate) struct SocketAuthority {
    key: String,
    epoch: Arc<()>,
    life: Life,
}
impl SocketAuthority {
    pub(crate) fn is_live(&self) -> bool {
        phase(self.life.as_deref()) == Phase::Live
    }

    pub(crate) fn with_live<T>(&self, effect: impl FnOnce() -> T) -> Option<T> {
        match &self.life {
            Some(life) => life.with_live(effect),
            None => Some(effect()),
        }
    }

    fn owns(&self, channel: &Channel) -> bool {
        Arc::ptr_eq(&self.epoch, &channel.epoch) && same_life(&self.life, &channel.life)
    }
}

/// Retains the original room source across an asynchronous round's updates.
pub(crate) struct RoomSource {
    rid: i64,
    life: Option<Life>,
}

impl Hub {
    pub(crate) fn with_sessions(book: SessionBook) -> Self {
        let channels = Arc::new(Mutex::new(HashMap::<String, Channel>::new()));
        let weak = Arc::downgrade(&channels);
        book.on_retire(move |entities| {
            let Some(channels) = weak.upgrade() else { return };
            let mut channels = channels.lock().unwrap();
            for entity in entities {
                let key = match entity {
                    EntityKey::Session(sid) => format!("s{sid}"),
                    EntityKey::Room(rid) => format!("r{rid}"),
                };
                if channels.get(&key).is_some_and(|ch| phase(ch.life.as_deref()) == Phase::Retired) {
                    channels.remove(&key);
                }
            }
        });
        Self(channels, Some(book), None)
    }

    /// plan-subagent-flow-1：绑定到指定子代理线程的轻量视图，共享通道池与会话生命周期，不污染主会话。
    pub(crate) fn for_thread(&self, thread_id: i64, turn_id: Option<i64>) -> Self {
        Self(self.0.clone(), self.1.clone(), Some((thread_id, turn_id)))
    }

    pub(crate) fn thread_scope(&self) -> Option<(i64, Option<i64>)> {
        self.2
    }

    fn tracked(&self) -> bool {
        self.1.as_ref().is_some_and(SessionBook::tracked)
    }

    // Outer None means no authority. Inner None is the explicitly legacy
    // profile, not permission to create an untracked live entity.
    fn source(&self, key: EntityKey) -> Option<Life> {
        let Some(book) = self.1.as_ref().filter(|book| book.tracked()) else {
            return Some(None);
        };
        let life = book.get(key)?;
        (life.phase() != Phase::Retired).then_some(Some(life))
    }

    pub(crate) fn room_source(&self, rid: i64) -> RoomSource {
        RoomSource { rid, life: self.source(EntityKey::Room(rid)) }
    }

    fn notify_at(&self, key: &str, channel_life: &Life, source: &Life, event: &str, payload: &V) {
        // Existing lossy notifications still do not allocate a channel and
        // still encode outside the lock. A queued frame carries its source.
        let Some(tx) = self.0.lock().unwrap().get(key)
            .filter(|ch| same_life(&ch.life, channel_life) && ch.tx.receiver_count() != 0)
            .filter(|_| phase(source.as_deref()) != Phase::Retired)
            .map(|ch| ch.tx.clone())
        else { return };
        let data = format!(r#"{{"event":{},"payload":{payload}}}"#, json!(event));
        let _ = tx.send(Frame {seq: 0, raw: Arc::from(data), life: source.clone()});
    }

    pub fn notify(&self, key: &str, event: &str, payload: &V) {
        if key == "rooms" && event == "rooms.changed" {
            if let Some(rid) = payload["room_id"].as_i64() {
                self.notify_room_from(&self.room_source(rid), true, event, payload);
            }
            return;
        }
        if key.starts_with('r') && key != "rooms" {
            if let Some(rid) = key[1..].parse::<i64>().ok() {
                let source = self.room_source(rid);
                if let Some(life) = &source.life {
                    self.notify_at(key, life, life, event, payload);
                }
                return;
            }
            if self.tracked() {
                return;
            }
        }
        self.notify_at(key, &None, &None, event, payload);
    }

    pub(crate) fn notify_room_from(
        &self, source: &RoomSource, index: bool, event: &str, payload: &V,
    ) {
        let Some(life) = &source.life else { return };
        if index {
            self.notify_at("rooms", &None, life, event, payload);
        } else {
            self.notify_at(&format!("r{}", source.rid), life, life, event, payload);
        }
    }

    /// Called only for an already committed room deletion. This existing
    /// collection invalidation is not a publication from the removed entity.
    pub(crate) fn notify_room_removed(&self, rid: i64) {
        self.notify_at("rooms", &None, &None, "rooms.changed",
            &json!({"room_id":rid,"deleted":true}));
    }

    pub fn forget(&self, ids: &std::collections::BTreeSet<i64>) {
        if self.tracked() {
            self.reap_retired();
            return;
        }
        self.0.lock().unwrap().retain(|key, _| {
            !key.strip_prefix('s')
                .and_then(|s| s.parse::<i64>().ok())
                .is_some_and(|sid| ids.contains(&sid))
        });
    }

    pub(crate) fn reap_retired(&self) {
        self.0.lock().unwrap().retain(|_, ch| phase(ch.life.as_deref()) != Phase::Retired);
    }

    /// plan-r0108-13：清理无活跃订阅者且空闲超过阈值的冷会话补偿通道，释放环形缓冲内存。
    pub(crate) fn evict_idle_channels(&self, max_idle: Duration) -> usize {
        let mut channels = self.0.lock().unwrap();
        let before = channels.len();
        channels.retain(|_, ch| ch.tx.receiver_count() > 0 || ch.used.elapsed() < max_idle);
        before.saturating_sub(channels.len())
    }

    /// plan-r0108-13：启动后台低频清理任务，每 60 秒淘汰空闲超过 5 分钟的无订阅者通道。
    pub(crate) fn start_idle_reaper(&self, supervisor: crate::supervisor::Supervisor) {
        let weak = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            const IDLE_TTL: Duration = Duration::from_secs(5 * 60);
            let mut ticker = tokio::time::interval(Duration::from_secs(60));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if supervisor.is_closing() {
                    break;
                }
                let Some(channels) = weak.upgrade() else {
                    break;
                };
                if let Ok(mut map) = channels.lock() {
                    map.retain(|_, ch| ch.tx.receiver_count() > 0 || ch.used.elapsed() < IDLE_TTL);
                }
            }
        });
    }

    pub fn snapshot(&self) -> V {
        let channels = self.0.lock().unwrap();
        let active: usize = channels.values().map(|ch| ch.tx.receiver_count()).sum();
        let senders=channels.values().filter(|ch|ch.tx.receiver_count()>0).map(|ch|json!({"connections":ch.tx.receiver_count(),"queued":ch.tx.len(),"replay_bytes":ch.size})).collect::<Vec<_>>();
        json!({"connections":active,"senders":senders})
    }

    fn channel<'a>(
        channels: &'a mut HashMap<String, Channel>, key: &str, life: &Life,
    ) -> Option<&'a mut Channel> {
        if phase(life.as_deref()) == Phase::Retired {
            return None;
        }
        if let Some(current) = channels.get(key)
            && !same_life(&current.life, life)
        {
            if phase(current.life.as_deref()) != Phase::Retired {
                return None;
            }
            channels.remove(key);
        }
        if channels.len() >= 8 {
            const IDLE_TTL: Duration = Duration::from_secs(5 * 60);
            channels.retain(|k, c| k == key || c.tx.receiver_count() > 0 || c.used.elapsed() < IDLE_TTL);
        }
        if channels.len() >= 64 && !channels.contains_key(key)
            && let Some(cold) = channels.iter()
                .filter(|(_, c)| c.tx.receiver_count() == 0)
                .min_by_key(|(_, c)| c.used).map(|(k, _)| k.clone())
        {
            channels.remove(&cold);
        }
        let ch = channels.entry(key.to_owned()).or_insert_with(|| Channel::new(key, life.clone()));
        ch.used = Instant::now();
        Some(ch)
    }

    fn subscribe(&self, key: String, entity: Option<EntityKey>)
        -> Result<(SocketAuthority, broadcast::Receiver<Frame>)>
    {
        let life = match entity {
            Some(entity) => self.source(entity).ok_or_else(|| fail(404, "订阅对象不存在"))?,
            None => None,
        };
        let attach = || {
            let mut channels = self.0.lock().unwrap();
            let ch = Self::channel(&mut channels, &key, &life)
                .ok_or_else(|| fail(404, "订阅对象不存在"))?;
            let scope = SocketAuthority {key: key.clone(), epoch: ch.epoch.clone(), life: life.clone()};
            Ok((scope, ch.tx.subscribe()))
        };
        match &life {
            Some(life) => life.with_live(attach).unwrap_or_else(|| Err(fail(404, "订阅对象不存在"))),
            None => attach(),
        }
    }

    fn emit(ch: &mut Channel, sid: i64, ev: &str, mut payload: V) -> Option<Frame> {
        if !payload.is_object() {
            return None;
        }
        payload["session_id"] = V::from(sid);
        if ev == "turn.rolled_back" {
            ch.size = 0;
            ch.log.clear();
        }
        let mut event = json!({"event":ev,"payload":payload});
        let durable = !matches!(ev, "token.delta" | "thinking.delta" | "approval.explain.delta");
        let seq = if durable {
            ch.seq += 1;
            if ch.managed_session_cursor {
                ch.life.as_ref().unwrap().remember_replay_seq(ch.seq);
            }
            event["seq"] = V::from(ch.seq);
            ch.seq
        } else { 0 };
        let frame = Frame {seq, raw: Arc::from(event.to_string()), life: ch.life.clone()};
        if durable {
            ch.size += frame.raw.len();
            ch.log.push_back(frame.clone());
            while (ch.log.len() > 500 || ch.size > 1024 * 1024) && ch.log.len() > 1 {
                if let Some(old) = ch.log.pop_front() {
                    ch.size -= old.raw.len();
                }
            }
        }
        let _ = ch.tx.send(frame.clone());
        Some(frame)
    }

    #[cfg(test)]
    pub(crate) fn test_events(&self, sid: i64) -> Vec<V> {
        let channels = self.0.lock().unwrap();
        channels
            .get(&format!("s{sid}"))
            .map(|ch| {
                ch.log
                    .iter()
                    .filter_map(|f| serde_json::from_str::<V>(&f.raw).ok())
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn publish(&self, sid: i64, ev: &str, payload: V) {
        if !payload.is_object() {
            return;
        }
        let Some(life) = self.source(EntityKey::Session(sid)) else { return };
        let mut channels = self.0.lock().unwrap();
        let Some(ch) = Self::channel(&mut channels, &format!("s{sid}"), &life) else {return};
        let Some(frame) = Self::emit(ch, sid, ev, payload) else { return };
        Self::mirror(&mut channels, ev, frame);
    }

    // This write receipt never reacquires a numeric session's new life, uses a
    // legacy source, or fans out onto global. Source matching precedes Life→Hub.
    pub(crate) fn publish_profile_change(&self, sid:i64, life:Arc<SessionLife>, payload:V) {
        self.publish_session_receipt(sid,life,"config.changed",payload);
    }

    pub(crate) fn publish_goal_change(&self, sid:i64, life:Arc<SessionLife>, payload:V) {
        self.publish_session_receipt(sid,life,"goal.updated",payload);
    }

    #[cfg(feature="concentrated-session-stop-preview")]
    pub(crate) fn publish_bound(&self,sid:i64,life:&Arc<SessionLife>,event:&str,payload:V){
        if !self.source(EntityKey::Session(sid)).flatten().is_some_and(|s|Arc::ptr_eq(&s,life)){return}
        let _=life.with_live(||{
            let mut channels=self.0.lock().unwrap();
            let Some(ch)=Self::channel(&mut channels,&format!("s{sid}"),&Some(life.clone())) else{return};
            if let Some(frame)=Self::emit(ch,sid,event,payload){Self::mirror(&mut channels,event,frame);}
        });
    }

    #[cfg(all(test,feature="concentrated-session-stop-preview"))]
    pub(crate) fn qa_background_wakes(&self,sid:i64)->usize{
        let channels=self.0.lock().unwrap();
        channels.get(&format!("s{sid}")).map_or(0,|ch|ch.log.iter().filter(|f|
            serde_json::from_str::<V>(&f.raw).ok().is_some_and(|v|v["event"]=="subagent.wakeup")).count())
    }

    fn publish_session_receipt(&self, sid:i64, life:Arc<SessionLife>, event:&str, payload:V) {
        if !self.source(EntityKey::Session(sid)).flatten().is_some_and(|s| Arc::ptr_eq(&s,&life)) {
            return;
        }
        let _=life.with_live(|| {
            let mut channels=self.0.lock().unwrap();
            let bound=Some(life.clone());
            if let Some(ch)=Self::channel(&mut channels,&format!("s{sid}"),&bound) {
                let _=Self::emit(ch,sid,event,payload);
            }
        });
    }

    fn mirror(channels: &mut HashMap<String, Channel>, ev: &str, frame: Frame) {
        if matches!(
            ev, "session.updated" | "session.completed" | "session.failed" | "turn.started" | "turn.updated"
                | "turn.completed" | "turn.failed" | "turn.interrupted" | "turn.cancelled" | "message.created" | "approval.request"
                | "approval.response" | "tool.call" | "tool.result" | "todo.updated"
                | "workflow.run.updated" | "file.change" | "usage.update"
                | "subagent.pending" | "subagent.wakeup" | "session.wakeup" | "workflow.wakeup"
                | "desktop.overlay"
        ) && phase(frame.life.as_deref()) != Phase::Retired
            && let Some(global) = Self::channel(channels, "global", &None)
        {
            let _ = global.tx.send(Frame {seq: 0, ..frame});
        }
    }

    // Caller holds the exact Life short gate (if tracked). This helper only
    // takes Hub; it never observes Book or acquires any life gate. The caller
    // may already hold the approval queue; no Hub -> Approval path exists.
    fn bound_effect<T>(
        &self, scope: &SocketAuthority, sid: i64, ev: &str, payload: V,
        effect: impl FnOnce(&mut dyn FnMut()) -> T,
    ) -> Option<T> {
        let mut channels = self.0.lock().unwrap();
        if !channels.get(&scope.key).is_some_and(|ch| scope.owns(ch)) {
            return None;
        }
        let mut payload = Some(payload);
        let mut publish = || {
            let Some(data) = payload.take() else {return};
            let Some(ch) = channels.get_mut(&scope.key) else {return};
            ch.used = Instant::now();
            if let Some(frame) = Self::emit(ch, sid, ev, data) {
                Self::mirror(&mut channels, ev, frame);
            }
        };
        Some(effect(&mut publish))
    }

    pub(crate) fn approve_bound<T>(
        &self, scope: &SocketAuthority, sid: i64, payload: V,
        resolve: impl FnOnce(&mut dyn FnMut()) -> T,
    ) -> Option<T> {
        self.bound_effect(scope, sid, "approval.response", payload, resolve)
    }

    fn publish_terminal(&self, scope: &SocketAuthority, sid: i64, payload: V) {
        let _ = scope.with_live(|| {
            self.bound_effect(scope, sid, "terminal.input", payload, |publish| publish())
        });
    }

    #[cfg(test)]
    fn sync(&self, scope: &SocketAuthority, last: u64) -> Option<(Vec<Frame>, u64, V)> {
        self.sync_cursor(scope, Some(last), None)
    }

    fn sync_cursor(&self, scope: &SocketAuthority, requested: Option<u64>, cursor: Option<&V>)
        -> Option<(Vec<Frame>, u64, V)> {
        let last = requested.unwrap_or(0);
        let mut channels = self.0.lock().unwrap();
        let ch = channels.get_mut(&scope.key).filter(|ch| scope.owns(ch))?;
        if phase(scope.life.as_deref()) == Phase::Retired {
            return None;
        }
        ch.used = Instant::now();
        let gap = ch.log.front().map_or(
            ch.managed_session_cursor && last < ch.seq,
            |frame| last < frame.seq.saturating_sub(1),
        );
        let negotiated = cursor.is_some();
        let reset = if let Some(cursor) = cursor {
            if ch.cursor_generation.is_none() {
                use ring::rand::{SecureRandom, SystemRandom};
                let mut bytes = [0u8; 16];
                if SystemRandom::new().fill(&mut bytes).is_ok() {
                    ch.cursor_generation = Some(bytes.iter().map(|b| format!("{b:02x}")).collect());
                }
            }
            // Null (first handshake), malformed cursor, unavailable entropy, new ring,
            // missing/malformed sequence, or a replay gap all require REST reconciliation.
            requested.is_none() || !cursor.as_str().zip(ch.cursor_generation.as_deref())
                .is_some_and(|(seen, current)| seen == current) || last > ch.seq || gap
        } else {
            last > 0 && (last > ch.seq || gap)
        };
        let events = if negotiated && reset { Vec::new() } else {
            ch.log.iter().filter(|frame| frame.seq > last).cloned().collect::<Vec<_>>()
        };
        let mut end = json!({"event":"sync.response","seq":0,"payload":{"count":events.len(),
            "last_seq":last,"current_seq":ch.seq,"reset_required":reset}});
        if negotiated {
            end["payload"]["cursor_generation"] = json!(&ch.cursor_generation);
        }
        Some((events, ch.seq, end))
    }
}

async fn life_changed(rx: &mut LifeWatch) -> bool {
    match rx {
        Some(rx) => rx.changed().await.is_ok(),
        None => pending::<bool>().await,
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum SendResult { Sent, Skip, Close }

fn retired_frame(entered_sink: bool) -> SendResult {
    // Dropping a pending send is not a retraction. The next send/read could
    // flush already-buffered bytes, so do not reuse that shared transport.
    if entered_sink { SendResult::Close } else { SendResult::Skip }
}

// Read and write transport may each touch the socket sink. Gate one
// actual nonblocking poll, never an await, with the exact originating life.
enum LifePoll<T> {
    Transport(Poll<T>),
    Waiting,
    Retired,
}

fn poll_with_life<T>(
    life: Option<&SessionLife>,
    cx: &mut Context<'_>,
    poll: impl FnOnce(&mut Context<'_>) -> Poll<T>,
) -> LifePoll<T> {
    let Some(life) = life else { return LifePoll::Transport(poll(cx)) };
    if let Some(result) = life.with_live(|| poll(cx)) {
        return LifePoll::Transport(result);
    }
    match life.phase() {
        Phase::Retired => LifePoll::Retired,
        Phase::Quiesce => LifePoll::Waiting,
        Phase::Live => {
            // A rollback can win between gate rejection and this read. In
            // addition to the watch wake, request a poll of the same future.
            cx.waker().wake_by_ref();
            LifePoll::Waiting
        }
    }
}

fn transport_life<'a>(
    owner: Option<&'a SessionLife>, source: Option<&'a SessionLife>,
) -> std::result::Result<Option<&'a SessionLife>, ()> {
    match (owner, source) {
        (Some(owner), Some(source)) if !std::ptr::eq(owner, source) => Err(()),
        _ => Ok(owner.or(source)),
    }
}

async fn send(
    socket: &mut WebSocket,
    supervisor: &crate::supervisor::Supervisor,
    closing: &mut watch::Receiver<bool>,
    bound: &SocketAuthority,
    source: Option<&SessionLife>,
    raw: &str,
) -> SendResult {
    let owner = bound.life.as_deref();
    // A dedicated socket's source and owner must be the same entity. A
    // shared socket has no owner, so only this frame's exact source is gated.
    let Ok(life) = transport_life(owner, source) else { return SendResult::Close };
    let mut wake = life.map(SessionLife::subscribe);
    let timer = tokio::time::sleep(Duration::from_secs(4));
    tokio::pin!(timer);
    let transport = socket.send(Message::Text(raw.into()));
    tokio::pin!(transport);
    let mut entered = false;
    loop {
        if supervisor.is_closing() || *closing.borrow() {
            return SendResult::Close;
        }
        if phase(life) == Phase::Retired {
            return if owner.is_some() { SendResult::Close } else { retired_frame(entered) };
        }
        let guarded = poll_fn(|cx| {
            let result = poll_with_life(life, cx, |cx| {
                if supervisor.is_closing() {
                    return Poll::Ready(SendResult::Close);
                }
                entered = true;
                transport.as_mut().poll(cx).map(|res| if res.is_ok() {SendResult::Sent} else {SendResult::Close})
            });
            match result {
                LifePoll::Transport(result) => result,
                LifePoll::Waiting => Poll::Pending,
                LifePoll::Retired => Poll::Ready(if owner.is_some() {
                    SendResult::Close
                } else {
                    retired_frame(entered)
                }),
            }
        });
        tokio::select! {
            biased;
            _ = closing.changed() => return SendResult::Close,
            _ = &mut timer => return SendResult::Close,
            changed = life_changed(&mut wake) => if !changed {return SendResult::Close},
            result = guarded => return result,
        }
    }
}

async fn send_local(
    socket: &mut WebSocket, supervisor: &crate::supervisor::Supervisor,
    closing: &mut watch::Receiver<bool>, scope: &SocketAuthority, raw: &str,
) -> bool {
    send(socket, supervisor, closing, scope, None, raw).await == SendResult::Sent
}

include!("ws_serve.rs");

pub async fn upgrade(
    State(app): State<App>,
    Path(ids): Path<HashMap<String, String>>,
    route: axum::extract::MatchedPath,
    axum::extract::Query(query): axum::extract::Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Result<Response> {
    let sid = ids.get("session_id").map(|s| s.parse::<i64>()).transpose()
        .map_err(|_| fail(422, "会话编号无效"))?;
    let (key, entity) = if let Some(sid) = sid {
        (format!("s{sid}"), Some(EntityKey::Session(sid)))
    } else if let Some(raw) = ids.get("room_id") {
        match raw.parse::<i64>() {
            Ok(rid) if app.hub.tracked() => (format!("r{rid}"), Some(EntityKey::Room(rid))),
            Ok(rid) => (format!("r{raw}"), Some(EntityKey::Room(rid))),
            Err(_) if app.hub.tracked() => return Err(fail(422, "房间编号无效")),
            Err(_) => (format!("r{raw}"), None),
        }
    } else if route.as_str() == "/ws/global" {
        ("global".into(), None)
    } else {
        ("rooms".into(), None)
    };
    // Subscribe before returning 101, while retaining the same channel epoch.
    let lease = app.supervisor.stream()?;
    let (scope, rx) = app.hub.subscribe(key, entity)?;
    let observation = crate::rooms::open_receipt::socket(&app, entity, &query, scope.life.clone()).await?;
    if let Some(proof) = &observation { proof.verify_current(&app)?; }
    Ok(ws.max_message_size(1024 * 1024).on_upgrade(move |socket| async move {
        let _lease = lease;
        if let Some(proof) = observation {
            serve_room_observation(socket, app, scope, rx, proof).await;
        } else {
            serve(socket, app, scope, sid, rx).await;
        }
    }))
}
struct PendingStop {
    generation: Arc<()>,
    sender: tokio::sync::oneshot::Sender<()>,
}
type Pending = HashMap<(i64, i64), PendingStop>;

/// Identifies one live sender, not a turn number that could be resumed.
pub(super) struct StopTicket {
    key: (i64, i64),
    generation: Arc<()>,
}

#[derive(Default, Clone)]
pub struct Jobs(Arc<Mutex<Pending>>);
impl Jobs {
    pub fn stop_all(&self) {
        let jobs = std::mem::take(&mut *self.0.lock().unwrap());
        for (_, job) in jobs { let _ = job.sender.send(()); }
    }
    pub fn begin(&self, sid: i64, tid: i64) -> tokio::sync::oneshot::Receiver<()> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.0.lock().unwrap().insert((sid, tid), PendingStop {
            generation: Arc::new(()),
            sender: tx,
        });
        rx
    }
    pub fn finish(&self, sid: i64, tid: i64) {
        self.0.lock().unwrap().remove(&(sid, tid));
    }
    pub fn session(&self, sid: i64) -> Vec<i64> {
        self.0
            .lock()
            .unwrap()
            .keys()
            .filter_map(|&(s, t)| (s == sid).then_some(t))
            .collect()
    }
    pub(super) fn session_stop_tickets(&self, sid: i64) -> Vec<(i64, StopTicket)> {
        let jobs = self.0.lock().unwrap();
        let mut counts = HashMap::new();
        for &(_, tid) in jobs.keys() {
            *counts.entry(tid).or_insert(0usize) += 1;
        }
        jobs.iter().filter_map(|(&key, live)| {
            (key.0 == sid && counts.get(&key.1) == Some(&1) && !live.sender.is_closed())
                .then(|| (key.1, StopTicket { key, generation: live.generation.clone() }))
        }).collect()
    }
    pub fn stop(&self, sid: i64, id: i64) -> bool {
        self.0
            .lock()
            .unwrap()
            .remove(&(sid, id))
            .is_some_and(|x| {
                #[cfg(windows)]
                crate::desktop_info::cancel::interrupt(sid,id);
                x.sender.send(()).is_ok()
            })
    }
    fn unique(jobs: &Pending, tid: i64) -> Option<((i64, i64), &PendingStop)> {
        let mut matches = jobs.iter().filter(|(key, _)| key.1 == tid);
        let (&key, live) = matches.next()?;
        matches.next().is_none().then_some((key, live))
    }
    fn current(jobs: &Pending, ticket: &StopTicket) -> bool {
        Self::unique(jobs, ticket.key.1).is_some_and(|(key, live)| {
            key == ticket.key
                && Arc::ptr_eq(&live.generation, &ticket.generation)
                && !live.sender.is_closed()
        })
    }
    pub(super) fn capture_stop(&self, sid: Option<i64>, tid: i64) -> (Option<StopTicket>, bool) {
        let jobs = self.0.lock().unwrap();
        let Some((key, live)) = Self::unique(&jobs, tid) else {
            // Only a clean absence at ingress is eligible for the legacy HTTP
            // fence. A conflicting or dead sender may not masquerade as absent.
            return (None, sid.is_none() && !Self::registered(&jobs, tid));
        };
        if sid.is_some_and(|expected| expected != key.0) || live.sender.is_closed() {
            return (None, false);
        }
        (Some(StopTicket { key, generation: live.generation.clone() }), false)
    }
    fn registered(jobs: &Pending, tid: i64) -> bool {
        jobs.keys().any(|key| key.1 == tid)
    }
    pub(super) fn has_registration(&self, tid: i64) -> bool {
        Self::registered(&self.0.lock().unwrap(), tid)
    }
    #[cfg(test)]
    pub(super) fn ticket(&self, sid: Option<i64>, tid: i64) -> Option<StopTicket> {
        self.capture_stop(sid, tid).0
    }
    pub(super) fn matches_exact(&self, ticket: &StopTicket, sid: i64, tid: i64) -> bool {
        ticket.key == (sid, tid) && Self::current(&self.0.lock().unwrap(), ticket)
    }
    #[cfg(feature="concentrated-session-stop-preview")]
    fn all_tickets(pending:&Pending,sid:i64,tickets:&[(i64,StopTicket)]) -> bool {
        tickets.windows(2).all(|w|w[0].0<w[1].0)
            && tickets.iter().all(|(id,t)| t.key==(sid,*id) && Self::current(pending,t))
            && pending.keys().filter(|(s,_)|*s==sid).count()==tickets.len()
    }
    #[cfg(feature="concentrated-session-stop-preview")]
    pub(crate) fn exact_session_current(&self,sid:i64,tickets:&[(i64,StopTicket)])->bool {
        self.0.lock().is_ok_and(|p|Self::all_tickets(&p,sid,tickets))
    }
    #[cfg(feature="concentrated-session-stop-preview")]
    pub(crate) fn exact_confirmed_delivery(&self,sid:i64,tickets:&[(i64,StopTicket)])->Option<usize> {
        let selected={
            let mut p=self.0.lock().ok()?;
            if !Self::all_tickets(&p,sid,tickets){return None;}
            tickets.iter().filter_map(|(id,_)|p.remove(&(sid,*id))).collect::<Vec<_>>()
        };
        #[cfg(windows)]
        for (tid,_) in tickets {crate::desktop_info::cancel::interrupt(sid,*tid);}
        Some(selected.into_iter().map(|p|usize::from(p.sender.send(()).is_ok())).sum())
    }
    pub(super) fn stop_exact(&self, ticket: StopTicket) -> bool {
        let job = {
            let mut jobs = self.0.lock().unwrap();
            if !Self::current(&jobs, &ticket) {
                return false;
            }
            jobs.remove(&ticket.key)
        };
        job.is_some_and(|live| {
            #[cfg(windows)]
            crate::desktop_info::cancel::interrupt(ticket.key.0,ticket.key.1);
            live.sender.send(()).is_ok()
        })
    }
}
include!("ws_tests.rs");
