//! plan-20261219-full-parity：WorkBuddy / Antigravity / Kiro / TRAE 外部账号真实流式对话派发器。
//! 复用各账号保险库既有解密绑定与隔离代理策略；零明文落日志；完整保留 SSE/事件流增量与工具往返能力。
use crate::{
    protocol::Format,
    room_live::key as hex_id,
    store::*,
    wire::{Feed, Reply, SendEnd},
};
use reqwest::{Client, Url, header::HeaderValue};
use std::time::Duration;
use zeroize::Zeroizing;

#[derive(Clone)]
pub enum ExternalAuth {
    WorkBuddy {
        credential:i64,
        base_url: String,
        token: Zeroizing<String>,
        uid: String,
        enterprise: String,
    },
    Antigravity {
        base_url: String,
        token: Zeroizing<String>,
        project: String,
    },
    Kiro {
        region: String,
        token: Zeroizing<String>,
        profile_arn: String,
    },
    Trae {
        base_url: String,
        token: Zeroizing<String>,
        device_id: String,
        machine_id: String,
        app_id: String,
        provider_model_name: Option<String>,
        config_name: Option<String>,
    },
}

#[derive(Clone)]
pub struct ExternalBinding {
    provider:i64,
    model:i64,
    meta:V,
    pub model_name: String,
    pub kind: &'static str,
    pub proxy_mode: String,
    pub proxy_url: String,
    pub auth: ExternalAuth,
}

impl ExternalBinding {
    pub fn format(&self) -> Format {
        match self.auth {
            ExternalAuth::WorkBuddy { .. } => Format::Chat,
            ExternalAuth::Antigravity { .. } => Format::Gemini,
            ExternalAuth::Kiro { .. } | ExternalAuth::Trae { .. } => Format::Chat,
        }
    }
    pub fn supports_tools(&self) -> bool {
        matches!(
            self.auth,
            ExternalAuth::WorkBuddy { .. } | ExternalAuth::Antigravity { .. }
        )
    }
}

// plan-ui06-1 列表对同一账号只核对一次。仅保留不可逆的版本标记，不缓存登录资料或把凭据带入渲染进程。
pub(crate) type Catalog = std::collections::HashMap<(i64,String),Option<String>>;

fn account_version(binding:&ExternalBinding)->String {
    let (token,owner)=match &binding.auth {
        ExternalAuth::WorkBuddy{credential,uid,enterprise,base_url,..} => {
            // plan-auth23-2 轮换令牌不换账号，退出再登录会重新分配凭据编号。
            return crate::plan_doc::hash(json!([binding.kind,binding.proxy_mode,binding.proxy_url,credential,uid,enterprise,base_url]).to_string().as_bytes());
        }
        ExternalAuth::Antigravity{token,project,base_url} => (token,json!([project,base_url])),
        ExternalAuth::Kiro{token,region,profile_arn} => (token,json!([region,profile_arn])),
        ExternalAuth::Trae{token,device_id,machine_id,base_url,app_id,..} => (token,json!([device_id,machine_id,base_url,app_id])),
    };
    let account=json!([binding.kind,binding.proxy_mode,binding.proxy_url,owner]);
    let mut digest=ring::digest::Context::new(&ring::digest::SHA256);
    digest.update(account.to_string().as_bytes());
    digest.update(token.as_bytes());
    crate::plan_doc::hash(digest.finish().as_ref())
}
fn revision(account:&str,pid:i64,mid:i64,name:&str,meta:&V)->String{
    crate::plan_doc::hash(json!(["external_v1",account,pid,mid,name,meta]).to_string().as_bytes())
}
pub(crate) fn catalog_revision(c:&Connection,cache:&mut Catalog,row:&V,meta:&V)->Option<String>{
    if row["is_active"]!=true||row["provider_active"]!=true||row["has_api_key"]==true||
        row["base_url"].as_str().is_some_and(|v|!v.is_empty())||
        (row["api_format"]=="trae"&&row["trae_available"]!=true){return None;}
    let pid=row["provider_id"].as_i64()?;
    let mid=row["id"].as_i64()?;
    let kind=row["api_format"].as_str()?;
    let version=cache.entry((pid,kind.to_owned())).or_insert_with(||{
        let binding=select(c,mid).ok()??;
        Some(account_version(&binding))
    }).as_deref()?;
    Some(revision(version,pid,mid,row["name"].as_str()?,meta))
}

impl ExternalBinding {
    pub(crate) fn stamp(&self)->String {
        revision(&account_version(self),self.provider,self.model,&self.model_name,&self.meta)
    }
    pub(crate) fn intent(&self,c:&Connection,sid:i64,session:&V,body:&V)->Result<String>{
        let project=session["project_id"].as_i64().ok_or_else(||fail(409,"请先选择项目"))?;
        if session["status"]!="active" || session["model_id"]!=self.model ||
           body["model_id"]!=self.model || body["project_id"]!=project || body["provider_revision"]!=self.stamp() ||
           !c.query_row("SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1 AND NOT archived)",[project],|r|r.get::<_,bool>(0))? {
            return Err(fail(409,"项目、模型或账号已变化，请刷新后重试"));
        }
        crate::provider_transport::request_number(c,sid,body)
    }
}

pub fn select(c: &Connection, mid: i64) -> Result<Option<ExternalBinding>> {
    let row = c
        .query_row(
            "SELECT m.provider_id,m.name,m.api_format,m.trae_meta,coalesce(p.proxy_mode,'direct'),coalesce(p.proxy_url,'') FROM models m
             JOIN providers p ON p.id=m.provider_id
             WHERE m.id=?1 AND m.is_active=1 AND p.is_active=1
               AND m.api_format=p.api_format AND coalesce(m.api_key,'')='' AND coalesce(m.base_url,'')=''
               AND (m.api_format!='trae' OR json_extract(m.trae_meta,'$.is_available')=1)
               AND m.api_format IN ('workbuddy','antigravity','kiro','trae')",
            [mid],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((pid, model_name, fmt, trae_meta_raw, proxy_mode, proxy_url)) = row else {
        return Ok(None);
    };
    let trae_meta = trae_meta_raw.as_deref().and_then(|s| serde_json::from_str::<V>(&s).ok());
    let (kind, auth) = match fmt.as_str() {
        "workbuddy" => ("workbuddy", crate::workbuddy::resolve_send(c, pid, None)?),
        "antigravity" => ("antigravity", crate::antigravity::resolve_send(c, pid)?),
        "kiro" => ("kiro", crate::kiro::resolve_send(c, pid)?),
        "trae" => ("trae", crate::trae::resolve_send(c, pid, trae_meta.as_ref())?),
        _ => return Ok(None),
    };
    Ok(Some(ExternalBinding {
        provider:pid,model:mid,meta:V::from(trae_meta_raw),
        model_name,
        kind,
        proxy_mode,
        proxy_url,
        auth,
    }))
}

fn build_client(proxy_mode: &str, proxy_url: &str) -> Result<Client> {
    let mut b = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(Duration::from_secs(90))
        .timeout(Duration::from_secs(600));
    match proxy_mode {
        "custom" if !proxy_url.trim().is_empty() => {
            if let Ok(p) = reqwest::Proxy::all(proxy_url.trim()) {
                b = b.proxy(p);
            }
        }
        "inherit" | "global" => {
            if let Some(raw) = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
                .iter()
                .filter_map(|k| std::env::var(k).ok())
                .find(|v| !v.trim().is_empty())
                && let Ok(p) = reqwest::Proxy::all(raw.trim())
            {
                b = b.proxy(p);
            }
        }
        _ => {}
    }
    b.build()
        .map_err(|_| fail(500, "外部模型客户端初始化失败"))
}

fn build_workbuddy_request(base: &str, token: &str, uid: &str, enterprise: &str, req: &V) -> Result<(Url, reqwest::header::HeaderMap, V)> {
    let root = base.trim_end_matches('/');
    let url = Url::parse(&format!("{root}/v2/chat/completions")).map_err(|_| fail(400, "WorkBuddy 地址无效"))?;
    let domain = url.host_str().unwrap_or("copilot.tencent.com").to_owned();
    let req_id = hex_id()?;
    let mut headers = reqwest::header::HeaderMap::new();
    let mut auth = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| fail(401, "令牌格式无效"))?;
    auth.set_sensitive(true);
    headers.insert("authorization", auth);
    for (k, v) in [
        ("content-type", "application/json"),
        ("accept", "text/event-stream, application/json"),
        ("x-domain", domain.as_str()),
        ("x-product", "SaaS"),
        ("x-request-id", req_id.as_str()),
        ("x-conversation-message-id", req_id.as_str()),
        ("x-agent-intent", "craft"),
        ("x-ide-type", "CLI"),
        ("x-ide-name", "workbuddy-desktop"),
        ("x-ide-version", "1.0.0"),
        ("x-private-data", "false"),
        ("user-agent", "WorkBuddy/5.3.14 WorkBuddy/5.3.14 CLI/2.115.0"),
    ] {
        if let Ok(hv) = HeaderValue::from_str(v) {
            headers.insert(k, hv);
        }
    }
    if let Ok(cid) = hex_id()
        && let Ok(hv) = HeaderValue::from_str(&cid)
    {
        headers.insert("x-conversation-id", hv);
    }
    if let Ok(crid) = hex_id()
        && let Ok(hv) = HeaderValue::from_str(&crid)
    {
        headers.insert("x-conversation-request-id", hv);
    }
    if !uid.is_empty()
        && let Ok(hv) = HeaderValue::from_str(&percent_encoding::utf8_percent_encode(uid, percent_encoding::NON_ALPHANUMERIC).to_string())
    {
        headers.insert("x-user-id", hv);
    }
    if !enterprise.is_empty()
        && let Ok(hv) = HeaderValue::from_str(enterprise.trim())
    {
        headers.insert("x-enterprise-id", hv.clone());
        headers.insert("x-tenant-id", hv);
    }
    let mut body = req.clone();
    body["stream"] = json!(true);
    Ok((url, headers, body))
}

fn build_antigravity_request(base: &str, token: &str, project: &str, model: &str, req: &V) -> Result<(Url, reqwest::header::HeaderMap, V)> {
    let url = Url::parse(&format!("{}/v1internal:streamGenerateContent?alt=sse", base.trim_end_matches('/')))
        .map_err(|_| fail(400, "Antigravity 地址无效"))?;
    let mut headers = reqwest::header::HeaderMap::new();
    let mut auth = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| fail(401, "令牌格式无效"))?;
    auth.set_sensitive(true);
    headers.insert("authorization", auth);
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    headers.insert("accept", HeaderValue::from_static("text/event-stream"));
    let (system, contents) = crate::protocol_tools::gemini_contents_with_tools(&req["messages"])?;
    let mut inner = json!({"contents": contents});
    if let Some(sys) = system {
        inner["systemInstruction"] = json!({"parts": [{"text": sys}]});
    }
    if let Some(tools) = req["tools"].as_array().filter(|a| !a.is_empty()) {
        let decls: Vec<V> = tools
            .iter()
            .filter_map(|t| {
                let f = &t["function"];
                let name = f["name"].as_str()?;
                Some(json!({"name": name, "description": f["description"], "parameters": f["parameters"]}))
            })
            .collect();
        if !decls.is_empty() {
            inner["tools"] = json!([{"functionDeclarations": decls}]);
        }
    }
    let mut gen_cfg = json!({});
    if let Some(temp) = req.get("temperature") {
        gen_cfg["temperature"] = temp.clone();
    }
    if let Some(max_tok) = req["max_tokens"].as_i64().filter(|n| *n > 0) {
        gen_cfg["maxOutputTokens"] = json!(max_tok);
    }
    inner["generationConfig"] = gen_cfg;
    let body = json!({
        "project": project,
        "model": model,
        "requestId": format!("req_{}", hex_id()?),
        "userAgent": "antigravity",
        "request": inner,
    });
    Ok((url, headers, body))
}

fn build_kiro_request(region: &str, token: &str, profile_arn: &str, model: &str, req: &V) -> Result<(Url, reqwest::header::HeaderMap, V)> {
    let url = Url::parse(&format!("https://q.{region}.amazonaws.com/generateAssistantResponse"))
        .map_err(|_| fail(400, "Kiro 区域地址无效"))?;
    let mut headers = reqwest::header::HeaderMap::new();
    let mut auth = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| fail(401, "令牌格式无效"))?;
    auth.set_sensitive(true);
    headers.insert("authorization", auth);
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    let ua = format!("aws-sdk-js/1.0.34 ua/2.1 os/{} api/codewhispererstreaming#1.0.34 m/E KiroIDE-0.11.63", std::env::consts::OS);
    if let Ok(hv) = HeaderValue::from_str(&ua) {
        headers.insert("user-agent", hv.clone());
        headers.insert("x-amz-user-agent", hv);
    }
    let msgs = req["messages"].as_array().cloned().unwrap_or_default();
    let mut history = Vec::new();
    let mut last_user = String::new();
    for (idx, m) in msgs.iter().enumerate() {
        let content = m["content"].as_str().unwrap_or("");
        let is_last = idx + 1 == msgs.len();
        match m["role"].as_str().unwrap_or("") {
            "user" if is_last => last_user = content.to_owned(),
            "user" | "system" | "developer" => history.push(json!({
                "userInputMessage": {"content": content, "modelId": model, "origin": "AI_EDITOR"}
            })),
            "assistant" => history.push(json!({
                "assistantResponseMessage": {"content": content}
            })),
            _ => {}
        }
    }
    if last_user.is_empty() {
        last_user = msgs
            .last()
            .and_then(|m| m["content"].as_str())
            .unwrap_or("")
            .to_owned();
    }
    let body = json!({
        "conversationState": {
            "agentTaskType": "vibe",
            "chatTriggerType": "MANUAL",
            "conversationId": hex_id()?,
            "currentMessage": {
                "userInputMessage": {"content": last_user, "modelId": model, "origin": "AI_EDITOR"}
            },
            "history": history,
        },
        "profileArn": profile_arn,
    });
    Ok((url, headers, body))
}

fn build_trae_request(
    base: &str,
    token: &str,
    device_id: &str,
    machine_id: &str,
    model_name: &str,
    config_name: &str,
    req: &V,
) -> Result<(Url, reqwest::header::HeaderMap, V)> {
    let url = Url::parse(&format!("{}/api/agent/v3/llm_utils_chat", base.trim_end_matches('/')))
        .map_err(|_| fail(400, "TRAE 地址无效"))?;
    let mut headers = reqwest::header::HeaderMap::new();
    let mut jwt = HeaderValue::from_str(token).map_err(|_| fail(401, "令牌格式无效"))?;
    jwt.set_sensitive(true);
    headers.insert("x-cloudide-token", jwt.clone());
    headers.insert("authorization", HeaderValue::from_str(&format!("Cloud-IDE-JWT {token}")).map_err(|_| fail(401, "令牌格式无效"))?);
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    headers.insert("accept", HeaderValue::from_static("text/event-stream"));
    if let Ok(hv) = HeaderValue::from_str(device_id) {
        headers.insert("x-device-id", hv);
    }
    if let Ok(hv) = HeaderValue::from_str(machine_id) {
        headers.insert("x-machine-id", hv);
    }
    let messages = req["messages"].as_array().cloned().unwrap_or_default();
    let query_blocks: Vec<V> = messages
        .iter()
        .filter_map(|m| m["content"].as_str().filter(|s| !s.is_empty()))
        .map(|s| json!({"type": "text", "data": {"content": s}}))
        .collect();
    let body = json!({
        "session_id": hex_id()?,
        "message_id": hex_id()?,
        "message_content": messages,
        "model_name": model_name,
        "config_name": config_name,
        "model_auto_selection": {"strategy": "manual", "manual_config_name": config_name},
        "agent_type": "solo_agent_lite",
        "agent_id": "solo_agent_lite",
        "function": "chat",
        "query": serde_json::to_string(&query_blocks).unwrap_or_else(|_| "[]".into()),
    });
    Ok((url, headers, body))
}

/// 从 Kiro AWS Event Stream 二进制/文本混杂帧中提取完整 JSON 对象（如 `{"content":"..."}`）。
fn extract_json_objects(buf: &mut String) -> Vec<V> {
    let mut found = Vec::new();
    let mut start = 0usize;
    let bytes = buf.as_bytes();
    while let Some(rel) = bytes[start..].iter().position(|&b| b == b'{') {
        let abs = start + rel;
        let mut depth = 0i32;
        let mut in_str = false;
        let mut esc = false;
        let mut end = None;
        for (off, &b) in bytes[abs..].iter().enumerate() {
            if in_str {
                if esc {
                    esc = false;
                } else if b == b'\\' {
                    esc = true;
                } else if b == b'"' {
                    in_str = false;
                }
                continue;
            }
            match b {
                b'"' => in_str = true,
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        end = Some(abs + off + 1);
                        break;
                    }
                }
                _ => {}
            }
        }
        let Some(stop) = end else {
            break;
        };
        if let Ok(val) = serde_json::from_str::<V>(&buf[abs..stop]) {
            found.push(val);
        }
        start = stop;
    }
    if start > 0 {
        buf.drain(..start);
    }
    found
}

fn emit_delta(stream: &mut Reply, feed: &Feed, thinking: bool, text: &str) {
    if text.is_empty() {
        return;
    }
    stream
        .first
        .get_or_insert_with(|| feed.started.elapsed().as_millis() as i64);
    let event = if thinking {
        stream.thinking.push_str(text);
        "thinking.delta"
    } else {
        stream.text.push_str(text);
        "token.delta"
    };
    feed.emit(event, json!({"agent_id": feed.agent, "delta": text}));
}

async fn active_binding(db:&Db,binding:&ExternalBinding)->Result<ExternalBinding>{
    let mid=binding.model;
    let stamp=binding.stamp();
    db.run(false,move |c|select(c,mid)?.filter(|b|b.stamp()==stamp)
        .ok_or_else(||fail(409,"WorkBuddy 账号或模型已切换，请刷新后重试"))).await
}

pub(crate) async fn send_external(
    db: Option<&Db>,
    binding: &ExternalBinding,
    req: &V,
    stream: &mut Reply,
    feed: &Feed,
    mut host_closing: impl FnMut() -> bool + Send,
) -> Result<SendEnd> {
    let client = build_client(&binding.proxy_mode, &binding.proxy_url)?;
    let current;
    let binding=if let Some(db)=db.filter(|_|binding.kind=="workbuddy"){
        current=active_binding(db,binding).await?;
        &current
    }else{binding};
    let (url, headers, body) = match &binding.auth {
        ExternalAuth::WorkBuddy { base_url, token, uid, enterprise,.. } => {
            build_workbuddy_request(base_url, token.as_str(), uid, enterprise, req)?
        }
        ExternalAuth::Antigravity { base_url, token, project } => {
            build_antigravity_request(base_url, token.as_str(), project, &binding.model_name, req)?
        }
        ExternalAuth::Kiro { region, token, profile_arn } => {
            build_kiro_request(region, token.as_str(), profile_arn, &binding.model_name, req)?
        }
        ExternalAuth::Trae {
            base_url, token, device_id, machine_id, provider_model_name, config_name, ..
        } => {
            let cfg = config_name.as_deref().unwrap_or(&binding.model_name);
            let mname = provider_model_name.as_deref().unwrap_or(cfg);
            build_trae_request(base_url, token.as_str(), device_id, machine_id, mname, cfg, req)?
        }
    };
    if host_closing() {
        return Ok(SendEnd::HostClosing);
    }
    let mut resp = client
        .post(url)
        .headers(headers)
        .json(&body)
        .send()
        .await
        .map_err(|err| fail(502, crate::wire::format_net_error(&binding.kind, &err)))?;
    if let (Some(db),ExternalAuth::WorkBuddy {credential,token,uid,enterprise,..})=(db,&binding.auth) {
        if resp.status().as_u16()==401 {
            // plan-auth23-2 尚未消费响应流，仅对明确未授权的请求重建一次请求头。
            crate::workbuddy::recover_send(db,binding.provider,*credential,token,uid,enterprise).await
                .map_err(|e|if e.0.as_u16()==401 {e} else {
                    let detail = e.1["message"].as_str().unwrap_or("");
                    fail(409, if detail.is_empty() { "WorkBuddy 续期未完成，已保留账号，请稍后重试".to_owned() } else { format!("WorkBuddy 续期未完成（{detail}），已保留账号") })
                })?;
            let next=active_binding(db,binding).await?;
            let ExternalAuth::WorkBuddy{base_url,token,uid,enterprise,..}=&next.auth else {return Err(fail(409,"WorkBuddy 账号已变化"));};
            let (url,headers,body)=build_workbuddy_request(base_url,token,uid,enterprise,req)?;
            if host_closing(){return Ok(SendEnd::HostClosing);}
            resp=client.post(url).headers(headers).json(&body).send().await
                .map_err(|err|fail(409,crate::wire::format_net_error("WorkBuddy 续期后", &err)))?;
            if !resp.status().is_success(){
                let status = resp.status().as_u16();
                let snippet = crate::wire::read_error_snippet(&mut resp).await;
                return Err(fail(status, crate::wire::format_http_error("WorkBuddy 续期后", status, &snippet)));
            }
        }
        if resp.status().as_u16()==403 {
            let snippet = crate::wire::read_error_snippet(&mut resp).await;
            return Err(fail(403, crate::wire::format_http_error("WorkBuddy 权限校验", 403, &snippet)));
        }
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let snippet = crate::wire::read_error_snippet(&mut resp).await;
        let mut err = fail(
            if status >= 400 { status } else { 502 },
            crate::wire::format_http_error(&binding.kind, status, &snippet),
        );
        err.1["http_status"] = json!(status);
        if !snippet.is_empty() {
            err.1["upstream_detail"] = json!(snippet);
        }
        return Err(err);
    }
    if matches!(binding.auth, ExternalAuth::Kiro { .. }) {
        let mut raw = String::new();
        while let Some(chunk) = resp.chunk().await.map_err(|err| fail(502, crate::wire::format_net_error("Kiro", &err)))? {
            raw.push_str(&String::from_utf8_lossy(&chunk));
            for obj in extract_json_objects(&mut raw) {
                if let Some(t) = obj["content"].as_str() {
                    emit_delta(stream, feed, false, t);
                } else if let Some(t) = obj["assistantResponseEvent"]["content"].as_str() {
                    emit_delta(stream, feed, false, t);
                } else if let Some(t) = obj["reasoningContentEvent"]["content"].as_str() {
                    emit_delta(stream, feed, true, t);
                } else if let Some(u) = obj.get("usage").filter(|x| x.is_object()) {
                    stream.usage = u.clone();
                }
            }
        }
        if stream.text.is_empty() {
            return Err(fail(502, "Kiro 未返回有效内容"));
        }
        return Ok(SendEnd::Complete);
    }
    let mut sse_buf = Vec::new();
    let mut data_buf = String::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|err| fail(502, crate::wire::format_net_error(&binding.kind, &err)))?
    {
        sse_buf.extend_from_slice(&chunk);
        while let Some(pos) = sse_buf.iter().position(|&b| b == b'\n') {
            let line_bytes = sse_buf.drain(..=pos).collect::<Vec<_>>();
            let line = String::from_utf8_lossy(&line_bytes);
            let line = line.trim_end_matches(&['\r', '\n'][..]);
            if line.is_empty() {
                if !data_buf.is_empty() {
                    let payload = data_buf.trim().to_owned();
                    data_buf.clear();
                    if payload == "[DONE]" {
                        break;
                    }
                    if let Ok(mut parsed) = serde_json::from_str::<V>(&payload) {
                        match &binding.auth {
                            ExternalAuth::Antigravity { .. } => {
                                if let Some(inner) = parsed.get_mut("response").map(V::take) {
                                    parsed = inner;
                                }
                                stream.apply_decoded_value(parsed, feed)?;
                            }
                            ExternalAuth::WorkBuddy { .. } => {
                                stream.apply_decoded_value(parsed, feed)?;
                            }
                            ExternalAuth::Trae { .. } => {
                                if let Some(t) = parsed["text"]
                                    .as_str()
                                    .or_else(|| parsed["content"].as_str())
                                    .or_else(|| parsed["delta"].as_str())
                                    .or_else(|| parsed["data"]["content"].as_str())
                                {
                                    emit_delta(stream, feed, false, t);
                                } else if let Some(t) = parsed["reasoning"]
                                    .as_str()
                                    .or_else(|| parsed["thinking"].as_str())
                                {
                                    emit_delta(stream, feed, true, t);
                                }
                            }
                            ExternalAuth::Kiro { .. } => {}
                        }
                    }
                }
            } else if let Some(rest) = line.strip_prefix("data:") {
                if !data_buf.is_empty() {
                    data_buf.push('\n');
                }
                data_buf.push_str(rest.trim_start());
            }
        }
    }
    if stream.text.is_empty() && !stream.batch.ready {
        return Err(fail(502, format!("{} 未返回有效内容", binding.kind)));
    }
    Ok(SendEnd::Complete)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn extract_json_objects_parses_kiro_stream_chunks() {
        let mut buf = "binary-hdr{\"content\":\"hi \"}junk{\"reasoningContentEvent\":{\"content\":\"think\"}}{\"incomplete".to_owned();
        let items = extract_json_objects(&mut buf);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["content"], "hi ");
        assert_eq!(items[1]["reasoningContentEvent"]["content"], "think");
        assert!(buf.contains("{\"incomplete"));
    }
    #[test]
    fn workbuddy_request_includes_cli_headers() {
        let (url, headers, body) = build_workbuddy_request(
            "https://copilot.tencent.com",
            "tok_demo",
            "uid123",
            "ent1",
            &json!({"model":"claude-sonnet-4","messages":[{"role":"user","content":"hi"}]}),
        )
        .unwrap();
        assert_eq!(url.as_str(), "https://copilot.tencent.com/v2/chat/completions");
        assert_eq!(headers["x-user-id"], "uid123");
        assert_eq!(headers["x-enterprise-id"], "ent1");
        assert_eq!(body["stream"], true);
    }
}
