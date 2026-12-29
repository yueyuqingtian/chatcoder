//! plan-20261217-kernel：本机固定端点和显式授权的 HTTPS 端点分开选择，密钥不进入正文或追踪。
use crate::{
    protocol::{Format, State},
    store::*,
    ws::Hub,
};
use reqwest::{Client, Url};
use std::time::{Duration, Instant};
#[path = "stream_view_order.rs"]
mod stream_view_order;
#[path = "retry_policy.rs"]
mod retry_policy;
pub(crate) use retry_policy::{format_http_error, format_io_error, format_net_error, is_context_overflow, read_error_snippet, sanitize_error_text};
const LIMIT: usize = 4 * 1024 * 1024;
const FRAME: usize = 512 * 1024;
#[derive(Clone)]
pub struct Transport {
    pub(crate) account_db:Option<Db>,
    pub(crate) ta3_accounts: crate::ta3::Accounts,
    http: Client,
    endpoints: Vec<(Format, Url)>,
}

pub(crate) enum SendEnd {
    Complete,
    HostClosing,
}

impl Transport {
    fn builder() -> reqwest::ClientBuilder {
        Client::builder()
            .no_proxy()
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .pool_max_idle_per_host(2)
            .connect_timeout(Duration::from_secs(5))
            .read_timeout(Duration::from_secs(180))
            .timeout(Duration::from_secs(600))
    }
    fn ta3_builder() -> reqwest::ClientBuilder {
        // plan-retry-ui-23：对齐旧版 ta3.py 每次请求隔离短连接，避免网关复用陈旧连接导致偶发 404/流空转。
        Self::builder().pool_max_idle_per_host(0)
    }
    #[cfg(all(test, windows))]
    pub fn fixture(port: u16, root: reqwest::Certificate) -> Self {
        let http = Self::builder()
            .resolve("byok.invalid", ([127, 0, 0, 1], port).into())
            .add_root_certificate(root)
            .build()
            .unwrap();
        Self {
            account_db:None,
            ta3_accounts: Default::default(),
            endpoints: vec![],
            http,
        }
    }
    #[cfg(test)]
    pub(crate) fn local_compact_fixture(address:std::net::SocketAddr)->Self{
        assert!(address.ip().is_loopback());
        Self{account_db:None,ta3_accounts:Default::default(),http:Self::builder().build().unwrap(),
            endpoints:vec![(Format::Chat,Url::parse(&format!("http://{address}/chat/completions")).unwrap())]}
    }
    pub fn init() -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let endpoints = Format::load()?;
        let http = Self::builder().build()?;
        Ok(Self { endpoints, http, account_db:None, ta3_accounts: Default::default() })
    }
    pub fn active(&self) -> bool {
        !self.endpoints.is_empty()
    }
    // 只列已配置的本地协议，不探测地址或借此触发模型。
    pub fn protocols(&self) -> Vec<&'static str> {
        self.endpoints.iter().map(|(f, _)| f.name()).collect()
    }
    pub fn select(&self, name: &str, base: &str) -> Option<Format> {
        self.endpoints
            .iter()
            .find_map(|(f, url)| (f.name() == name && f.endpoint(base, url)).then_some(*f))
    }
    pub async fn send(&self, req: &V, stream: &mut Reply, feed: &Feed) -> Result<()> {
        self.send_with_admission(req, stream, feed, || false)
            .await
            .map(|_| ())
    }

    pub(crate) async fn send_with_admission(
        &self,
        req: &V,
        stream: &mut Reply,
        feed: &Feed,
        mut host_closing: impl FnMut() -> bool + Send,
    ) -> Result<SendEnd> {
        let intervals = crate::global::retry_intervals();
        self.send_with_intervals(req, stream, feed, &mut host_closing, &intervals).await
    }

    pub(crate) async fn send_with_intervals(
        &self, req: &V, stream: &mut Reply, feed: &Feed,
        host_closing: &mut (impl FnMut() -> bool + Send), intervals: &[f64],
    ) -> Result<SendEnd> {
        // plan-tr23-1 本次发送独享回执，重试只覆盖传输，不重新执行工具或共享兄弟代理的序号。
        let mut ta3 = stream.ta3.as_ref()
            .map(|b| crate::ta3::Attempt::new(b, feed.session, feed.agent, req, stream.ta3_step)).transpose()?;
        let mut attempt = 0usize;
        loop {
            if host_closing() {
                return Ok(SendEnd::HostClosing);
            }
            let before_text = stream.text.len();
            let before_think = stream.thinking.len();
            if let Some(meter)=&mut stream.meter {
                meter.start()?;
                stream.usage=V::Null;
            }
            let res = self.send_once(req, stream, feed, host_closing, ta3.as_mut()).await;
            if let Some(meter)=&mut stream.meter {
                meter.received(&stream.usage,stream.first,feed).await;
            }
            match res {
                Ok(end) => return Ok(end),
                Err(mut err) => {
                    let status = err.0.as_u16();
                    let msg = err.1["message"].as_str().unwrap_or("").to_owned();
                    let code = err.1["code"].as_str().map(ToOwned::to_owned);
                    if host_closing() { return Ok(SendEnd::HostClosing); }
                    if matches!(code.as_deref(), Some("ta3_model_401"))
                        && ta3.as_mut().is_some_and(|a| a.reject_key()) {
                        feed.emit("retry.refreshing", json!({"agent_id":feed.agent,"session_id":feed.session}));
                        stream.text.truncate(before_text);
                        stream.thinking.truncate(before_think);
                        stream.next_step();
                        continue;
                    }
                    // plan-r0108-2：全错误进入渐进自动重试（413 超窗交由上层先自动压缩再重发），
                    // 即使已产出部分流内容/思考/残缺工具调用也安全回滚本步未提交增量后再重试，保障超长无人值守任务不夭折。
                    let retryable = retry_policy::is_retryable(status, &msg, code.as_deref());
                    if !retryable || attempt >= intervals.len() {
                        if retryable && attempt > 0 {
                            let reason = if msg.is_empty() { "模型请求失败" } else { msg.as_str() };
                            err.1["message"] = json!(format!("{reason}（已自动重试 {attempt} 次仍失败）"));
                        }
                        return Err(err);
                    }
                    let wait_secs = intervals[attempt].clamp(0.0, 3600.0);
                    attempt += 1;
                    feed.emit(
                        "retry.waiting",
                        json!({
                            "session_id": feed.session,
                            "agent_id": feed.agent,
                            "attempt": attempt,
                            "max_retries": intervals.len(),
                            "wait_secs": wait_secs,
                            "http_status": status,
                            "error_kind": retry_policy::status_kind(status, &msg),
                            "reason": if msg.is_empty() { "请求暂时失败，正在重试" } else { msg.as_str() },
                        }),
                    );
                    let deadline = Instant::now() + Duration::from_secs_f64(wait_secs);
                    while Instant::now() < deadline {
                        if host_closing() {
                            return Ok(SendEnd::HostClosing);
                        }
                        tokio::time::sleep(deadline.saturating_duration_since(Instant::now()).min(Duration::from_millis(200))).await;
                    }
                    feed.emit("retry.sending", json!({"session_id":feed.session,"agent_id":feed.agent}));
                    stream.text.truncate(before_text);
                    stream.thinking.truncate(before_think);
                    stream.next_step();
                }
            }
        }
    }

    async fn send_once(
        &self,
        req: &V,
        stream: &mut Reply,
        feed: &Feed,
        host_closing: &mut (impl FnMut() -> bool + Send),
        ta3: Option<&mut crate::ta3::Attempt>,
    ) -> Result<SendEnd> {
        if let Some(ext) = stream.external.clone() {
            return crate::external_dispatch::send_external(self.account_db.as_ref(), &ext, req, stream, feed, || host_closing()).await;
        }
        let format = stream.codec.format;
        let url = if let Some((target, _, _)) = &stream.ta3 {
            if stream.binding.is_some()
                || target.tools_allowed() != stream.batch.enabled
                || format != target.format
                || !target.permits(feed.session, &req["model"])
            {
                return Err(fail(409, "Ta+3 请求参数与模型授权不符"));
            }
            target.url.clone()
        } else if let Some(local) = &stream.local_url {
            // plan-r0108-10：本地推荐快模型仅允许访问本机回环 127.0.0.1，严禁借此访问外部地址。
            if local.scheme() != "http" || local.host_str() != Some("127.0.0.1") {
                return Err(fail(403, "本地操控快模型地址仅限回环 127.0.0.1"));
            }
            local.clone()
        } else if let Some((target, _, _)) = &stream.binding {
            if format != target.format || !target.permits(feed.session, &req["model"]) {
                return Err(fail(409, "模型、协议或会话与授权不符"));
            }
            target.url.clone()
        } else {
            self.endpoints
                .iter()
                .find(|(f, _)| *f == format)
                .map(|(_, url)| url.clone())
                .ok_or_else(|| fail(409, "本机模型未启用"))?
        };
        let (url, body) = format.request(url, req)?;
        let proxy_cfg = if let Some((target, _, _)) = &stream.ta3 {
            Some((target.proxy_mode.as_str(), target.proxy_url.as_str()))
        } else {
            stream
                .binding
                .as_ref()
                .map(|(target, _, _)| (target.proxy_mode.as_str(), target.proxy_url.as_str()))
        };
        let isolated_ta3 = if stream.ta3.is_some() {
            let mut b = Self::ta3_builder();
            match proxy_cfg {
                Some(("custom", raw)) if !raw.trim().is_empty() => {
                    if let Ok(p) = reqwest::Proxy::all(raw.trim()) {
                        b = b.proxy(p);
                    }
                }
                Some(("inherit" | "global", _)) => {
                    if let Some(raw) = crate::global::http_proxy()
                        && let Ok(p) = reqwest::Proxy::all(raw.trim())
                    {
                        b = b.proxy(p);
                    }
                }
                _ => {}
            }
            b.build().ok()
        } else {
            None
        };
        let proxied_http = if isolated_ta3.is_some() {
            None
        } else {
            match proxy_cfg {
                Some(("custom", raw)) if !raw.trim().is_empty() => reqwest::Proxy::all(raw.trim())
                    .ok()
                    .and_then(|p| Self::builder().proxy(p).build().ok()),
                Some(("inherit" | "global", _)) => crate::global::http_proxy()
                    .and_then(|raw| reqwest::Proxy::all(raw.trim()).ok())
                    .and_then(|p| Self::builder().proxy(p).build().ok()),
                _ => None,
            }
        };
        let local_http = if stream.local_url.is_some() {
            reqwest::Client::builder()
                .no_proxy()
                .connect_timeout(std::time::Duration::from_secs(5))
                .timeout(std::time::Duration::from_secs(120))
                .build()
                .ok()
        } else {
            None
        };
        let client = local_http.as_ref().or(isolated_ta3.as_ref()).or(proxied_http.as_ref()).unwrap_or(&self.http);
        let mut call = client.post(url).json(&body);
        if stream.local_url.is_some() {
            // 本机 llama-server 无需且不应透传外部 API Key。
        } else if let Some((binding, db, tid)) = &stream.binding {
            let (name, value) = binding.authorize(db, *tid).await?;
            call = call.header(name, value);
        } else if let Some(attempt) = ta3 {
            call = call.headers(attempt.headers(&self.ta3_accounts).await?);
        }
        if format == Format::Messages {
            call = call.header("anthropic-version", "2023-06-01")
        }
        let source = if stream.local_url.is_some() {
            "本地操控快模型"
        } else if stream.ta3.is_some() {
            "Ta+3"
        } else if stream.binding.is_some() {
            "供应商"
        } else {
            "本机模型"
        };
        // BYOK authorization can yield and record a dispatch attempt before this point.
        // A refusal here leaves that evidence intact, without handing off this request.
        if host_closing() {
            return Ok(SendEnd::HostClosing);
        }
        let mut reply = call
            .send()
            .await
            .map_err(|e| {
                let mut error=fail(502, format!("{source}连接失败"));
                // plan-ui07-1 只有建连失败才可确认没有交付请求，读超时、断流不能自动重发。
                if e.is_connect() && stream.binding.is_none() && stream.ta3.is_none() {
                    error.1["before_connect"]=json!(true);
                }
                error
            })?;
        if !reply.status().is_success() {
            let status = reply.status().as_u16();
            let snippet = retry_policy::read_error_snippet(&mut reply).await;
            if stream.ta3.is_some() && status == 401 {
                let mut err = fail(401, "Ta+3 未接受当前模型密钥，请核对模型权限");
                err.1["code"] = json!("ta3_model_401");
                err.1["http_status"] = json!(401);
                if !snippet.is_empty() {
                    err.1["upstream_detail"] = json!(snippet);
                }
                return Err(err);
            }
            if stream.ta3.is_some() && status == 403 {
                let mut err = fail(403, "Ta+3 未授予本次请求权限，请核对组织和模型权限");
                err.1["http_status"] = json!(403);
                if !snippet.is_empty() {
                    err.1["upstream_detail"] = json!(snippet);
                }
                return Err(err);
            }
            // plan-retry-ui-23：保留真实状态码与脱敏响应体摘要，便于区分临时网关 404 与永久模型/契约错误。
            let mut err = fail(
                if status >= 400 { status } else { 409 },
                retry_policy::format_http_error(source, status, &snippet),
            );
            err.1["http_status"] = json!(status);
            if !snippet.is_empty() {
                err.1["upstream_detail"] = json!(snippet);
            }
            return Err(err);
        }
        let text_start = stream.text.len();
        let thinking_start = stream.thinking.len();
        let json = reply
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.starts_with("application/json"));
        let mut parser = Decoder::default();
        let mut bytes = 0;
        while let Some(chunk) = reply
            .chunk()
            .await
            .map_err(|_| fail(502, format!("{source}连接中断")))?
        {
            bytes += chunk.len();
            if bytes > LIMIT * 4 {
                return Err(fail(502, "模型输出超过传输上限"));
            }
            if json {
                parser.buf.extend_from_slice(&chunk);
                continue;
            }
            if parser.push(&chunk, stream, feed)? {
                break;
            }
        }
        let whole_json_message = if json {
            let raw: V = serde_json::from_slice(&parser.buf).map_err(|_| fail(502, "无法解析模型响应"))?;
            let whole = format == Format::Chat
                && raw["choices"][0]["message"].is_object()
                && raw["choices"][0]["message"]["content"].is_string();
            stream.apply_decoded_value(raw, feed)?;
            whole
        } else {
            if !stream.done { parser.push(b"\n\n", stream, feed)?; }
            false
        };
        // Text or tool fragments do not prove completion. For each non-Chat
        // protocol the codec must observe its actual terminal event. Chat may
        // terminate at a valid finish_reason or [DONE], or a whole JSON reply.
        stream.require_completion(whole_json_message)?;
        if stream.dialogue.attempt.pending() != stream.dialogue.attempt.ready {
            return Err(fail(502, "未完整收到提问"));
        }
        if stream.batch.pending() && !stream.batch.ready {
            if stream.stop {
                stream.batch.ready = true;
            } else {
                return Err(fail(502, "未完整收到工具调用"));
            }
        }
        // plan-tr23-1 前一步累积的文本不能掩盖当前工具回传后的空响应。
        let text_empty = stream.text.len() == text_start;
        let thinking_empty = stream.thinking.len() == thinking_start;
        let has_any_output = !text_empty
            || !thinking_empty
            || stream.dialogue.attempt.ready
            || stream.batch.ready;
        // plan-co2d-1 交流请求必须来自一次完整的公开答复，断流残片和纯推理不能进入后续派发。
        if feed.room.as_ref().is_some_and(|r|r.is_team_v2())&&!stream.batch.ready&&!stream.dialogue.attempt.ready
            && text_empty{
            return Err(fail(502,"协作成员未返回完整的公开答复，已保留收到的片段"));
        }
        if !has_any_output {
            return Err(fail(502, "模型未返回完整的文本结果"));
        }
        if text_empty && !thinking_empty && !stream.batch.ready && !stream.dialogue.attempt.ready {
            stream.text.push_str(&stream.thinking[thinking_start..]);
        }
        Ok(SendEnd::Complete)
    }
}
impl Feed {
    pub fn emit(&self, event: &str, data: V) {
        if let Some(room) = &self.room {
            // plan-ui07-1 工具与文本都归属本次派发的成员，避免不同协议遗漏序号后落到规划卡。
            let mut payload=data;
            if payload.is_object(){payload["agent_id"]=json!(self.agent);}
            room.update(event,&payload)
        } else if let Some((thread_id, turn_id)) = self.hub.thread_scope() {
            // plan-subagent-flow-1：子代理增量携带独立 thread_id / is_subagent 推送给右面板，
            // 跳过主回合 turn_live 快照，绝不串入主消息流。
            let mut data = data;
            if let Some(obj) = data.as_object_mut() {
                obj.insert("session_id".into(), json!(self.session));
                obj.insert("thread_id".into(), json!(thread_id));
                obj.insert("is_subagent".into(), json!(true));
                if let Some(tid) = turn_id {
                    obj.insert("turn_id".into(), json!(tid));
                }
            }
            self.hub.publish(self.session, event, data)
        } else {
            let mut data = data;
            if let Some(rev) = crate::turn_live::apply(self.session, self.agent, event, &data)
                && let Some(obj) = data.as_object_mut()
            {
                obj.insert("live_rev".into(), json!(rev));
            }
            self.hub.publish(self.session, event, data)
        }
    }
}
pub struct Feed {
    pub room: Option<std::sync::Arc<crate::room_live::Active>>,
    pub hub: Hub,
    pub session: i64,
    pub agent: i64,
    pub started: Instant,
}
#[derive(Default)]
pub struct Reply {
    pub binding: Option<(crate::provider_transport::Binding, Db, i64)>,
    pub(crate) local_url: Option<reqwest::Url>,
    // Actor deltas stay private until its complete action response is accepted.
    pub(crate) deferred_start: Option<(usize,usize)>,
    pub(crate) ta3: Option<(crate::ta3::SendBinding,Db,i64)>,
    pub(crate) ta3_step: Option<usize>,
    pub(crate) external: Option<crate::external_dispatch::ExternalBinding>,
    codec: State,
    pub dialogue: crate::questions::Dialogue,
    pub batch: crate::agent_loop::ToolBatch,
    pub text: String,
    pub thinking: String,
    view_order: stream_view_order::Order,
    pub usage: V,
    pub(crate) last_est_raw_tokens: usize,
    pub(crate) compact_note_count: usize,
    pub(crate) compact_batch: String,
    pub(crate) compact_reset: bool,
    pub(crate) meter:Option<crate::generation::meter::Meter>,
    pub first: Option<i64>,
    done: bool,
    stop: bool,
}
impl Reply {
    pub fn start(format: Format) -> Self {
        Self {
            codec: State::new(format),
            ..Self::default()
        }
    }
    pub(crate) fn enable_view_order(&mut self) {
        self.view_order.enable();
    }
    pub(crate) fn seal_view_step(&mut self, text_start: usize, thinking_start: usize) {
        // The ordinary agent writes the thinking and text notes consecutively at this boundary.
        let text_note = self.dialogue.notes.len() + 1;
        self.view_order.seal(text_note, self.text.get(text_start..), self.thinking.get(thinking_start..));
    }
    pub(crate) fn note_view_order(&self, text_note: usize, thinking_id: i64, text: &str, thinking: &str) -> Option<V> {
        self.view_order.note(text_note, thinking_id, text, thinking)
    }
    pub(crate) fn tail_view_order(&self, thinking_id: i64, text: &str, thinking: &str) -> Option<V> {
        self.view_order.tail(thinking_id, text, thinking)
    }
    pub fn set_agent_tools(&mut self, enabled: bool) {
        self.batch.enabled = enabled;
        self.codec.allow_tools = enabled;
    }
    /// plan-r0108-9 / plan-r0108-10：在双模型 Planner + Fast Actor 路由期间临时切换传输格式、鉴权绑定或本机快模型地址，完成后必须原样恢复。
    pub(crate) fn swap_transport(
        &mut self,
        format: Format,
        binding: Option<(crate::provider_transport::Binding, Db, i64)>,
    ) -> (Format, Option<(crate::provider_transport::Binding, Db, i64)>) {
        let prev_fmt = self.codec.format;
        let prev_binding = std::mem::replace(&mut self.binding, binding);
        self.codec = State::with_tools(format, self.batch.enabled);
        (prev_fmt, prev_binding)
    }
    pub(crate) fn swap_local_url(&mut self, local_url: Option<reqwest::Url>) -> Option<reqwest::Url> {
        std::mem::replace(&mut self.local_url, local_url)
    }
    pub fn protocol(&self) -> &'static str {
        self.codec.format.name()
    }
    pub fn next(&mut self) {
        self.stop = false;
        self.done = false;
        self.codec = State::new(self.codec.format);
    }
    pub fn next_step(&mut self) {
        let allow_tools = self.batch.enabled;
        self.stop = false;
        self.done = false;
        self.dialogue.attempt = Default::default();
        self.view_order.seal(0, None, None);
        self.batch.reset();
        self.codec = State::with_tools(self.codec.format, allow_tools);
    }
    pub(crate) fn discard_deferred(&mut self) {
        if let Some((text,thinking)) = self.deferred_start.take() {
            self.text.truncate(text);
            self.thinking.truncate(thinking);
            self.view_order.seal(0, None, None);
            self.batch.reset();
        }
    }
    fn require_completion(&self, whole_json_message: bool) -> Result<()> {
        if self.done || (self.codec.format == Format::Chat && (self.stop || whole_json_message)) {
            Ok(())
        } else {
            Err(fail(502, "模型连接中断：未收到协议结束标记，答复不完整"))
        }
    }
    pub fn apply_decoded_value(&mut self, v: V, feed: &Feed) -> Result<()> {
        let (v, complete) = self.codec.decode(v)?;
        if complete {
            self.done = true;
        }
        self.apply_normalized(v, feed)
    }
    fn apply(&mut self, bytes: &[u8], feed: &Feed) -> Result<()> {
        if bytes == b"[DONE]" {
            if self.codec.format != Format::Chat {
                return Err(fail(502, "错误的模型结束标识"));
            }
            self.done = true;
            return Ok(());
        }
        let v: V = serde_json::from_slice(bytes).map_err(|_| fail(502, "无法解析模型响应"))?;
        self.apply_decoded_value(v, feed)
    }
    fn apply_normalized(&mut self, v: V, feed: &Feed) -> Result<()> {
        if v["usage"].is_object() {
            self.usage = v["usage"].clone()
        }
        let choice = &v["choices"][0];
        let sparse = choice["delta"].is_object();
        let delta = if sparse {
            &choice["delta"]
        } else {
            &choice["message"]
        };
        if !delta["function_call"].is_null() {
            return Err(fail(409, "当前文本模式不允许旧式工具调用"));
        }
        if !delta["tool_calls"].is_null()
            && !delta["tool_calls"].as_array().is_some_and(Vec::is_empty)
        {
            if self.batch.enabled && !self.stop {
                self.batch.append(&delta["tool_calls"])?;
            } else {
                if !self.dialogue.enabled || self.codec.format != Format::Chat || self.stop {
                    return Err(fail(409, "当前模式不允许工具调用"));
                }
                self.dialogue.attempt.append(&delta["tool_calls"])?;
            }
        }
        if let Some(reason) = choice["finish_reason"].as_str() {
            if reason == "tool_calls" && self.batch.enabled && self.batch.pending() {
                self.batch.ready = true;
            } else if reason == "tool_calls" && self.dialogue.enabled && self.dialogue.attempt.pending() {
                self.dialogue.attempt.ready = true;
            } else if matches!(reason, "stop" | "length" | "content_filter" | "end_turn")
                && !self.dialogue.attempt.pending()
                && !self.batch.pending()
            {
                // 正常结束或达到输出上限均保留已生成内容，不再误报 502
            } else if matches!(reason, "stop" | "end_turn") && self.batch.enabled && self.batch.pending() {
                self.batch.ready = true;
            } else {
                return Err(fail(502, "本次输出未正常结束"));
            }
            self.stop = true;
        }
        // Simultaneous fields in one normalized object have no witnessed provider order.
        let simultaneous = ["reasoning_content", "content"].iter()
            .all(|key| delta[*key].as_str().is_some_and(|s| !s.is_empty()));
        for (key, name) in [
            ("reasoning_content", "thinking.delta"),
            ("content", "token.delta"),
        ] {
            if let Some(text) = delta[key].as_str().filter(|s| !s.is_empty()) {
                if self.text.len() + self.thinking.len() + text.len() > LIMIT {
                    return Err(fail(502, "模型输出过长"));
                }
                self.first
                    .get_or_insert_with(|| feed.started.elapsed().as_millis() as i64);
                if key == "content" {
                    self.text.push_str(text)
                } else {
                    self.thinking.push_str(text)
                }
                // A full message is a snapshot, not another witnessed delta.
                self.view_order.push(key == "reasoning_content", text, simultaneous || !sparse);
                if self.deferred_start.is_none() { feed.emit(name, json!({"agent_id":feed.agent,"delta":text})); }
            }
        }
        Ok(())
    }
}
// 按字节而非按网络块解码，处理跨包 UTF-8、CRLF、多行 data 和 SSE 注释。
#[derive(Default)]
struct Decoder {
    buf: Vec<u8>,
    data: Vec<u8>,
}
impl Decoder {
    fn push(&mut self, part: &[u8], reply: &mut Reply, feed: &Feed) -> Result<bool> {
        self.buf.extend_from_slice(part);
        let mut start = 0;
        while let Some(i) = self.buf[start..].iter().position(|b| *b == b'\n') {
            let line = &self.buf[start..start + i];
            let line = line.strip_suffix(b"\r").unwrap_or(line);
            start += i + 1;
            if line.len() > FRAME {
                return Err(fail(502, "模型单行过长"));
            }
            if reply.codec.format == Format::Ollama {
                if !line.is_empty() {
                    reply.apply(line, feed)?;
                    if reply.done {
                        return Ok(true);
                    }
                }
                continue;
            }
            if line.is_empty() && !self.data.is_empty() {
                reply.apply(&self.data, feed)?;
                self.data.clear();
                if reply.done {
                    return Ok(true);
                }
            } else if let Some(row) = line.strip_prefix(b"data:") {
                if !self.data.is_empty() {
                    self.data.push(b'\n')
                }
                self.data
                    .extend_from_slice(row.strip_prefix(b" ").unwrap_or(row));
            }
            if self.data.len() > FRAME {
                return Err(fail(502, "模型单帧过长"));
            }
        }
        self.buf.drain(..start);
        if self.buf.len() > FRAME {
            return Err(fail(502, "模型单行过长"));
        }
        Ok(false)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clean_eof_with_text_is_not_completion_and_valid_chat_finish_is() {
        let feed = Feed { room: None, hub: Hub::default(), session: 1, agent: 1, started: Instant::now() };
        let mut r = Reply::start(Format::Chat);
        r.apply_decoded_value(json!({"choices":[{"delta":{"content":"partial"}}]}), &feed).unwrap();
        assert!(r.require_completion(false).is_err());
        r.apply_decoded_value(json!({"choices":[{"delta":{},"finish_reason":"stop"}]}), &feed).unwrap();
        assert!(r.require_completion(false).is_ok());
        r.next_step();
        r.apply_decoded_value(json!({"choices":[{"message":{"content":"entire JSON"}}]}), &feed).unwrap();
        assert!(r.require_completion(false).is_err());
        assert!(r.require_completion(true).is_ok());
    }
    #[test]
    fn tool_fragments_without_ollama_or_gemini_finish_do_not_execute() {
        let feed = Feed { room: None, hub: Hub::default(), session: 1, agent: 1, started: Instant::now() };
        let mut ol = Reply::start(Format::Ollama);
        ol.set_agent_tools(true);
        ol.apply_decoded_value(json!({"message":{"tool_calls":[{"function":{"name":"fs_read","arguments":{"path":"a"}}}]},"done":false}), &feed).unwrap();
        assert!(ol.require_completion(false).is_err() && !ol.batch.ready);
        ol.apply_decoded_value(json!({"message":{},"done":true}), &feed).unwrap();
        assert!(ol.require_completion(false).is_ok() && ol.batch.ready);
        let mut gm = Reply::start(Format::Gemini);
        gm.set_agent_tools(true);
        gm.apply_decoded_value(json!({"candidates":[{"content":{"parts":[{"functionCall":{"name":"fs_read","args":{"path":"a"}}}]}}]}), &feed).unwrap();
        assert!(gm.require_completion(false).is_err() && !gm.batch.ready);
        gm.apply_decoded_value(json!({"candidates":[{"finishReason":"STOP"}]}), &feed).unwrap();
        assert!(gm.require_completion(false).is_ok() && gm.batch.ready);
    }
    #[test]
    fn split_mixed_unicode() {
        let mut stream = Reply::default();
        let mut parse = Decoder::default();
        let feed = Feed {
            room: None,
            hub: Hub::default(),
            session: 1,
            agent: 1,
            started: Instant::now(),
        };
        let payload = json!({"choices":[{"delta":{"content":"中文🧪"}}]});
        let raw = format!(": comment\r\n\r\ndata: {payload}\r\n\r\ndata: [DONE]\n\n");
        for byte in raw.bytes() {
            parse.push(&[byte], &mut stream, &feed).unwrap();
        }
        assert_eq!(stream.text, "中文🧪");
        assert!(stream.done);
    }
}
