//! 本机 Chat Completions 的结构化提问。白名单唯一一项只与用户对话；不调用 shell、文件或未经审核的工具。
use crate::{
    App,
    store::*,
    supervisor::Supervisor,
    wire::{Feed, Reply, SendEnd, Transport},
};
use std::time::{Duration, Instant};
use tokio::sync::{OwnedSemaphorePermit, watch};
const NAME: &str = "ask_user_question";
pub(crate) fn take_media(answer:&mut V)->Vec<V>{
    match answer.as_object_mut().and_then(|o|o.remove("_question_media")){
        Some(V::Array(parts))=>parts,_=>Vec::new()
    }
}
const MAX_REQUESTS: usize = 4;
pub fn schema() -> V {
    json!({"type":"function","function":{"name":NAME,"description":"需要用户决定时，用结构化题目逐题收集答案。选项放进 options，不能只把编号选项写进题干；multiple 表示多选，allow_custom 可补写，开放题使用空 options。不要索取账号、密钥或敏感信息。",
 "parameters":{"type":"object","required":["questions"],"properties":{"questions":{"type":"array","minItems":1,
 "maxItems":8,"items":{"type":"object","required":["question"],"properties":{"question":{"type":"string"},
 "options":{"type":"array","maxItems":64,"description":"可点击选项，每个选项是一条独立完整的字符串；开放题可为空。","items":{"type":"string"}},"multiple":{"type":"boolean"},"allow_custom":{"type":"boolean"}}}}}}}})
}
fn invalid() -> Fault {
    fail(409, "本机仅支持单项有效的结构化提问")
}
#[derive(Default)]
pub struct Attempt {
    id: String,
    name: String,
    args: String,
    pub ready: bool,
}
impl Attempt {
    pub fn append(&mut self, changes: &V) -> Result<()> {
        let [entry] = changes.as_array().ok_or_else(invalid)?.as_slice() else {
            return Err(invalid());
        };
        if self.ready
            || (!entry["index"].is_null() && entry["index"] != 0)
            || (!entry["type"].is_null() && entry["type"] != "function")
        {
            return Err(invalid());
        }
        let func = &entry["function"];
        if let Some(id) = entry["id"].as_str() {
            if id.is_empty()
                || id.len() > 128
                || !id
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
                || (!self.id.is_empty() && self.id != id)
            {
                return Err(invalid());
            }
            self.id = id.to_string()
        }
        if let Some(n) = func["name"].as_str() {
            self.name.push_str(n)
        }
        if let Some(arg) = func["arguments"].as_str() {
            self.args.push_str(arg)
        }
        if self.args.len() > 32768 || !NAME.starts_with(&self.name) {
            return Err(invalid());
        }
        Ok(())
    }
    pub fn pending(&self) -> bool {
        !self.id.is_empty() || !self.name.is_empty() || !self.args.is_empty()
    }
    fn parse(&self) -> Result<Vec<V>> {
        if !self.ready || self.id.is_empty() || self.name != NAME {
            return Err(invalid());
        }
        let args: V = serde_json::from_str(&self.args).map_err(|_| invalid())?;
        normalize_args(&args)
    }
}
pub(crate) fn normalize_args(args: &V) -> Result<Vec<V>> {
    let list = args["questions"].as_array().filter(|a| (1..=8).contains(&a.len()))
        .ok_or_else(|| fail(409, "提问内容必须包含 1–8 项有效问题"))?;
    list.iter().map(normalize).collect()
}
fn flag(q: &V, keys: &[&str], fallback: bool) -> bool {
    let Some(value) = keys.iter().find_map(|key| q.get(*key)) else {
        return fallback;
    };
    match value {
        V::Bool(b) => *b,
        V::Number(n) => n.as_f64().is_some_and(|v| v != 0.0),
        V::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "1" | "yes" | "y" | "on" | "true" => true,
            "0" | "no" | "n" | "off" | "false" | "" | "none" | "null" => false,
            _ => fallback,
        },
        _ => fallback,
    }
}
fn normalize(q: &V) -> Result {
    let question = q["question"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() < 4096)
        .ok_or_else(invalid)?;
    let mut options = vec![];
    if let Some(list) = ["options", "choices", "answer_options", "answers"]
        .iter()
        .filter_map(|k| q[*k].as_array())
        .find(|a| !a.is_empty())
    {
        if list.len() > 64 {
            return Err(invalid());
        }
        for item in list {
            let label = item
                .as_str()
                .or_else(|| {
                    ["label", "text", "title", "value", "name"]
                        .iter()
                        .find_map(|k| item[*k].as_str().map(str::trim).filter(|v| !v.is_empty()))
                })
                .map(str::trim)
                .filter(|v| !v.is_empty() && v.len() < 1024)
                .ok_or_else(invalid)?;
            let description = ["description", "desc", "detail", "hint"].iter()
                .find_map(|k| item[*k].as_str().map(str::trim).filter(|s| !s.is_empty()));
            let display = match description {
                Some(desc) if desc != label => format!("{label} — {desc}"),
                _ => label.to_owned(),
            };
            if display.len() >= 4096 { return Err(invalid()); }
            if !options.contains(&display) { options.push(display); }
        }
    }
    let multiple = flag(
        q,
        &["multiple", "multiSelect", "multi_select", "multi", "multipleChoice"],
        false,
    );
    let custom = options.is_empty() || flag(q, &["allow_custom", "allowCustom"], true);
    Ok(json!({"question":question,"options":options,"multiple":multiple,"allow_custom":custom}))
}
pub struct Note {
    pub kind: &'static str,
    pub body: V,
}
#[derive(Default)]
pub struct Dialogue {
    pub notes: Vec<Note>,
    pub attempt: Attempt,
    pub used: usize,
    pub enabled: bool,
    prior_usage: V,
    waiting: Option<String>,
}
impl Dialogue {
    fn add(&mut self, kind: &'static str, body: V) {
        self.notes.push(Note { kind, body })
    }
    fn end(&mut self, feed: &Feed, tid: i64, ok: bool, out: &str, ms: u64) {
        let Some(key) = self.waiting.take() else {
            return;
        };
        self.add(
            "tool_result",
            json!({"tool":NAME,"call_key":key,"agent_name":"Main","ok":ok,
     "error":if ok{""}else{out},"output":if ok{out}else{""},"duration_ms":ms}),
        );
        feed.emit(
            "tool.result",
            json!({"agent_id":feed.agent,"turn_id":tid,"call_key":key,
       "tool":NAME,"ok":ok,"duration_ms":ms,"output_preview":if ok{"已收到用户回答"}else{out}}),
        );
    }
    pub fn finalize(&mut self, feed: &Feed, tid: i64, usage: &mut V) {
        self.end(feed, tid, false, "提问已取消", 0);
        if self.prior_usage.is_object() {
            *usage = merge_usage(&self.prior_usage, usage)
        }
    }
}
fn merge_usage(a: &V, b: &V) -> V {
    let num = |src: &V, key: &str| {
        src.pointer(key)
            .and_then(V::as_i64)
            .unwrap_or_default()
            .clamp(0, i32::MAX as i64)
    };
    let sum = |key: &str| num(a, key) + num(b, key);
    let cache = |v: &V| {
        num(v, "/prompt_tokens_details/cached_tokens").max(num(v, "/prompt_cache_hit_tokens"))
    };
    if !a.is_object() && !b.is_object() {
        return V::Null;
    }
    json!({"prompt_tokens":sum("/prompt_tokens"),"completion_tokens":sum("/completion_tokens"),
  "prompt_tokens_details":{"cached_tokens":cache(a)+cache(b)},
  "completion_tokens_details":{"reasoning_tokens":sum("/completion_tokens_details/reasoning_tokens")}})
}
pub(crate) enum DriveEnd {
    Complete,
    HostClosing,
}

#[derive(Clone, Copy)]
struct GenerationAdmission<'a> {
    host: &'a Supervisor,
    seal: &'a watch::Receiver<bool>,
}

impl GenerationAdmission<'_> {
    fn is_closing(self) -> bool {
        // The host closes first; the generation seal also covers late worker attachment.
        // This borrows only for the read, never over an await.
        self.host.is_closing() || *self.seal.borrow()
    }
}

enum PhaseGate<'a> {
    Generation {
        admission: GenerationAdmission<'a>,
        provider_polled: &'a mut bool,
    },
    Relay(&'a Supervisor),
}

impl PhaseGate<'_> {
    fn is_closing(&self) -> bool {
        match self {
            Self::Generation { admission, .. } => admission.is_closing(),
            Self::Relay(host) => host.is_closing(),
        }
    }

    fn generation_is_closing(&self) -> bool {
        matches!(self, Self::Generation { .. }) && self.is_closing()
    }
}

pub(crate) async fn drive(
    app: &App,
    wire: &Transport,
    request: V,
    reply: &mut Reply,
    feed: &Feed,
    tid: i64,
    permit: OwnedSemaphorePermit,
    seal: &watch::Receiver<bool>,
    provider_polled: &mut bool,
) -> Result<DriveEnd> {
    let gate = PhaseGate::Generation {
        admission: GenerationAdmission { host: &app.supervisor, seal },
        provider_polled,
    };
    drive_phases(app, wire, request, reply, feed, tid, permit, gate).await
}

pub(crate) async fn drive_relay(
    app: &App,
    wire: &Transport,
    request: V,
    reply: &mut Reply,
    feed: &Feed,
    tid: i64,
    permit: OwnedSemaphorePermit,
) -> Result<DriveEnd> {
    drive_phases(app, wire, request, reply, feed, tid, permit, PhaseGate::Relay(&app.supervisor)).await
}

async fn drive_phases(
    app: &App,
    wire: &Transport,
    mut request: V,
    reply: &mut Reply,
    feed: &Feed,
    tid: i64,
    mut permit: OwnedSemaphorePermit,
    mut gate: PhaseGate<'_>,
) -> Result<DriveEnd> {
    let sid = feed.session;
    let mut ids = Vec::new();
    loop {
        if gate.generation_is_closing() {
            return Ok(DriveEnd::HostClosing);
        }
        reply.dialogue.enabled = request["tools"].is_array() && ids.len() < MAX_REQUESTS;
        if !reply.dialogue.enabled {
            request.as_object_mut().unwrap().remove("tools");
            request
                .as_object_mut()
                .unwrap()
                .remove("parallel_tool_calls");
        }
        if feed.room.is_none() {
            if gate.generation_is_closing() {
                return Ok(DriveEnd::HostClosing);
            }
            // The trace describes the prepared request, not dispatch or delivery.
            crate::wire_trace::record(sid, tid, &request, reply.protocol());
        }
        // A response to a question can advance to this send in the same poll.
        // The worker's outer select alone cannot authorize each actual send.
        if gate.is_closing() {
            return Ok(DriveEnd::HostClosing);
        }
        match &mut gate {
            PhaseGate::Generation { admission, provider_polled } => {
                let admission = *admission;
                // This poll starts provider-capable work, including authorization.
                // Even a last-hop refusal cannot erase an earlier attempt or marker.
                **provider_polled = true;
                if let SendEnd::HostClosing = wire
                    .send_with_admission(&request, reply, feed, move || admission.is_closing())
                    .await?
                {
                    return Ok(DriveEnd::HostClosing);
                }
            }
            PhaseGate::Relay(_) => wire.send(&request, reply, feed).await?,
        }
        if !reply.dialogue.attempt.ready {
            if feed.room.is_some() {
                return Ok(DriveEnd::Complete);
            }
            // 最后一包与轮中输入共用一个按轮次加锁的关门点。没收到追加输入才结束。
            if gate.generation_is_closing() {
                return Ok(DriveEnd::HostClosing);
            }
            let pending = app.inputs.drain(sid, tid, true).await;
            if pending.is_empty() {
                return Ok(DriveEnd::Complete);
            }
            if gate.generation_is_closing() {
                return Ok(DriveEnd::HostClosing);
            }
            let text = std::mem::take(&mut reply.text);
            let thinking = std::mem::take(&mut reply.thinking);
            let d = &mut reply.dialogue;
            d.used += text.len() + thinking.len();
            d.prior_usage = merge_usage(&d.prior_usage, &std::mem::take(&mut reply.usage));
            if !thinking.is_empty() {
                d.add("thinking", json!({"text":thinking}))
            }
            if !text.is_empty() {
                d.add("text", json!({"text":text}))
            }
            if d.used > 512 * 1024 {
                return Err(fail(413, "多轮输入超过上限"));
            }
            let messages = request["messages"].as_array_mut().ok_or_else(invalid)?;
            messages.push(json!({"role":"assistant","content":text}));
            messages.extend(pending);
            reply.next();
            continue;
        }
        if gate.generation_is_closing() {
            return Ok(DriveEnd::HostClosing);
        }
        drop(permit);
        let question = std::mem::take(&mut reply.dialogue.attempt);
        let questions = question.parse()?;
        let key = question.id.clone();
        if ids.contains(&key) {
            return Err(invalid());
        }
        ids.push(key.clone());
        let args = json!({"questions":questions});
        if reply.text.len() + reply.thinking.len() + reply.dialogue.used > 512 * 1024 {
            return Err(fail(413, "多轮提问上下文超过上限"));
        }
        let text = std::mem::take(&mut reply.text);
        let thinking = std::mem::take(&mut reply.thinking);
        let d = &mut reply.dialogue;
        d.used += text.len() + thinking.len();
        d.prior_usage = merge_usage(&d.prior_usage, &std::mem::take(&mut reply.usage));
        if !thinking.is_empty() {
            d.add("thinking", json!({"text":thinking}))
        }
        if !text.is_empty() {
            d.add("text", json!({"text":text}))
        }
        // Admit the question notification and pending-answer action as one phase.
        if gate.is_closing() {
            return Ok(DriveEnd::HostClosing);
        }
        d.add(
            "tool_call",
            json!({"agent_name":"Main","tool":NAME,"args":args,"call_key":key}),
        );
        d.waiting = Some(key.clone());
        feed.emit(
            "tool.call",
            json!({"agent_id":feed.agent,"turn_id":tid,"call_key":key,
         "tool":NAME,"args_preview":args}),
        );
        let start = Instant::now();
        let answer = if let Some(room) = &feed.room {
            room.ask(json!(questions)).await?
        } else {
            app.approvals.ask_bound(&app.db,&feed.hub,sid,tid,feed.agent,json!(questions)).await?
        };
        let mut answer=answer;
        let media=answer.as_mut().map(take_media).unwrap_or_default();
        let ok = answer.is_some();
        let output = match answer {
            None => "用户未批准提问，请勿重复询问。".into(),
            Some(answer) => format!("用户回答:\n{answer}"),
        };
        d.end(feed, tid, ok, &output, start.elapsed().as_millis() as u64);
        let messages = request["messages"].as_array_mut().ok_or_else(invalid)?;
        messages.push(
            json!({"role":"assistant","content":text,"tool_calls":[{"type":"function","id":key,
       "function":{"name":NAME,"arguments":question.args}}]}),
        );
        messages.push(json!({"role":"tool","tool_call_id":key,"content":output}));
        messages.extend(media);
        if feed.room.is_none() {
            if gate.generation_is_closing() {
                return Ok(DriveEnd::HostClosing);
            }
            let pending = app.inputs.drain(sid, tid, false).await;
            if gate.generation_is_closing() {
                return Ok(DriveEnd::HostClosing);
            }
            messages.extend(pending);
        }
        if !ok {
            request.as_object_mut().unwrap().remove("tools");
        }
        reply.next();
        if gate.is_closing() {
            return Ok(DriveEnd::HostClosing);
        }
        permit = tokio::time::timeout(
            Duration::from_secs(30),
            app.engine.slots.clone().acquire_owned(),
        )
        .await
        .map_err(|_| fail(429, "等待本机模型超时"))?
        .map_err(|_| fail(503, "模型已关闭"))?;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unknown_tools_and_batches() {
        let mut a = Attempt::default();
        assert!(a.append(&json!([{"function":{"name":"other"}}])).is_err());
        assert!(a.append(&json!([{}, {}])).is_err());
    }
    #[test]
    fn normalize_aliases() {
        let q=normalize(&json!({"question":" 颜色 ","choices":[{"label":"红"},"绿"],"multiSelect":"true","allowCustom":false})).unwrap();
        assert_eq!(
            q,
            json!({"question":"颜色","options":["红","绿"],"multiple":true,"allow_custom":false})
        );
    }
}
