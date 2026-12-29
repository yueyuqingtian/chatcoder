//! 房间快照与队列。仅房间频道可见流和提问；不向同号常规会话发送事件。
use crate::{prefix::id, roles, store::*, ws::{Hub, RoomSource}};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, oneshot, watch};
#[path="room_timeline.rs"]
pub(crate) mod timeline;

pub fn key() -> Result<String> {
    let mut bytes = [0u8; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| fail(500, "生成编号失败"))?;
    Ok(format!("{:032x}", u128::from_be_bytes(bytes)))
}
pub fn notify(hub: &Hub, rid: i64) {
    notify_from(hub, &hub.room_source(rid), rid);
}
fn notify_from(hub: &Hub, source: &RoomSource, rid: i64) {
    hub.notify_room_from(source, true, "rooms.changed", &json!({"room_id":rid}));
}
struct Content {
    value: V,
    last: Instant,
    response: Option<oneshot::Sender<Option<V>>>,
}
pub struct Active {
    pub rid: i64,
    pub row: i64,
    hub: Hub,
    source: RoomSource,
    view: Mutex<Content>,
    // plan-co2d-1 每个来源只记录已实际交付的连续前缀，不把私有回执装进高频快照。
    pub(crate) handoff_receipts: Mutex<HashMap<(i64,String,String,String),usize>>,
    cancel: watch::Sender<bool>,
}
impl Active {
    pub fn new(hub: Hub, rid: i64, mut value: V) -> Arc<Self> {
        let row = id(&value["id"]);
        value["rev"] = json!(value["rev"].as_u64().unwrap_or(0)+1);
        value["pending"] = V::Null;
        value["pending_list"] = json!([]);
        value["stopping"] = json!(false);
        Arc::new(Self {
            rid,
            row,
            source: hub.room_source(rid),
            hub,
            handoff_receipts:Mutex::new(HashMap::new()),
            view: Mutex::new(Content {
                value,
                last: Instant::now(),
                response: None,
            }),
            cancel: watch::channel(false).0,
        })
    }
    pub fn current(&self) -> V {
        self.view.lock().unwrap().value.clone()
    }
    pub fn running(&self) -> watch::Receiver<bool> {
        self.cancel.subscribe()
    }
    fn publish(&self, data: &mut Content, urgent: bool) {
        if !urgent && data.last.elapsed() < Duration::from_millis(80) {
            return;
        }
        data.last = Instant::now();
        let rev = id(&data.value["rev"]) + 1;
        data.value["rev"] = json!(rev);
        self.hub.notify_room_from(&self.source, false, "round.snapshot", &data.value);
        if urgent {
            notify_from(&self.hub, &self.source, self.rid)
        }
    }
    pub(crate) fn progress_marker(&self,slot:usize)->(usize,bool){
        let d=self.view.lock().unwrap();
        let j=&d.value["jobs"][slot];
        (j["text"].as_str().map_or(0,str::len)+j["thinking"].as_str().map_or(0,str::len)+crate::prefix::list(&j["tools"]).len()+crate::prefix::list(&j["timeline"]).len(),!d.value["pending"].is_null())
    }
    pub fn start(&self) {
        let mut d = self.view.lock().unwrap();
        if d.value["stopping"] == true || d.value["running"]!=true {
            return;
        }
        d.value["jobs"][0]["started"] = json!(roles::stamp());
        d.value["jobs"][0]["state"] = json!("running");
        d.value["jobs"][0]["stage"] = json!("生成中");
        self.publish(&mut d, true)
    }
    pub fn stop(&self) {
        let mut d = self.view.lock().unwrap();
        if d.value["running"] != true || d.value["stopping"] == true {
            return;
        }
        d.value["stopping"] = json!(true);
        d.value["pending"] = V::Null;
        d.value["pending_list"] = json!([]);
        d.response=None;
        self.cancel.send_replace(true);
        self.publish(&mut d, true)
    }
    pub(crate) fn quiesce_for_host_close(&self) {
        let mut d = self.view.lock().unwrap();
        if d.value["running"] != true {
            return;
        }
        let publish = d.value["stopping"] != true;
        d.value["stopping"] = json!(true);
        d.value["pending"] = V::Null;
        d.value["pending_list"] = json!([]);
        d.response = None;
        // This is only a live view change, not a user-stop signal or a database receipt.
        if publish {
            self.publish(&mut d, true);
        }
    }

    pub fn set_slot_state(&self, slot: usize, state: &str, stage: &str) {
        let mut d = self.view.lock().unwrap();
        if d.value["stopping"] == true || d.value["running"]!=true {
            return;
        }
        if d.value["jobs"][slot]["completed_seq"].is_number(){return;}
        timeline::start(&mut d.value,slot);
        if let Some(job) = d.value["jobs"].as_array_mut().and_then(|a| a.get_mut(slot)) {
            job["state"] = json!(state);
            job["stage"] = json!(stage);
            self.publish(&mut d, true);
        }
    }
    // plan-ui07-1 计划、步骤与流式正文在同一把锁内更新，防止快照回写覆盖另一成员的增量。
    pub(crate) fn progress(&self, update: impl FnOnce(&mut V)) {
        let mut d=self.view.lock().unwrap();
        update(&mut d.value);
        self.publish(&mut d,true);
    }
    pub(crate) fn reserve_sequence(&self)->i64{
        let mut d=self.view.lock().unwrap();
        timeline::next(&mut d.value)
    }
    pub(crate) fn slot_text(&self, slot:usize) -> String {
        self.view.lock().unwrap().value["jobs"][slot]["text"].as_str().unwrap_or_default().to_owned()
    }
    pub fn update(&self, event: &str, p: &V) {
        let mut d = self.view.lock().unwrap();
        if d.value["stopping"] == true || d.value["running"]!=true {
            return;
        }
        let slot = p["agent_id"].as_u64().unwrap_or(0) as usize;
        if !matches!(event,"token.delta"|"thinking.delta"|"token.snapshot"|"thinking.snapshot"|"tool.call"|"tool.result"){return;}
        if !d.value["jobs"][slot].is_object(){return;}
        if event=="tool.call" && !d.value["jobs"][slot]["timeline"].is_array() && d.value["jobs"][slot]["agent"]=="chatcoder"{
            d.value["jobs"][slot]["stage"]=json!("等待输入");
        }else{
            timeline::step(&mut d.value,slot,event,p);
        }
        self.publish(&mut d, false)
    }
    pub async fn ask(&self, questions: V) -> Result<Option<V>> {
        let (tx, rx) = oneshot::channel();
        {
            let mut d = self.view.lock().unwrap();
            if d.value["stopping"] == true || d.value["running"] != true {
                return Err(fail(409, "本轮已结束"));
            }
            let item = json!({"id":key()?,"agent":"chatcoder","label":"Main 需要向你确认几个问题",
        "detail":{"kind":"question","questions":questions,"tool":"ask_user_question","agent_name":"Main","is_subagent":false,"is_subsession":false}});
            d.value["pending_list"] = json!([item]);
            d.value["pending"] = item;
            d.response = Some(tx);
            self.publish(&mut d, true)
        }
        rx.await.map_err(|_| fail(409, "请求已过期"))
    }
    pub async fn ask_permission(&self, slot:usize, agent: &str, label: &str, detail: V) -> Result<bool> {
        let (tx, rx) = oneshot::channel();
        {
            let mut d = self.view.lock().unwrap();
            if d.value["stopping"] == true || d.value["running"] != true {
                return Ok(false);
            }
            let Some(job)=d.value["jobs"].get(slot)else{return Ok(false)};
            if d.response.is_some()||job["member_id"].is_string()&&job["access"]!="ask"{return Ok(false)}
            let item = json!({
                "id": key()?,
                "member_id":job["member_id"],"job_id":job["job_id"],"attempt":job["attempt"],"display_name":job["display_name"],
                "agent": agent,
                "label": label,
                "detail": detail,
            });
            d.value["pending_list"] = json!([item]);
            d.value["pending"] = item;
            d.response = Some(tx);
            self.publish(&mut d, true);
        }
        Ok(rx.await.ok().flatten().is_some())
    }
    pub(crate) fn is_team_v2(&self)->bool{self.view.lock().unwrap().value["plan"]["v2"]==true}
    pub(crate) fn is_local_relay(&self) -> bool {
        self.view.lock().unwrap().value["jobs"][0]["agent"] == "chatcoder"
    }

    pub(crate) fn answer_with_local_admission(
        &self,
        key: &str,
        approve: bool,
        answers: &V,
        admit: impl FnOnce() -> Result<()>,
    ) -> Result {
        let mut d = self.view.lock().unwrap();
        if d.value["pending"]["id"] != key {
            return Err(fail(409, "请求已处理或失效"));
        }
        let is_question = d.value["pending"]["detail"]["kind"] == "question";
        let value = if approve {
            if is_question {
                Some(
                    crate::approvals::canonical(
                        &d.value["pending"]["detail"]["questions"],
                        &json!({"answer":answers}),
                    )
                    .map_err(|m| fail(422, m))?,
                )
            } else {
                Some(json!({"approved": true}))
            }
        } else {
            None
        };
        // Under the original Active lock, validate the pending input first. In the
        // expired cases let the original take/send below retain its old error and consumption.
        if d.value["jobs"][0]["agent"] == "chatcoder"
            && d.response.as_ref().is_some_and(|tx| !tx.is_closed())
        {
            admit()?;
        }
        let tx = d.response.take().ok_or_else(|| fail(409, "请求已过期"))?;
        tx.send(value).map_err(|_| fail(409, "请求已过期"))?;
        d.value["pending"] = V::Null;
        d.value["pending_list"] = json!([]);
        self.publish(&mut d, true);
        Ok(json!(true))
    }
    pub fn set_context(&self, context: Option<&str>) {
        self.view.lock().unwrap().value["jobs"][0]["context_id"] = json!(context);
    }
    pub fn finish(&self, state: &str, error: Option<&str>) -> V {
        let mut d = self.view.lock().unwrap();
        d.response = None;
        d.value["pending"] = V::Null;
        d.value["pending_list"] = json!([]);
        d.value["running"] = json!(false);
        let job = &mut d.value["jobs"][0];
        job["stage"] = json!("");
        job["state"] = json!(state);
        job["ended"] = json!(roles::stamp());
        if let Some(reason) = error {
            job["error"] = json!(reason)
        }
        d.value["jobs"].clone()
    }
    pub fn final_event(&self) {
        self.publish(&mut self.view.lock().unwrap(), true)
    }
    pub fn status(&self, room: &mut V) {
        let d = self.view.lock().unwrap();
        room["running"] = d.value["running"].clone();
        room["waiting"] = json!(!d.value["pending"].is_null());
        let mut targets=Vec::new();
        let mut active=Vec::new();
        for job in crate::prefix::list(&d.value["jobs"]) {
            if !targets.contains(&job["agent"]) {targets.push(job["agent"].clone());}
            if job["state"]=="running"{
                active.push(json!({"agent":job["agent"],"member_id":job["member_id"],"tools":job["tools"].as_array().map_or(0,Vec::len),"stage":job["stage"]}));
            }
        }
        room["active_targets"]=d.value.get("targets").cloned().unwrap_or(V::Array(targets));
        room["active_mode"]=d.value["mode"].clone();
        room["active"]=V::Array(active);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn queue_total_is_atomic() {
        let pool = Pool::default();
        let hub = Hub::default();
        for i in 0..128 {
            pool.push(i, &hub, json!({"id":"x"})).unwrap();
        }
        assert!(pool.push(256, &hub, json!({"id":"y"})).is_err());
        assert!(pool.list(256).is_empty());
        assert_eq!(pool.state.lock().unwrap().waiting.len(), 128);
        assert!(pool.discard(4, &hub, "x").unwrap());
        pool.push(256, &hub, json!({"id":"y"})).unwrap();
    }
}
#[derive(Default)]
struct Inner {
    current: HashMap<i64, Arc<Active>>,
    waiting: HashMap<i64, Vec<V>>,
}
#[derive(Clone)]
pub struct Pool {
    slots: Arc<Semaphore>,
    gates: Arc<[tokio::sync::Mutex<()>; 16]>,
    state: Arc<Mutex<Inner>>,
}
impl Default for Pool {
    fn default() -> Self {
        Self {
            slots: Arc::new(Semaphore::new(24)),
            gates: Arc::new(Default::default()),
            state: Default::default(),
        }
    }
}
pub(crate) fn public_item(item:&V)->V{
    let mut value=item.clone();
    if let Some(obj)=value.as_object_mut(){obj.remove("frozen");}
    value
}
impl Pool {
    pub fn public_queue(&self,rid:i64)->Vec<V>{self.list(rid).iter().map(public_item).collect()}
    pub async fn guard(&self, rid: i64) -> tokio::sync::MutexGuard<'_, ()> {
        self.gates[(rid as usize) % 16].lock().await
    }
    pub fn slot(&self) -> Result<OwnedSemaphorePermit> {
        self.slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| fail(429, "运行中的协作轮次过多"))
    }
    pub fn get(&self, rid: i64) -> Option<Arc<Active>> {
        self.state.lock().unwrap().current.get(&rid).cloned()
    }
    pub fn launch(&self, active: Arc<Active>) {
        self.state
            .lock()
            .unwrap()
            .current
            .insert(active.rid, active);
    }
    pub fn remove(&self, rid: i64) {
        self.state.lock().unwrap().current.remove(&rid);
    }
    pub fn list(&self, rid: i64) -> Vec<V> {
        self.state
            .lock()
            .unwrap()
            .waiting
            .get(&rid)
            .cloned()
            .unwrap_or_default()
    }
    pub fn first(&self, rid: i64, flushing: bool) -> Option<V> {
        let inner = self.state.lock().unwrap();
        let queue = inner.waiting.get(&rid)?;
        queue
            .iter()
            .find(|v| v["flushing"] == true)
            .or_else(|| if flushing { None } else { queue.first() })
            .cloned()
    }
    pub fn change(
        &self,
        rid: i64,
        hub: &Hub,
        modify: impl FnOnce(&mut Vec<V>) -> Result<bool>,
    ) -> Result<bool> {
        let source = hub.room_source(rid);
        let mut inner = self.state.lock().unwrap();
        let count = inner.waiting.values().map(Vec::len).sum::<usize>();
        let bucket = inner.waiting.entry(rid).or_default();
        let n = bucket.len();
        let mut changed = modify(bucket);
        if bucket.len() > n && count + bucket.len() - n > 128 {
            bucket.truncate(n);
            changed = Err(fail(429, "协作排队总量已达上限"))
        }
        let event = matches!(changed, Ok(true)).then(|| json!({"room_id":rid,"items":bucket.iter().map(public_item).collect::<Vec<_>>()}));
        if bucket.is_empty() {
            inner.waiting.remove(&rid);
        }
        drop(inner);
        if let Some(data) = event {
            hub.notify_room_from(&source, false, "room.queue", &data);
            notify_from(hub, &source, rid)
        }
        changed
    }
    pub fn push(&self, rid: i64, hub: &Hub, item: V) -> Result {
        self.change(rid, hub, |q| {
            if q.len() >= 20 {
                return Err(fail(422, "排队消息最多保留 20 条，请等待发送或清理队列"));
            }
            q.push(item.clone());
            Ok(true)
        })?;
        Ok(json!({"queued":true,"item":public_item(&item),"queue":self.public_queue(rid)}))
    }
    pub fn discard(&self, rid: i64, hub: &Hub, key: &str) -> Result<bool> {
        self.change(rid, hub, |q| {
            let n = q.len();
            q.retain(|r| r["id"] != key);
            Ok(q.len() != n)
        })
    }
    pub fn show(&self, rid: Option<i64>, value: &mut V) {
        if let Some(rid) = rid {
            value["queue"] = V::Array(self.public_queue(rid));
            if let Some(active) = self.get(rid)
                && let Some(rounds) = value["rounds"].as_array_mut()
                && let Some(row) = rounds.iter_mut().find(|r| r["id"] == active.row)
            {
                *row = active.current()
            }
        } else if let Some(list) = value.as_array_mut() {
            for room in list {
                let rid = id(&room["id"]);
                let (waiting, active) = {
                    let entries = self.state.lock().unwrap();
                    (
                        entries.waiting.get(&rid).map_or(0, Vec::len),
                        entries.current.get(&rid).cloned(),
                    )
                };
                room["queued"] = json!(waiting);
                if let Some(active) = active {
                    active.status(room)
                }
            }
        }
    }
}
