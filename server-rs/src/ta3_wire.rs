//! plan-20261217-kernel：只按旧服务的公开字段投影，拒绝将远端配置中的请求头、密钥和私有端点带入模型。
use super::{
    bad, invalid, dispatch,
    storage::{Login, Snapshot},
};
use crate::{oauth_loopback::Callback, store::*};
use reqwest::{Client, RequestBuilder};
use serde::{Deserialize, de::{self, MapAccess, SeqAccess, Visitor}};
use std::{collections::{BTreeMap,HashSet}, time::Duration};
use zeroize::Zeroizing;

#[derive(Default, Clone)]
pub struct Remote {
    #[cfg(test)]
    pub fixture: Option<(u16, reqwest::Certificate)>,
}

fn text(v: &V, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| match &v[*k] {
        V::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        V::Number(n) if n.is_u64() => Some(n.to_string()),
        _ => None,
    })
}
fn clean(s: &str, n: usize) -> bool {
    !s.is_empty() && s.len() <= n && s.chars().all(|c| !c.is_control())
}
fn ident(s: &str) -> bool {
    clean(s, 180)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
}
fn check(body: &V) -> Result<()> {
    let non_empty_err = |v: Option<&V>| match v {
        None | Some(V::Null) | Some(V::Bool(false)) => false,
        Some(V::String(s)) => {
            let t = s.trim();
            !t.is_empty() && t != "0"
        }
        Some(V::Number(n)) => n.as_i64() != Some(0),
        Some(V::Array(a)) => !a.is_empty(),
        _ => true,
    };
    let failed = body["success"] == false
        || body["serviceSuccess"] == false
        || body
            .get("errors")
            .is_some_and(|v| !v.is_null() && v != &json!([]))
        || non_empty_err(body.get("errorCode"))
        || non_empty_err(body.get("error"))
        || text(body, &["code"]).is_some_and(|v| v != "200" && v != "0");
    if failed {
        let code = text(body, &["errorCode", "code"]).unwrap_or_default();
        let detail = text(body, &["message", "msg", "error_description", "errorDescription", "error"])
            .map(|s| crate::wire::sanitize_error_text(s.as_bytes()))
            .unwrap_or_default();
        let msg = match (code.is_empty(), detail.is_empty()) {
            (false, false) => format!("Ta+3 接口返回业务错误（code={code}）：{detail}"),
            (false, true) => format!("Ta+3 接口返回业务错误（code={code}）"),
            (true, false) => format!("Ta+3 接口返回业务错误：{detail}"),
            (true, true) => "Ta+3 接口返回了未成功状态，请稍后重试或核对账号权限".to_owned(),
        };
        return Err(fail(502, msg));
    }
    Ok(())
}
fn list<'a>(body: &'a V, key: &str) -> Result<&'a Vec<V>> {
    for v in [
        body,
        &body["data"],
        &body["result"],
        &body["data"]["result"],
    ] {
        if let Some(rows) = v.as_array() {
            return Ok(rows);
        }
        for k in [key, "records", "items", "list"] {
            if let Some(rows) = v[k].as_array() {
                return Ok(rows);
            }
        }
    }
    Err(bad())
}
// Private-bearing vendor documents must not silently replace an earlier duplicate
// object key before the credential pass. serde_json still owns size/depth/UTF-8.
struct Unique(V);
impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: de::Deserializer<'de>>(decoder: D) -> std::result::Result<Self,D::Error> {
        struct Document;
        impl<'de> Visitor<'de> for Document {
            type Value=Unique;
            fn expecting(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result {
                f.write_str("unambiguous Ta+3 JSON")
            }
            fn visit_unit<E:de::Error>(self)->std::result::Result<Unique,E>{Ok(Unique(V::Null))}
            fn visit_bool<E:de::Error>(self,v:bool)->std::result::Result<Unique,E>{Ok(Unique(V::from(v)))}
            fn visit_i64<E:de::Error>(self,v:i64)->std::result::Result<Unique,E>{Ok(Unique(V::from(v)))}
            fn visit_u64<E:de::Error>(self,v:u64)->std::result::Result<Unique,E>{Ok(Unique(V::from(v)))}
            fn visit_f64<E:de::Error>(self,v:f64)->std::result::Result<Unique,E>{Ok(Unique(V::from(v)))}
            fn visit_string<E:de::Error>(self,v:String)->std::result::Result<Unique,E>{Ok(Unique(V::String(v)))}
            fn visit_str<E:de::Error>(self,v:&str)->std::result::Result<Unique,E>{self.visit_string(v.to_owned())}
            fn visit_seq<A:SeqAccess<'de>>(self,mut sequence:A)->std::result::Result<Unique,A::Error>{
                let mut values=Vec::new();
                while let Some(Unique(value))=sequence.next_element()? {values.push(value);}
                Ok(Unique(V::Array(values)))
            }
            fn visit_map<A:MapAccess<'de>>(self,mut object:A)->std::result::Result<Unique,A::Error>{
                use serde_json::map::Entry;
                let mut values=serde_json::Map::new();
                while let Some(key)=object.next_key::<String>()? {
                    match values.entry(key) {
                        Entry::Occupied(_)=>return Err(de::Error::custom("duplicate catalogue field")),
                        Entry::Vacant(entry)=>{let Unique(value)=object.next_value()?; entry.insert(value);}
                    }
                }
                Ok(Unique(V::Object(values)))
            }
        }
        decoder.deserialize_any(Document)
    }
}

#[derive(Default)]
struct CredentialEcho {
    values: Vec<Zeroizing<String>>,
    bytes: usize,
}
impl CredentialEcho {
    fn include(&mut self,value:&str)->Result<()> {
        let value=value.trim();
        if value.is_empty(){return Ok(());}
        self.bytes+=value.len();
        if value.len()>16384 || self.bytes>512*1024 || self.values.len()>=2048 {return Err(bad());}
        self.values.push(Zeroizing::new(value.to_owned()));
        Ok(())
    }
    fn collect(&mut self,source:&V)->Result<()> {
        let mut nodes=0;
        let mut pending=vec![source];
        while let Some(value)=pending.pop() {
            nodes+=1;
            match value {
                V::Object(fields)=>{
                    if nodes+pending.len()+fields.len()>100_000{return Err(bad());}
                    for (key,child) in fields {
                        // Include credentials even on unsupported rows or ignored
                        // alternate envelope/role branches before any projection.
                        if key.len()<=32 && matches!(key.to_ascii_lowercase().replace(['_','-'],"").as_str(),
                            "apikey"|"token"|"accesstoken"|"refreshtoken") {
                            match child {
                                V::String(value)=>self.include(value)?,
                                V::Null=>{},
                                _=>return Err(bad()),
                            }
                        }
                        pending.push(child);
                    }
                }
                V::Array(items)=>{
                    if nodes+pending.len()+items.len()>100_000{return Err(bad());}
                    pending.extend(items);
                }
                _=>{}
            }
        }
        Ok(())
    }
    fn echoes(&self,value:&str)->bool {
        self.values.iter().any(|secret|value.contains(secret.as_str()))
    }
}

fn protocol(m: &V, name: &str) -> &'static str {
    if let Some(s) = text(m, &["protocol", "apiProtocol"]) {
        let s = s.to_ascii_lowercase();
        return if s == "deepseek" {
            "deepseek"
        } else if s.starts_with("anthropic") {
            "anthropic"
        } else {
            "openai"
        };
    }
    let id = format!(
        "{} {} {}",
        name,
        text(m, &["provider", "providerName", "modelProvider"]).unwrap_or_default(),
        text(m, &["title", "name"]).unwrap_or_default()
    )
    .to_ascii_lowercase();
    let tokens = id
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .collect::<HashSet<_>>();
    if tokens.contains("deepseek") {
        "deepseek"
    } else if ["claude", "kimi", "anthropic"]
        .iter()
        .any(|k| tokens.contains(k))
        || m["apiBase"]
            .as_str()
            .is_some_and(|s| s.contains("/anthropic"))
    {
        "anthropic"
    } else {
        "openai"
    }
}
pub(super) struct Catalog {
    pub(super) models: Vec<V>,
    pub(super) private: BTreeMap<String,dispatch::Candidate>,
}

fn catalog(assistants: &[V], org: &str, account: &Snapshot, login: &Login, secrets: &CredentialEcho) -> Result<Catalog> {
    use std::collections::btree_map::Entry;
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    let mut private: BTreeMap<String,Option<dispatch::Candidate>> = BTreeMap::new();
    for a in assistants {
        let config = if a["configResult"]["config"].is_object() {
            &a["configResult"]["config"]
        } else {
            &a["config"]
        };
        let mut raw = Vec::<&V>::new();
        for v in [config, a] {
            if let Some(list) = v["models"].as_array().filter(|a| !a.is_empty()) {
                raw.extend(list);
                break;
            }
        }
        if raw.is_empty() {
            for v in [config, a] {
                if let Some(groups) = v["modelsByRole"].as_object() {
                    raw.extend(groups.values().filter_map(V::as_array).flatten());
                    if !raw.is_empty() {
                        break;
                    }
                }
            }
        }
        for m in raw {
            let Some(name) = text(
                m,
                &[
                    "model",
                    "modelName",
                    "modelId",
                    "deployment",
                    "id",
                    "name",
                    "title",
                ],
            ) else {
                continue;
            };
            if !clean(&name, 180) || secrets.echoes(&name) {continue;}
            let first=seen.insert(name.clone());
            if seen.len()>512 {return Err(bad());}
            let kind = protocol(m, &name);
            // 允许个人及组织/团队账号按所选组织派发（DeepSeek 走 OpenAI 兼容通道）
            let candidate = dispatch::candidate(&account.base, &account.alts, m, kind, login.token.as_str());
            match private.entry(name.clone()) {
                Entry::Vacant(slot) => { slot.insert(candidate); }
                Entry::Occupied(mut slot) => {
                    if !slot.get().as_ref().zip(candidate.as_ref()).is_some_and(|(a, b)| a.same(b)) {
                        slot.insert(None);
                    }
                }
            }
            if !first { continue; }
            let context = [
                "contextLength",
                "contextWindow",
                "context_window",
                "maxContextTokens",
                "max_context_tokens",
            ]
            .into_iter()
            .find_map(|k| {
                [&m["completionOptions"], &m["defaultCompletionOptions"], m]
                    .iter()
                    .find_map(|v| v[k].as_u64().filter(|n| (1..=100_000_000).contains(n)))
            })
            .unwrap_or(200000);
            let explicit_media = [
                m.get("isMultimodal"),
                m.get("multimodal"),
                m.get("supportsImages"),
                m.get("supports_images"),
                m.get("vision"),
                m["displayConfig"].get("multimodal"),
                m["capabilities"].get("uploadImage"),
            ]
            .into_iter()
            .flatten()
            .find_map(V::as_bool);
            let media = explicit_media
                .or_else(|| {
                    m["capabilities"]
                        .as_array()
                        .map(|a| a.iter().any(|v| v == "vision" || v == "uploadImage"))
                })
                .or_else(|| crate::providers::meta(&name).and_then(|meta| meta["multimodal"].as_bool()))
                .unwrap_or_else(|| {
                    let lower = name.to_ascii_lowercase();
                    ["gpt-4o", "gpt-4.1", "gpt-5", "claude", "gemini", "vl", "glm-4v", "glm-5", "seed", "vision", "pixtral", "llava", "internvl", "minimax-m3"]
                        .iter()
                        .any(|pat| lower.contains(pat))
                });
            let title = text(m, &["title", "displayName", "name"]).unwrap_or_else(|| name.clone());
            let mut item = json!({
                "name": name,
                "title": title,
                "orgId": org,
                "context_window": context,
                "is_multimodal": media,
                "protocol": kind,
                "apiProtocol": text(m, &["apiProtocol"]).unwrap_or_default(),
                "provider": text(m, &["provider", "providerName", "modelProvider"]).unwrap_or_default(),
                "anthropic": kind == "anthropic",
                "deepseek": kind == "deepseek",
            });
            if let Some(prompt) = [
                m["chatOptions"]["baseAgentSystemMessage"].as_str(),
                m["baseAgentSystemMessage"].as_str(),
                m["systemPrompt"].as_str(),
            ]
            .into_iter()
            .flatten()
            .find(|value| clean(value.trim(), 12000))
            {
                item["systemMessage"] = json!(prompt.trim());
            }
            if let Some(ver) = text(m, &["anthropicVersion", "anthropic_version"]) {
                item["anthropicVersion"] = json!(ver);
            }
            if m["completionOptions"].is_object() || m["defaultCompletionOptions"].is_object() {
                let mut opts = serde_json::Map::new();
                if let Some(d) = m["defaultCompletionOptions"].as_object() { opts.extend(d.clone()); }
                if let Some(c) = m["completionOptions"].as_object() { opts.extend(c.clone()); }
                item["completionOptions"] = V::Object(opts);
            }
            models.push(item);
        }
    }
    let mut private: BTreeMap<_,_> = private.into_iter().filter_map(|(name,value)|value.map(|cap|(name,cap))).collect();
    // Catalogue display is independent of optional bounded dispatch readiness.
    // 超出上限时只保留前 MAX_READY 个候选，不再整批清空（旧回执仍由同步合并保留）。
    if private.len()>dispatch::MAX_READY {
        private = private.into_iter().take(dispatch::MAX_READY).collect();
    }
    Ok(Catalog { models, private })
}
fn project(row: &V, fields: &str) -> Result {
    if !row.is_object() {
        return Err(bad());
    }
    let mut out = json!({});
    for key in fields.split_ascii_whitespace() {
        if let Some(v) = row.get(key) {
            if v.is_boolean()
                || v.is_null()
                || v.is_number()
                || v.as_str().is_some_and(|s| {
                    clean(s, if key == "systemMessage" { 12000 } else { 240 }) || s.is_empty()
                })
            {
                out[key] = v.clone()
            }
        }
    }
    Ok(out)
}
fn project_list(body: &V, key: &str, fields: &str, limit: usize) -> Result<Vec<V>> {
    let items = list(body, key)?;
    if items.len() > limit {
        return Err(bad());
    }
    items.iter().map(|v| project(v, fields)).collect()
}
fn normalize(op: &str, body: &V) -> Result {
    let v = if body["data"].is_object() {
        &body["data"]
    } else {
        body
    };
    match op {
        "quota" => {
            let windows = project_list(
                v,
                "windows",
                "window key label percentUsed windowStartEpochSeconds resetEpochSeconds canOverdraft canReset selfResetEnabled selfResetUsed selfResetMax selfResetRemain selfResetHint resetPending",
                32,
            )?;
            let mut seen = HashSet::new();
            for w in &windows {
                let t = text(w, &["window", "key"]).ok_or_else(bad)?;
                if !matches!(t.as_str(), "DAILY" | "WEEKLY" | "MONTHLY")
                    || !seen.insert(t)
                    || (!w["percentUsed"].is_null() && !w["percentUsed"].is_number())
                {
                    return Err(bad());
                }
            }
            let mut out = json!({"windows":windows});
            if v["serverTimeEpochSeconds"].is_number() {
                out["serverTimeEpochSeconds"] = v["serverTimeEpochSeconds"].clone();
            }
            if v["plan"].is_object() {
                out["plan"] = project(&v["plan"], "planName endEpochSeconds")?;
            }
            if v["concurrency"].is_object() {
                out["concurrency"] = project(&v["concurrency"], "limit")?;
            }
            Ok(out)
        }
        "trend" => {
            let mut out = if v.is_object() {
                project(v, "period startDate endDate")?
            } else {
                json!({})
            };
            let points = project_list(
                v,
                "points",
                "date requestCount tokenCount inputTokenCount outputTokenCount cacheTokenCount reasoningTokenCount avgResponseTime",
                400,
            )?;
            if points.iter().any(|p| {
                !p["date"].is_string()
                    || (!p["tokenCount"].is_number() && !p["requestCount"].is_number())
            }) {
                return Err(bad());
            }
            out["points"] = json!(points);
            Ok(out)
        }
        "model-status" => {
            let rows = list(v, "models")?;
            if rows.len() > 1024 {
                return Err(bad());
            }
            let mut result = Vec::new();
            for m in rows {
                let mut item = project(m, "model displayName hint")?;
                if !item["model"].is_string() && !item["displayName"].is_string() {
                    return Err(bad());
                }
                for (field, keys) in [
                    (
                        "rate",
                        "currentMultiplier tier nextMultiplier nextChangeAt nextTier",
                    ),
                    ("load", "grade latencyP50Ms requestsLastHour"),
                    ("prices", "currency inputPerMtok outputPerMtok"),
                ] {
                    if m[field].is_object() {
                        item[field] = project(&m[field], keys)?;
                    }
                }
                if let Some(reasons) = m["load"]["reasons"].as_array() {
                    item["load"]["reasons"] = json!(
                        reasons.iter().filter_map(V::as_str).filter(|r| clean(r, 80)).take(16).collect::<Vec<_>>()
                    );
                }
                if let Some(p) = m["protocols"].as_array() {
                    item["protocols"] = json!(
                        p.iter()
                            .filter_map(V::as_str)
                            .filter(|v| clean(v, 40))
                            .take(8)
                            .collect::<Vec<_>>()
                    );
                }
                result.push(item)
            }
            let mut out = json!({"models": result});
            if v["generatedAt"].is_string() {
                out["generatedAt"] = v["generatedAt"].clone();
            }
            Ok(out)
        }
        "overdraft" | "reset" if matches!(v["status"].as_str(), Some("APPLIED" | "PENDING")) => {
            Ok(json!({"status":v["status"]}))
        }
        _ => Err(bad()),
    }
}
impl Remote {
    fn endpoint(&self, s: &Snapshot, path: &str, post: bool) -> Result<RequestBuilder> {
        let is_https = s.base.starts_with("https://");
        let mut builder = Client::builder()
            .no_proxy()
            .https_only(is_https)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(6))
            .timeout(Duration::from_secs(16));
        if s.proxy_mode == "custom" && !s.proxy_url.trim().is_empty() {
            if let Ok(proxy) = reqwest::Proxy::all(s.proxy_url.trim()) {
                builder = builder.proxy(proxy);
            }
        } else if matches!(s.proxy_mode.as_str(), "inherit" | "global") {
            if let Some(env_p) = crate::global::http_proxy()
            {
                if let Ok(proxy) = reqwest::Proxy::all(env_p.trim()) {
                    builder = builder.proxy(proxy);
                }
            }
        }
        let base = s.base.clone();
        #[cfg(test)]
        let (builder, base) = match &self.fixture {
            Some((port, cert)) => (
                builder
                    .add_root_certificate(cert.clone())
                    .resolve("byok.invalid", ([127, 0, 0, 1], *port).into()),
                format!("https://byok.invalid:{port}/ta3api"),
            ),
            None => (builder, base),
        };
        let client = builder
            .build()
            .map_err(|err| fail(502, crate::wire::format_net_error("Ta+3 客户端初始化", &err)))?;
        let url = base + path;
        Ok(if post {
            client.post(url)
        } else {
            client.get(url)
        }
        .header("Accept", "application/json"))
    }
    async fn read_response(&self, b: RequestBuilder, private_projection: bool) -> Result {
        self.read_response_scoped(b,private_projection,false).await
    }
    async fn read_response_scoped(&self,b:RequestBuilder,private_projection:bool,catalogue:bool) -> Result {
        let mut r = b
            .send()
            .await
            .map_err(|err| fail(502, crate::wire::format_net_error("Ta+3", &err)))?;
        let status = r.status().as_u16();
        let is_oauth_token = r.url().path().ends_with("/api/oauth/token");
        match status {
            200 | 201 => {}
            400 if is_oauth_token => {
                let mut bytes = Zeroizing::new(Vec::new());
                while let Some(chunk) = r
                    .chunk()
                    .await
                    .map_err(|err| fail(502, crate::wire::format_net_error("Ta+3 读取授权响应", &err)))?
                {
                    if bytes.len() + chunk.len() > 65536 {
                        return Err(fail(502, "Ta+3 授权响应超过大小限制"));
                    }
                    bytes.extend_from_slice(&chunk);
                }
                if serde_json::from_slice::<V>(&bytes).is_ok_and(|v| v["error"] == "invalid_grant") {
                    return Err(fail(401, "Ta+3 授权已失效，请重新登录"));
                }
                let snippet = crate::wire::sanitize_error_text(&bytes);
                return Err(fail(400, crate::wire::format_http_error("Ta+3 授权", 400, &snippet)));
            }
            401 => {
                let snippet = crate::wire::read_error_snippet(&mut r).await;
                let msg = if snippet.is_empty() {
                    "Ta+3 访问令牌未获接受（HTTP 401），请重新登录".to_owned()
                } else {
                    format!("Ta+3 访问令牌未获接受（HTTP 401）：{snippet}")
                };
                return Err(fail(401, msg));
            }
            403 => {
                let snippet = crate::wire::read_error_snippet(&mut r).await;
                let label = if catalogue { "Ta+3 目录接口" } else { "Ta+3" };
                return Err(fail(403, crate::wire::format_http_error(label, 403, &snippet)));
            }
            429 => {
                let snippet = crate::wire::read_error_snippet(&mut r).await;
                return Err(fail(429, crate::wire::format_http_error("Ta+3 请求过于频繁", 429, &snippet)));
            }
            404 | 408 | 500 | 502 | 503 | 504 if catalogue => {
                let snippet = crate::wire::read_error_snippet(&mut r).await;
                return Err(fail(503, crate::wire::format_http_error("Ta+3 目录服务暂不可用", status, &snippet)));
            }
            _ => {
                let snippet = crate::wire::read_error_snippet(&mut r).await;
                return Err(fail(502, crate::wire::format_http_error("Ta+3", status, &snippet)));
            }
        }
        let mut raw = Zeroizing::new(Vec::new());
        while let Some(chunk) = r
            .chunk()
            .await
            .map_err(|err| fail(502, crate::wire::format_net_error("Ta+3 读取响应", &err)))?
        {
            if raw.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err(fail(502, "Ta+3 响应体超过 2 MiB 上限"));
            }
            raw.extend_from_slice(&chunk);
        }
        let body: V = if private_projection {
            serde_json::from_slice::<Unique>(&raw)
                .map_err(|_| fail(502, "Ta+3 返回了无效或含重复字段的 JSON 响应"))?
                .0
        } else {
            serde_json::from_slice(&raw)
                .map_err(|_| fail(502, "Ta+3 返回了无法解析的 JSON 响应"))?
        };
        check(&body)?;
        Ok(body)
    }
    fn parse_login(mut v: V, verifier: Option<&str>, code: Option<&str>, fallback: Option<&Login>) -> Result<Login> {
        let mut secrets = CredentialEcho::default();
        secrets.collect(&v)?;
        let container = if v["data"].is_object() { &mut v["data"] } else { &mut v };
        let label = text(container, &["userName", "user_name", "loginId", "login_id"])
            .or_else(|| fallback.map(|p| p.label.clone()))
            .unwrap_or_else(|| "Ta+3".to_string());
        let org = text(container, &["orgId", "org_id"])
            .or_else(|| fallback.map(|p| p.org.clone()))
            .unwrap_or_else(|| "personal".to_string());
        let expires = match container.get("expires_in").or_else(|| container.get("expiresIn")) {
            None | Some(V::Null) => 0,
            Some(n) => {
                let secs = n
                    .as_i64()
                    .or_else(|| n.as_f64().filter(|f| f.is_finite()).map(|f| f.floor() as i64))
                    .or_else(|| n.as_str()?.trim().parse::<f64>().ok().filter(|f| f.is_finite()).map(|f| f.floor() as i64))
                    .filter(|s| (6..=31536000).contains(s))
                    .ok_or_else(bad)?;
                chrono::Utc::now().timestamp() + secs
            }
        };
        let fields = container.as_object_mut().ok_or_else(bad)?;
        let refresh_token = Zeroizing::new(
            ["refresh_token", "refreshToken"]
                .iter()
                .find_map(|k| fields.remove(*k))
                .and_then(|val| val.as_str().map(str::to_owned))
                .filter(|s| !s.is_empty())
                .or_else(|| fallback.map(|p| p.refresh_token.as_str().to_owned()))
                .unwrap_or_default(),
        );
        let Some(V::String(token)) = ["access_token", "accessToken", "token"]
            .iter()
            .find_map(|k| fields.remove(*k))
        else {
            return Err(bad());
        };
        let token = Zeroizing::new(token);
        if (!refresh_token.is_empty() && !clean(&refresh_token, 16384)) || !clean(&token, 16384)
            || !token.bytes().all(|b| b.is_ascii_graphic())
            || !clean(&label, 160)
            || !ident(&org)
            || secrets.echoes(&label) || secrets.echoes(&org)
            || [Some(token.as_str()), code, verifier]
                .into_iter()
                .flatten()
                .any(|s| !s.is_empty() && (label.contains(s) || org.contains(s)))
        {
            return Err(bad());
        }
        Ok(Login {
            token,
            refresh_token,
            label,
            org,
            expires,
        })
    }
    pub async fn exchange(&self, s: &Snapshot, cb: &mut Callback) -> Result<Login> {
        let code = cb.code().await?;
        let req = self.endpoint(s, "/api/oauth/token", true)?.form(&[
            ("client_id", "ide-vscode"),
            ("grant_type", "authorization_code"),
            ("redirect_uri", cb.uri.as_str()),
            ("code_verifier", cb.verifier.as_str()),
            ("code", code.as_str()),
        ]);
        let v = self.read_response(req, true).await?;
        Self::parse_login(v, Some(cb.verifier.as_str()), Some(code.as_str()), None)
    }
    pub(super) async fn refresh(&self, s: &Snapshot, prior:&Login) -> Result<Login> {
        if prior.refresh_token.is_empty() {
            return Err(fail(401, "本机未保存 Ta+3 续期凭据，请重新登录"));
        }
        let req=self.endpoint(s,"/api/oauth/token",true)?.form(&[
            ("grant_type","refresh_token"),("client_id",s.client_id.as_str()),("refresh_token",prior.refresh_token.as_str())
        ]);
        let data=self.read_response_scoped(req,true,false).await?;
        let mut next=Self::parse_login(data,None,None,Some(prior))?;
        next.org=prior.org.clone();
        Ok(next)
    }
    pub(super) async fn models(&self, s: &Snapshot, login: &Login, alternative:bool, allow_org_fallback:bool) -> Result<(String, Catalog)> {
        let req = |path| {
            self.endpoint(s, path, true).map(|r| {
                r.bearer_auth(login.token.as_str())
                    .header("X-Client-Type", "app")
                    .header("Cache-Control", "no-cache")
            })
        };
        let raw = self
            .read_response_scoped(req("/ai/continue/ide/list-organizations")?,true,true)
            .await?;
        let mut secrets=CredentialEcho::default();
        secrets.include(login.token.as_str())?;
        secrets.collect(&raw)?;
        let mut orgs = list(&raw, "organizations")?
            .iter()
            .filter_map(|v| text(v, &["id", "organizationId"]))
            .collect::<Vec<_>>();
        if orgs.is_empty() {
            orgs.push("personal".into())
        }
        if orgs.len() > 32 {
            return Err(fail(502, "Ta+3 返回的组织数量异常（超过 32 个）"));
        }
        // 优先沿用已保存的登录组织，避免一次同步无故切换 org。
        if let Some(index) = orgs.iter().position(|org| org == &login.org) {
            let current = orgs.remove(index);
            orgs.insert(0, current);
        }
        // plan-errmsg23：仅后台静默续权（allow_org_fallback=false）严守原组织；
        // 用户主动登录/手动同步对齐老版 catalog.py：优先 login.org，若不在列表或无模型/403 则继续扫描其余可用组织。
        if alternative {
            orgs.retain(|org| org!=&login.org);
            if orgs.is_empty() {
                return Err(fail(403, format!("当前账号没有除 {0} 外的其他可用组织", login.org)));
            }
        } else if !allow_org_fallback && login.org!="personal" {
            orgs.retain(|org|org==&login.org);
            if orgs.is_empty(){
                return Err(fail(403, format!("当前组织（{}）不在可用组织列表中，请核对组织后重试", login.org)));
            }
        }
        let mut last_err: Option<Fault> = None;
        for org in &orgs {
            if !ident(org) || secrets.echoes(org) {
                return Err(fail(502, "Ta+3 返回的组织标识格式异常"));
            }
            let data = match self
                .read_response_scoped(req("/ai/continue/ide/list-assistants")?.query(&[("appId", org)]), true,true)
                .await {
                    Ok(value) => value,
                    Err(e @ Fault(status,_)) if (alternative || allow_org_fallback) && matches!(status.as_u16(), 403 | 503) => {
                        last_err = Some(e);
                        continue;
                    }
                    Err(e @ Fault(status,_)) if status.as_u16()==503 => { last_err = Some(e); continue; }
                    Err(e) => return Err(e),
                };
            secrets.collect(&data)?;
            if secrets.echoes(org) || secrets.echoes(&login.org) || secrets.echoes(&login.label) {
                return Err(fail(502, "Ta+3 目录响应异常包含敏感信息，已拒绝写入"));
            }
            let models = catalog(list(&data, "assistants")?, org, s, login, &secrets)?;
            if !models.models.is_empty() { return Ok((org.clone(), models)); }
        }
        if alternative || (!allow_org_fallback && login.org!="personal") {
            return Err(last_err.unwrap_or_else(|| fail(403, "当前账号的可用组织下没有可同步的模型目录")));
        }
        // 回退：不传 appId 拉取默认组织配置（对齐 Python catalog.py:446-455）
        match self.read_response_scoped(req("/ai/continue/ide/list-assistants")?,true,true).await {
            Ok(data) => {
                secrets.collect(&data)?;
                let fallback_org = orgs.first().cloned().unwrap_or_else(|| "personal".into());
                let models = catalog(list(&data, "assistants")?, &fallback_org, s, login, &secrets)?;
                if !models.models.is_empty() { return Ok((fallback_org, models)); }
            }
            Err(e @ Fault(status,_)) if matches!(status.as_u16(), 403 | 503) => { last_err = Some(e); }
            Err(e) => return Err(e),
        }
        Err(last_err.unwrap_or_else(|| fail(409, "Ta+3 所有可用组织下均未返回可同步的对话模型")))
    }
    pub async fn query(
        &self,
        s: &Snapshot,
        login: &Login,
        op: &str,
        args: Vec<(&str, String)>,
    ) -> Result {
        let (path, post) = match op {
            "quota" => ("/ai/v1/quota", false),
            "trend" => ("/ai/v1/quota/trend", false),
            "model-status" => ("/ai/v1/model-status", false),
            "overdraft" => ("/ai/v1/quota/overdraft", true),
            "reset" => ("/ai/v1/quota/reset", true),
            _ => return Err(invalid()),
        };
        let mut req = self
            .endpoint(s, path, post)?
            .bearer_auth(login.token.as_str());
        if login.org != "personal" {
            req = req
                .header("lcappid", &login.org)
                .header("x-app-id", &login.org);
        }
        let body = self
            .read_response_scoped(if post {
                req.form(&args)
            } else {
                req.query(&args)
            },false,true)
            .await?;
        let result = normalize(op, &body)?;
        if result.to_string().contains(login.token.as_str()) {
            return Err(bad());
        }
        Ok(result)
    }
    /// 退出时尽力吊销远端 refresh_token（失败不阻断本机退出）。
    pub async fn revoke(&self, s: &Snapshot, refresh_token: &str) {
        if refresh_token.trim().is_empty() {
            return;
        }
        let Ok(req) = self.endpoint(s, "/api/oauth/revoke", true) else {
            return;
        };
        let _ = req
            .form(&[("client_id", s.client_id.as_str()), ("token", refresh_token)])
            .send()
            .await;
    }
}


#[cfg(test)]
mod private_projection_tests {
    use super::*;

    #[test]
    fn keeps_discarded_rows_in_the_echo_fence_and_rejects_duplicate_keys() {
        let body=json!({"models":[{"apiKey":"llm-synthetic-example","protocol":"unsupported"},
            {"modelName":"label-llm-synthetic-example-example"}],"extra":{"access_token":"fixture-oauth"}});
        let mut values=CredentialEcho::default();
        values.collect(&body).unwrap();
        assert!(values.echoes(body["models"][1]["modelName"].as_str().unwrap()));
        assert!(values.echoes("org-fixture-oauth"));
        assert!(!values.echoes("ordinary-model"));
        assert!(serde_json::from_str::<Unique>(r#"{"models":[{"apiKey":"first","apiKey":"last"}]}"#).is_err());
    }

    #[test]
    fn check_surfaces_business_error_code_and_message() {
        let err = check(&json!({"success": false, "errorCode": "ORG_DENY", "message": "无权访问该组织目录"})).unwrap_err();
        assert_eq!(err.0.as_u16(), 502);
        let msg = err.1["message"].as_str().unwrap();
        assert!(msg.contains("ORG_DENY"), "{msg}");
        assert!(msg.contains("无权访问该组织目录"), "{msg}");
    }
}
