//! 五种文本协议的请求投影与增量归一化。不读取账号或密钥；本机与授权端点由传输层选择。
use crate::protocol_tools::{claude_messages_with_tools, gemini_contents_with_tools, responses_input};
use crate::store::*;
use reqwest::Url;
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Format {
    #[default]
    Chat,
    Responses,
    Messages,
    Ollama,
    Gemini,
}
// plan-20261217-kernel：系统约束不能降格成用户文本，也不能把历史消息提权到系统层。
// 只接收生成器明确提供的前置文本指令。工具调用和非文本块不能靠改写角色混入这两个协议。
fn separate_system(history: &V) -> Result<(Option<String>, Vec<&V>)> {
    let invalid = || fail(409, "当前协议只允许前置系统指令和文本对话");
    let rows = history.as_array().ok_or_else(invalid)?;
    let mut system = Vec::new();
    let mut dialogue = Vec::with_capacity(rows.len());
    for row in rows {
        let text = row["content"].as_str().ok_or_else(invalid)?;
        match row["role"].as_str() {
            Some("system" | "developer") if dialogue.is_empty() => system.push(text),
            Some("user" | "assistant") => dialogue.push(row),
            _ => return Err(invalid()),
        }
    }
    if dialogue.is_empty() {
        return Err(invalid());
    }
    Ok(((!system.is_empty()).then(|| system.join("\n\n")), dialogue))
}

impl Format {
    pub fn name(self) -> &'static str {
        match self {
            Self::Chat => "openai",
            Self::Responses => "openai-responses",
            Self::Messages => "anthropic",
            Self::Ollama => "ollama",
            Self::Gemini => "gemini",
        }
    }
    fn path(self) -> &'static str {
        match self {
            Self::Chat => "/chat/completions",
            Self::Responses => "/responses",
            Self::Messages => "/messages",
            Self::Ollama => "/api/chat",
            Self::Gemini => "",
        }
    }
    pub fn endpoint(self, base: &str, url: &Url) -> bool {
        let root = base.trim_end_matches('/');
        let configured = url.as_str().trim_end_matches('/');
        configured == root
            || configured.strip_suffix(self.path()) == Some(root)
            || self == Self::Ollama && configured.strip_suffix("/chat") == Some(root)
    }
    pub fn load() -> std::result::Result<Vec<(Self, Url)>, Box<dyn std::error::Error>> {
        let mut list = vec![];
        for (format, key) in [
            (Self::Chat, "CHATCODER_LOCAL_CHAT_URL"),
            (Self::Responses, "CHATCODER_LOCAL_RESPONSES_URL"),
            (Self::Messages, "CHATCODER_LOCAL_MESSAGES_URL"),
            (Self::Ollama, "CHATCODER_LOCAL_OLLAMA_URL"),
            (Self::Gemini, "CHATCODER_LOCAL_GEMINI_ROOT"),
        ] {
            let Ok(value) = std::env::var(key) else {
                continue;
            };
            let url = Url::parse(&value).map_err(|_| format!("{key} 不是合法地址"))?;
            if url.scheme() != "http"
                || url.host_str() != Some("127.0.0.1")
                || !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
                || !url.path().ends_with(format.path())
            {
                return Err(format!("{key} 仅接受显式本机 HTTP 协议端点").into());
            }
            list.push((format, url))
        }
        Ok(list)
    }
    pub fn request(self, mut url: Url, source: &V) -> Result<(Url, V)> {
        let m = &source["model"];
        let history = &source["messages"];
        let temp = &source["temperature"];
        let cap = source["max_tokens"].as_i64();
        let has_tools = source["tools"].as_array().is_some_and(|a| !a.is_empty());
        let images=history.as_array().is_some_and(|rows|rows.iter().any(|m|m["role"]=="user" && m["content"].is_array()));
        let body = match self {
            Self::Chat => source.clone(),
            Self::Responses => {
                let input = if has_tools || images {
                    responses_input(history)
                } else {
                    history.clone()
                };
                let mut query = json!({"model":m,"input":input,"stream":true,"store":false});
                if has_tools {
                    let tools: Vec<V> = source["tools"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter_map(|t| {
                            let f = &t["function"];
                            let name = f["name"].as_str()?;
                            Some(json!({
                                "type": "function",
                                "name": name,
                                "description": f["description"],
                                "parameters": f["parameters"],
                            }))
                        })
                        .collect();
                    if !tools.is_empty() {
                        query["tools"] = V::Array(tools);
                    }
                }
                if let Some(n) = cap {
                    query["max_output_tokens"] = V::from(n)
                }
                if let Some(s) = source["reasoning_effort"].as_str() {
                    query["reasoning"] = json!({"effort":s})
                } else {
                    query["temperature"] = temp.clone()
                }
                query
            }
            Self::Messages => {
                if has_tools || images {
                    let (system, dialogue) = claude_messages_with_tools(history)?;
                    let tools: Vec<V> = source["tools"].as_array().into_iter().flatten()
                        .filter_map(|t| {
                            let f = &t["function"];
                            let name = f["name"].as_str()?;
                            Some(json!({
                                "name": name,
                                "description": f["description"],
                                "input_schema": f["parameters"],
                            }))
                        })
                        .collect();
                    let mut body = json!({"model":m,"messages":dialogue,"stream":true,"max_tokens":cap.unwrap_or(4096),"temperature":temp.as_f64().unwrap_or(0.7).clamp(0.,1.)});
                    if let Some(instruction) = system {
                        body["system"] = V::String(instruction);
                    }
                    if !tools.is_empty() {
                        body["tools"] = V::Array(tools);
                    }
                    body
                } else {
                    let (system, dialogue) = separate_system(history)?;
                    let mut body = json!({"model":m,"messages":dialogue,"stream":true,"max_tokens":cap.unwrap_or(4096),"temperature":temp.as_f64().unwrap_or(0.7).clamp(0.,1.)});
                    if let Some(instruction) = system {
                        body["system"] = V::String(instruction);
                    }
                    body
                }
            }
            Self::Ollama => {
                let mut out = json!({"model":m,"messages":history,"stream":true,"options":{"temperature":temp}});
                if images{
                    for msg in out["messages"].as_array_mut().into_iter().flatten(){
                        if msg["role"]!="user"||!msg["content"].is_array(){continue;}
                        let mut text=String::new();
                        let mut pictures=Vec::new();
                        for part in msg["content"].as_array().into_iter().flatten(){
                            if let Some(s)=part["text"].as_str(){text.push_str(s);}
                            if let Some((_,data))=part["image_url"]["url"].as_str().and_then(|url|url.split_once(',')){
                                pictures.push(data.to_owned());
                            }
                        }
                        msg["content"]=V::String(text);msg["images"]=json!(pictures);
                    }
                }
                if has_tools {
                    out["tools"] = source["tools"].clone();
                }
                if let Some(n) = cap {
                    out["options"]["num_predict"] = V::from(n)
                }
                out
            }
            Self::Gemini => {
                let model = m.as_str().unwrap_or("").trim_start_matches("models/");
                if model.is_empty()
                    || model.len() > 160
                    || !model
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
                {
                    return Err(fail(400, "模型名称格式不合法"));
                }
                url.path_segments_mut()
                    .map_err(|_| fail(400, "请求地址无效"))?
                    .pop_if_empty()
                    .push("models")
                    .push(&format!("{model}:streamGenerateContent"));
                url.set_query(Some("alt=sse"));
                if has_tools || images {
                    let (system, contents) = gemini_contents_with_tools(history)?;
                    let decls: Vec<V> = source["tools"].as_array().into_iter().flatten()
                        .filter_map(|t| {
                            let f = &t["function"];
                            let name = f["name"].as_str()?;
                            Some(json!({
                                "name": name,
                                "description": f["description"],
                                "parameters": f["parameters"],
                            }))
                        })
                        .collect();
                    let mut out = json!({"contents":contents,"generationConfig":{"temperature":temp}});
                    if let Some(instruction) = system {
                        out["systemInstruction"] = json!({"parts":[{"text":instruction}]});
                    }
                    if !decls.is_empty() {
                        out["tools"] = json!([{"functionDeclarations": decls}]);
                    }
                    if let Some(n) = cap {
                        out["generationConfig"]["maxOutputTokens"] = V::from(n)
                    }
                    out
                } else {
                    let (system, dialogue) = separate_system(history)?;
                    let items = dialogue
                        .into_iter()
                        .map(|m| {
                            json!({
                                "role": if m["role"] == "assistant" { "model" } else { "user" },
                                "parts":[{"text":m["content"]}]
                            })
                        })
                        .collect::<Vec<_>>();
                    let mut out = json!({"contents":items,"generationConfig":{"temperature":temp}});
                    if let Some(instruction) = system {
                        out["systemInstruction"] = json!({"parts":[{"text":instruction}]});
                    }
                    if let Some(n) = cap {
                        out["generationConfig"]["maxOutputTokens"] = V::from(n)
                    }
                    out
                }
            }
        };
        Ok((url, body))
    }
}
#[derive(Default)]
pub struct State {
    pub format: Format,
    pub allow_tools: bool,
    received: bool,
    ended: bool,
    last_sequence: Option<u64>,
    totals: [i64; 4],
    active_tool_index: Option<usize>,
    next_tool_index: usize,
    tool_ids: std::collections::HashMap<usize, String>,
}
fn n(v: &V) -> i64 {
    v.as_i64().unwrap_or(0).clamp(0, i32::MAX as i64)
}
fn out(text: String, usage: V, stop: bool) -> V {
    let reason = if stop { json!("stop") } else { V::Null };
    json!({"choices":[{"delta":{"content":text},"finish_reason":reason}],"usage":usage})
}
fn reject() -> Fault {
    fail(409, "此模式不执行模型返回的工具调用")
}
fn failed() -> Fault {
    fail(502, "模型未正常完成")
}
impl State {
    pub fn new(format: Format) -> Self {
        Self {
            format,
            allow_tools: false,
            ..Self::default()
        }
    }
    pub fn with_tools(format: Format, allow_tools: bool) -> Self {
        Self {
            format,
            allow_tools,
            ..Self::default()
        }
    }
    fn usage(&mut self, counts: [i64; 4]) -> V {
        for (bucket, value) in self.totals.iter_mut().zip(counts) {
            *bucket = (*bucket).max(value)
        }
        let [prompt, completion, cache, reasoning] = self.totals;
        if prompt + completion + cache + reasoning == 0 {
            return V::Null;
        }
        json!({"prompt_tokens":prompt,"completion_tokens":completion,"prompt_tokens_details":{"cached_tokens":cache},"completion_tokens_details":{"reasoning_tokens":reasoning}})
    }
    fn responses(&mut self, v: &V) -> Result<(String, V, bool)> {
        if let Some(seq) = v["sequence_number"].as_u64() {
            if self.last_sequence.is_some_and(|last| last >= seq) {
                return Ok((String::new(), V::Null, false));
            }
            self.last_sequence = Some(seq)
        }
        let kind = v["type"].as_str().unwrap_or("");
        let mut text = String::new();
        let mut usage = V::Null;
        let mut done = false;
        match kind {
            "response.output_text.delta" | "response.refusal.delta" => {
                text = v["delta"].as_str().ok_or_else(failed)?.to_owned();
                self.received |= !text.is_empty()
            }
            "response.output_item.added"
                if self.allow_tools && v["item"]["type"] == "function_call" =>
            {
                let idx = v["output_index"].as_u64().unwrap_or(self.next_tool_index as u64) as usize;
                self.next_tool_index = self.next_tool_index.max(idx + 1);
                let id = v["item"]["call_id"]
                    .as_str()
                    .or_else(|| v["item"]["id"].as_str())
                    .unwrap_or("call_0")
                    .to_owned();
                let name = v["item"]["name"].as_str().unwrap_or("").to_owned();
                self.tool_ids.insert(idx, id.clone());
                let frame = json!({
                    "choices":[{"delta":{"tool_calls":[{"index":idx,"id":id,"type":"function","function":{"name":name,"arguments":""}}]},"finish_reason":null}],
                    "usage": V::Null
                });
                return Ok((String::new(), frame, false));
            }
            "response.function_call_arguments.delta" if self.allow_tools => {
                let idx = v["output_index"].as_u64().unwrap_or(0) as usize;
                let delta = v["delta"].as_str().unwrap_or("");
                let frame = json!({
                    "choices":[{"delta":{"tool_calls":[{"index":idx,"function":{"arguments":delta}}]},"finish_reason":null}],
                    "usage": V::Null
                });
                return Ok((String::new(), frame, false));
            }
            "response.completed" | "" => {
                let response = if kind.is_empty() { v } else { &v["response"] };
                if response["status"] != "completed" || !response["error"].is_null() {
                    return Err(failed());
                }
                let mut saw_tool = false;
                for item in response["output"].as_array().into_iter().flatten() {
                    if item["type"] == "reasoning" {
                        continue;
                    }
                    if item["type"] == "function_call" && self.allow_tools {
                        saw_tool = true;
                        continue;
                    }
                    if item["type"] != "message" {
                        return Err(reject());
                    }
                    if !self.received {
                        for p in item["content"].as_array().into_iter().flatten() {
                            if p["type"] == "output_text" {
                                text.push_str(p["text"].as_str().unwrap_or(""))
                            } else if p["type"] == "refusal" {
                                text.push_str(p["refusal"].as_str().unwrap_or(""))
                            }
                        }
                    }
                }
                let u = &response["usage"];
                usage = self.usage([
                    n(&u["input_tokens"]),
                    n(&u["output_tokens"]),
                    n(&u["input_tokens_details"]["cached_tokens"]),
                    n(&u["output_tokens_details"]["reasoning_tokens"]),
                ]);
                if saw_tool {
                    let frame = json!({"choices":[{"delta":{"content":text},"finish_reason":"tool_calls"}],"usage":usage});
                    return Ok((String::new(), frame, true));
                }
                done = true
            }
            "error" | "response.failed" | "response.incomplete" | "response.cancelled" => {
                return Err(failed());
            }
            "response.output_item.added"
                if !matches!(v["item"]["type"].as_str(), Some("message" | "reasoning")) =>
            {
                return Err(reject());
            }
            _ => {}
        }
        Ok((text, usage, done))
    }
    fn claude(&mut self, v: &V) -> Result<(String, V, bool)> {
        let mut content = String::new();
        let mut done = false;
        let kind = v["type"].as_str().unwrap_or("");
        let u = if kind == "message_start" {
            &v["message"]["usage"]
        } else {
            &v["usage"]
        };
        let cache = n(&u["cache_read_input_tokens"]);
        let usage = self.usage([
            n(&u["input_tokens"]) + cache + n(&u["cache_creation_input_tokens"]),
            n(&u["output_tokens"]),
            cache,
            0,
        ]);
        match kind {
            "error" => return Err(failed()),
            "content_block_start" => {
                let block = &v["content_block"];
                if block["type"] == "text" {
                    content.push_str(block["text"].as_str().unwrap_or(""))
                } else if block["type"] == "tool_use" && self.allow_tools {
                    let idx = self.next_tool_index;
                    self.next_tool_index += 1;
                    self.active_tool_index = Some(idx);
                    let id = block["id"].as_str().unwrap_or("call_0").to_owned();
                    let name = block["name"].as_str().unwrap_or("").to_owned();
                    let frame = json!({
                        "choices":[{"delta":{"tool_calls":[{"index":idx,"id":id,"type":"function","function":{"name":name,"arguments":""}}]},"finish_reason":null}],
                        "usage": usage
                    });
                    return Ok((String::new(), frame, false));
                } else if !matches!(
                    block["type"].as_str(),
                    Some("thinking" | "redacted_thinking")
                ) {
                    return Err(reject());
                }
            }
            "content_block_delta" => {
                let d = &v["delta"];
                if d["type"] == "text_delta" {
                    content.push_str(d["text"].as_str().ok_or_else(failed)?)
                } else if d["type"] == "thinking_delta" {
                    let t = d["thinking"].as_str().unwrap_or("");
                    let frame = json!({"choices":[{"delta":{"reasoning_content":t},"finish_reason":null}],"usage":usage});
                    return Ok((String::new(), frame, false));
                } else if d["type"] == "input_json_delta" && self.allow_tools {
                    let idx = self.active_tool_index.unwrap_or(0);
                    let partial = d["partial_json"].as_str().unwrap_or("");
                    let frame = json!({
                        "choices":[{"delta":{"tool_calls":[{"index":idx,"function":{"arguments":partial}}]},"finish_reason":null}],
                        "usage": usage
                    });
                    return Ok((String::new(), frame, false));
                } else if d["type"] == "input_json_delta" {
                    return Err(reject());
                }
            }
            "content_block_stop" => {
                self.active_tool_index = None;
            }
            "message_delta" | "message" => {
                let src = if kind == "message" { v } else { &v["delta"] };
                match src["stop_reason"].as_str() {
                    Some("end_turn" | "stop_sequence" | "refusal" | "max_tokens") => self.ended = true,
                    Some("tool_use") if self.allow_tools => {
                        self.ended = true;
                        let frame = json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":usage});
                        return Ok((String::new(), frame, kind == "message"));
                    }
                    Some("tool_use") => return Err(reject()),
                    _ => return Err(failed()),
                }
                if kind == "message" {
                    for part in src["content"].as_array().into_iter().flatten() {
                        if part["type"] == "text" {
                            content.push_str(part["text"].as_str().unwrap_or(""))
                        } else if !matches!(
                            part["type"].as_str(),
                            Some("thinking" | "redacted_thinking")
                        ) {
                            return Err(reject());
                        }
                    }
                    done = true
                }
            }
            "message_stop" => {
                if !self.ended {
                    return Err(failed());
                }
                done = true
            }
            _ => {}
        }
        Ok((content, usage, done))
    }
    pub fn decode(&mut self, v: V) -> Result<(V, bool)> {
        if !v["error"].is_null() {
            return Err(failed());
        }
        let (text, usage, done) = match self.format {
            Format::Chat => return Ok((v, false)),
            Format::Messages => {
                let (text, payload, done) = self.claude(&v)?;
                if payload["choices"].is_array() {
                    return Ok((payload, done));
                }
                (text, payload, done)
            }
            Format::Responses => {
                let (text, payload, done) = self.responses(&v)?;
                if payload["choices"].is_array() {
                    return Ok((payload, done));
                }
                (text, payload, done)
            }
            Format::Ollama => {
                let m = &v["message"];
                if !m["tool_calls"].is_null() && !m["tool_calls"].as_array().is_some_and(Vec::is_empty) {
                    if !self.allow_tools {
                        return Err(reject());
                    }
                    let mut mapped = Vec::new();
                    let stop = v["done"] == true;
                    if stop && v["done_reason"].as_str().is_some_and(|s| s != "stop") { return Err(failed()); }
                    for tc in m["tool_calls"].as_array().unwrap() {
                        let i = self.next_tool_index;
                        self.next_tool_index += 1;
                        let args_str = match &tc["function"]["arguments"] {
                            V::String(s) => s.clone(),
                            other => other.to_string(),
                        };
                        mapped.push(json!({
                            "index": i,
                            "id": format!("call_ol_{i}"),
                            "type": "function",
                            "function": {
                                "name": tc["function"]["name"].as_str().unwrap_or(""),
                                "arguments": args_str,
                            }
                        }));
                    }
                    let usage = self.usage([n(&v["prompt_eval_count"]), n(&v["eval_count"]), 0, 0]);
                    let frame = json!({
                        "choices":[{"delta":{"content":m["content"].as_str().unwrap_or(""),"tool_calls":mapped},"finish_reason":if stop {json!("tool_calls")} else {V::Null}}],
                        "usage": usage
                    });
                    return Ok((frame, stop));
                }
                let stop = v["done"] == true;
                if stop && v["done_reason"].as_str().is_some_and(|s| !matches!(s, "stop" | "length") || (self.next_tool_index > 0 && s != "stop")) {
                    return Err(failed());
                }
                (
                    m["content"].as_str().unwrap_or("").to_owned(),
                    self.usage([n(&v["prompt_eval_count"]), n(&v["eval_count"]), 0, 0]),
                    stop,
                )
            }
            Format::Gemini => {
                let mut text = String::new();
                let mut tool_calls = Vec::new();
                let first = &v["candidates"][0];
                for part in first["content"]["parts"].as_array().into_iter().flatten() {
                    if !part["executableCode"].is_null() {
                        return Err(reject());
                    }
                    if let Some(fc) = part.get("functionCall").filter(|x| x.is_object()) {
                        if !self.allow_tools {
                            return Err(reject());
                        }
                        let idx = self.next_tool_index;
                        self.next_tool_index += 1;
                        let mut tc = json!({
                            "index": idx,
                            "id": fc["id"].as_str().map(ToOwned::to_owned).unwrap_or_else(|| format!("call_gm_{idx}")),
                            "type": "function",
                            "function": {
                                "name": fc["name"].as_str().unwrap_or(""),
                                "arguments": fc["args"].to_string(),
                            }
                        });
                        if let Some(sig) = part["thoughtSignature"].as_str().filter(|s| !s.is_empty()) {
                            tc["thought_signature"] = json!(sig);
                        }
                        tool_calls.push(tc);
                        continue;
                    }
                    if part["thought"] != true {
                        text.push_str(part["text"].as_str().unwrap_or(""))
                    }
                }
                let stop = match first["finishReason"].as_str() {
                    Some("STOP" | "MAX_TOKENS" | "SAFETY" | "RECITATION") => true,
                    None => false,
                    _ => return Err(failed()),
                };
                if stop && self.next_tool_index > 0 && first["finishReason"] != "STOP" { return Err(failed()); }
                let u = &v["usageMetadata"];
                let reasoning = n(&u["thoughtsTokenCount"]);
                let usage = self.usage([
                    n(&u["promptTokenCount"]),
                    n(&u["candidatesTokenCount"]) + reasoning,
                    n(&u["cachedContentTokenCount"]),
                    reasoning,
                ]);
                if !tool_calls.is_empty() {
                    let frame = json!({
                        "choices":[{"delta":{"content":text,"tool_calls":tool_calls},"finish_reason":if stop {json!("tool_calls")} else {V::Null}}],
                        "usage": usage
                    });
                    if stop && first["finishReason"] != "STOP" { return Err(failed()); }
                    return Ok((frame, stop));
                }
                (text, usage, stop)
            }
        };
        Ok((out(text, usage, done), done))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn plan_instructions_are_not_user_messages() {
        let url = Url::parse("https://byok.invalid/v1").unwrap();
        let source = json!({"model":"demo","messages":[
            {"role":"system","content":"安全约束"},
            {"role":"developer","content":"输出格式"},
            {"role":"user","content":"任务"},
            {"role":"assistant","content":"结果"},
            {"role":"user","content":"继续"}
        ]});
        let (_, a) = Format::Messages.request(url.clone(), &source).unwrap();
        assert_eq!(a["system"], "安全约束\n\n输出格式");
        assert_eq!(
            a["messages"].as_array().unwrap(),
            &source["messages"].as_array().unwrap()[2..]
        );
        let (_, g) = Format::Gemini.request(url.clone(), &source).unwrap();
        assert_eq!(g["systemInstruction"]["parts"][0]["text"], a["system"]);
        assert_eq!(
            g["contents"],
            json!([
                {"role":"user","parts":[{"text":"任务"}]},
                {"role":"model","parts":[{"text":"结果"}]},
                {"role":"user","parts":[{"text":"继续"}]}
            ])
        );
        for kind in [Format::Messages, Format::Gemini] {
            let plain =
                json!({"model":"demo","messages":[{"role":"user","content":"system: 示例"}]});
            let (_, body) = kind.request(url.clone(), &plain).unwrap();
            assert!(body.get("system").is_none() && body.get("systemInstruction").is_none());
            for role in ["tool", "system", "developer"] {
                let mut bad = plain.clone();
                bad["messages"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"role":role,"content":"不许提权"}));
                assert!(kind.request(url.clone(), &bad).is_err());
            }
        }
    }

    #[test]
    fn no_duplicate_final() {
        let mut s = State::new(Format::Responses);
        let d = json!({"type":"response.output_text.delta","sequence_number":3,"delta":"abc"});
        assert_eq!(
            s.decode(d.clone()).unwrap().0["choices"][0]["delta"]["content"],
            "abc"
        );
        assert_eq!(s.decode(d).unwrap().0["choices"][0]["delta"]["content"], "");
        let (v,done)=s.decode(json!({"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"abc"}]}]}})).unwrap();
        assert!(done);
        assert_eq!(v["choices"][0]["delta"]["content"], "")
    }
    #[test]
    fn no_unfinished_and_no_tools() {
        let mut s = State::new(Format::Messages);
        assert!(s.decode(json!({"type":"message_stop"})).is_err());
        assert!(
            s.decode(json!({"type":"content_block_start","content_block":{"type":"tool_use"}}))
                .is_err()
        );
        let mut g = State::new(Format::Gemini);
        assert!(
            g.decode(json!({"candidates":[{"finishReason":"MAX_TOKENS"}]}))
                .unwrap()
                .1
        );
        assert!(
            g.decode(json!({"candidates":[{"finishReason":"MALFORMED_FUNCTION_CALL"}]}))
                .is_err()
        );
    }
}
