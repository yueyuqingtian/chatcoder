//! plan-20261219-full-parity：多协议（OpenAI Chat / Responses / Anthropic Messages / Gemini / Ollama）工具调用消息投影。
use crate::store::*;

fn parse_data_url(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix("data:")?;
    let (meta, b64) = rest.split_once(',')?;
    let mime = meta.strip_suffix(";base64")?;
    (!mime.is_empty() && !b64.is_empty()).then_some((mime, b64))
}

fn claude_content_blocks(content: &V) -> Vec<V> {
    if let Some(s) = content.as_str() {
        return if s.is_empty() { Vec::new() } else { vec![json!({"type": "text", "text": s})] };
    }
    let mut blocks = Vec::new();
    for part in content.as_array().into_iter().flatten() {
        match part["type"].as_str().unwrap_or("") {
            "text" => {
                if let Some(t) = part["text"].as_str().filter(|s| !s.is_empty()) {
                    blocks.push(json!({"type": "text", "text": t}));
                }
            }
            "image_url" => {
                if let Some(url) = part["image_url"]["url"].as_str()
                    && let Some((mime, data)) = parse_data_url(url)
                {
                    blocks.push(json!({"type": "image", "source": {"type": "base64", "media_type": mime, "data": data}}));
                }
            }
            _ => {}
        }
    }
    blocks
}

fn gemini_content_parts(content: &V) -> Vec<V> {
    if let Some(s) = content.as_str() {
        return if s.is_empty() { Vec::new() } else { vec![json!({"text": s})] };
    }
    let mut parts = Vec::new();
    for part in content.as_array().into_iter().flatten() {
        match part["type"].as_str().unwrap_or("") {
            "text" => {
                if let Some(t) = part["text"].as_str().filter(|s| !s.is_empty()) {
                    parts.push(json!({"text": t}));
                }
            }
            "image_url" => {
                if let Some(url) = part["image_url"]["url"].as_str()
                    && let Some((mime, data)) = parse_data_url(url)
                {
                    parts.push(json!({"inlineData": {"mimeType": mime, "data": data}}));
                }
            }
            _ => {}
        }
    }
    parts
}

pub(crate) fn responses_input(history: &V) -> V {
    let mut items = Vec::new();
    for msg in history.as_array().into_iter().flatten() {
        match msg["role"].as_str().unwrap_or("") {
            "tool" => {
                items.push(json!({
                    "type": "function_call_output",
                    "call_id": msg["tool_call_id"].as_str().unwrap_or(""),
                    "output": msg["content"].as_str().unwrap_or(""),
                }));
            }
            "assistant" if msg["tool_calls"].as_array().is_some_and(|a| !a.is_empty()) => {
                if let Some(text) = msg["content"].as_str().filter(|s| !s.is_empty()) {
                    items.push(json!({"role": "assistant", "content": text}));
                }
                for tc in msg["tool_calls"].as_array().unwrap() {
                    items.push(json!({
                        "type": "function_call",
                        "call_id": tc["id"].as_str().unwrap_or(""),
                        "name": tc["function"]["name"].as_str().unwrap_or(""),
                        "arguments": tc["function"]["arguments"].as_str().unwrap_or("{}"),
                    }));
                }
            }
            "user" if msg["content"].is_array()=>{
                let parts:Vec<V>=msg["content"].as_array().into_iter().flatten().filter_map(|part|{
                    match part["type"].as_str()?{
                        "text"=>Some(json!({"type":"input_text","text":part["text"]})),
                        "image_url"=>Some(json!({"type":"input_image","image_url":part["image_url"]["url"]})),
                        _=>None,
                    }
                }).collect();
                items.push(json!({"role":"user","content":parts}));
            }
            _ => items.push(msg.clone()),
        }
    }
    V::Array(items)
}

pub(crate) fn claude_messages_with_tools(history: &V) -> Result<(Option<String>, Vec<V>)> {
    let mut system = Vec::new();
    let mut out: Vec<V> = Vec::new();
    for msg in history.as_array().into_iter().flatten() {
        match msg["role"].as_str().unwrap_or("") {
            "system" | "developer" => {
                if let Some(t) = msg["content"].as_str().filter(|s| !s.is_empty()) {
                    system.push(t.to_owned());
                }
            }
            "tool" => {
                let block = json!({
                    "type": "tool_result",
                    "tool_use_id": msg["tool_call_id"].as_str().unwrap_or(""),
                    "content": msg["content"].as_str().unwrap_or(""),
                });
                if let Some(last) = out.last_mut()
                    && last["role"] == "user"
                    && last["content"].is_array()
                {
                    last["content"].as_array_mut().unwrap().push(block);
                } else {
                    out.push(json!({"role": "user", "content": [block]}));
                }
            }
            "assistant" => {
                let mut blocks = Vec::new();
                if let Some(t) = msg["content"].as_str().filter(|s| !s.is_empty()) {
                    blocks.push(json!({"type": "text", "text": t}));
                }
                for tc in msg["tool_calls"].as_array().into_iter().flatten() {
                    let parsed: V = tc["function"]["arguments"]
                        .as_str()
                        .and_then(|s| serde_json::from_str(s).ok())
                        .unwrap_or_else(|| json!({}));
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": tc["id"].as_str().unwrap_or(""),
                        "name": tc["function"]["name"].as_str().unwrap_or(""),
                        "input": parsed,
                    }));
                }
                if !blocks.is_empty() {
                    out.push(json!({"role": "assistant", "content": blocks}));
                }
            }
            "user" => {
                if let Some(text) = msg["content"].as_str() {
                    if !text.is_empty() {
                        out.push(json!({"role": "user", "content": text}));
                    }
                } else {
                    let blocks = claude_content_blocks(&msg["content"]);
                    if !blocks.is_empty() {
                        out.push(json!({"role": "user", "content": blocks}));
                    }
                }
            }
            _ => {}
        }
    }
    if out.is_empty() {
        return Err(fail(409, "对话内容不能为空"));
    }
    Ok(((!system.is_empty()).then(|| system.join("\n\n")), out))
}

pub(crate) fn gemini_contents_with_tools(history: &V) -> Result<(Option<String>, Vec<V>)> {
    let mut system = Vec::new();
    let mut contents: Vec<V> = Vec::new();
    let mut push = |role: &str, parts: Vec<V>| {
        if parts.is_empty() {
            return;
        }
        if let Some(last) = contents.last_mut()
            && last["role"] == role
        {
            last["parts"].as_array_mut().unwrap().extend(parts);
        } else {
            contents.push(json!({"role": role, "parts": parts}));
        }
    };
    let mut id_to_name = std::collections::HashMap::<String, String>::new();
    for msg in history.as_array().into_iter().flatten() {
        match msg["role"].as_str().unwrap_or("") {
            "system" | "developer" => {
                if let Some(t) = msg["content"].as_str().filter(|s| !s.is_empty()) {
                    system.push(t.to_owned());
                }
            }
            "user" => {
                let parts = gemini_content_parts(&msg["content"]);
                if !parts.is_empty() {
                    push("user", parts);
                }
            }
            "assistant" => {
                let mut parts = Vec::new();
                if let Some(t) = msg["content"].as_str().filter(|s| !s.is_empty()) {
                    parts.push(json!({"text": t}));
                }
                for tc in msg["tool_calls"].as_array().into_iter().flatten() {
                    let id = tc["id"].as_str().unwrap_or("");
                    let name = tc["function"]["name"].as_str().unwrap_or("");
                    if !id.is_empty() && !name.is_empty() {
                        id_to_name.insert(id.to_owned(), name.to_owned());
                    }
                    let parsed: V = tc["function"]["arguments"]
                        .as_str()
                        .and_then(|s| serde_json::from_str(s).ok())
                        .unwrap_or_else(|| json!({}));
                    let mut fc = json!({"functionCall": {"name": name, "args": parsed}});
                    if let Some(sig) = tc["thought_signature"].as_str().filter(|s| !s.is_empty()) {
                        fc["thoughtSignature"] = json!(sig);
                    }
                    parts.push(fc);
                }
                push("model", parts);
            }
            "tool" => {
                let id = msg["tool_call_id"].as_str().unwrap_or("");
                let name = msg["name"]
                    .as_str()
                    .or_else(|| id_to_name.get(id).map(String::as_str))
                    .unwrap_or("tool");
                let text = msg["content"].as_str().unwrap_or("");
                push(
                    "user",
                    vec![json!({"functionResponse": {"name": name, "response": {"result": text}}})],
                );
            }
            _ => {}
        }
    }
    if contents.is_empty() {
        return Err(fail(409, "对话内容不能为空"));
    }
    Ok(((!system.is_empty()).then(|| system.join("\n\n")), contents))
}
