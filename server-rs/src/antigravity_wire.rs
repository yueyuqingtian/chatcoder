//! plan-20261217-kernel：仅使用显式配置的 OAuth 客户端。身份取自已授权的用户信息端点，不采信本地未验签的声明。
use super::{bad, changed, invalid};
use crate::{key_vault, oauth_loopback::Callback, store::*};
use reqwest::{Client, RequestBuilder, Url};
use std::{collections::BTreeSet, time::Duration};
use zeroize::Zeroizing;

pub const GATEWAY: &str = "https://daily-cloudcode-pa.googleapis.com";
const SCOPES: &str = "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile openid";
// plan-r0108-1：对齐老版 server/app/auth/antigravity/token.py，CloudCode 网关缺这三项头会直接返回 HTTP 400。
const CLOUDCODE_UA: &str = "antigravity/hub/2.32.1 (aidev_client; os_type=windows; arch=amd64; cl=1021296516)";
const CLOUDCODE_API_CLIENT: &str = "google-cloud-sdk vscode_cloudshelleditor/0.1";
const CLOUDCODE_METADATA: &str = r#"{"ideType":"ANTIGRAVITY","platform":"WINDOWS_AMD64","pluginType":"GEMINI"}"#;
pub struct ClientConfig {
    pub id: String,
    pub secret: Zeroizing<String>,
}
pub fn configured() -> Option<ClientConfig> {
    let id = std::env::var("CHATCODER_ANTIGRAVITY_CLIENT_ID").ok()?;
    let secret = Zeroizing::new(std::env::var("CHATCODER_ANTIGRAVITY_CLIENT_SECRET").ok()?);
    if !id.ends_with(".apps.googleusercontent.com") || !valid(&id, 240) || !valid(&secret, 512) {
        return None;
    }
    Some(ClientConfig { id, secret })
}
fn valid(s: &str, n: usize) -> bool {
    !s.is_empty() && s.len() <= n && s.bytes().all(|c| c.is_ascii_graphic())
}
fn tag(s: &str) -> bool {
    valid(s, 180)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b))
}
fn plain(v: &V) -> Option<&str> {
    v.as_str()
        .filter(|s| !s.is_empty() && s.len() <= 240 && !s.chars().any(char::is_control))
}
fn now() -> i64 {
    chrono::Utc::now().timestamp()
}
pub struct Login {
    token: Zeroizing<String>,
    refresh_token: Zeroizing<String>,
    pub email: String,
    pub uid: String,
    pub project: String,
    pub tier: String,
    pub expires: i64,
}
impl Login {
    pub fn bearer(&self) -> &str {
        self.token.as_str()
    }
    pub fn has_refresh_token(&self) -> bool {
        !self.refresh_token.is_empty()
    }
    pub fn valid(&self) -> Result<()> {
        // 凭证永久有效：保存后的 Antigravity 授权不再按本地过期时间拦截。
        Ok(())
    }
    pub fn seal(&self, context: &str) -> Result<Zeroizing<Vec<u8>>> {
        self.valid()?;
        let data = if self.refresh_token.is_empty() {
            Zeroizing::new(format!(
                "{}\n{}\n{}\n{}\n{}\n{}",
                self.token.as_str(),
                self.uid,
                self.email,
                self.project,
                self.tier,
                self.expires
            ))
        } else {
            Zeroizing::new(format!(
                "{}\n{}\n{}\n{}\n{}\n{}\n{}",
                self.token.as_str(),
                self.uid,
                self.email,
                self.project,
                self.tier,
                self.expires,
                self.refresh_token.as_str()
            ))
        };
        key_vault::wrap_profile(context, data.as_bytes())
    }
    pub fn open(context: &str, bytes: &[u8]) -> Result<Self> {
        let data = key_vault::unwrap_profile(context, bytes)?;
        let mut it = std::str::from_utf8(&data)
            .map_err(|_| changed())?
            .split('\n');
        let mut take = || it.next().map(str::to_string).ok_or_else(changed);
        let token = Zeroizing::new(take()?);
        let uid = take()?;
        let email = take()?;
        let project = take()?;
        let tier = take()?;
        let expires = take()?.parse().map_err(|_| changed())?;
        let refresh_token = Zeroizing::new(it.next().map(str::to_string).unwrap_or_default());
        if it.next().is_some() {
            return Err(changed());
        }
        let row = Self {
            token,
            refresh_token,
            uid,
            email,
            project,
            tier,
            expires,
        };
        row.valid()?;
        Ok(row)
    }
}
impl ClientConfig {
    pub fn url(&self, cb: &Callback) -> Result<String> {
        let mut url = Url::parse("https://accounts.google.com/o/oauth2/auth").map_err(|_| bad())?;
        url.query_pairs_mut()
            .append_pair("client_id", &self.id)
            .append_pair("redirect_uri", &cb.uri)
            .append_pair("response_type", "code")
            .append_pair("scope", SCOPES)
            .append_pair("access_type", "offline")
            .append_pair("prompt", "consent")
            .append_pair("code_challenge", &cb.challenge())
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &cb.state);
        Ok(url.into())
    }
}
#[derive(Default, Clone)]
pub struct Remote {
    #[cfg(test)]
    pub fixture: Option<(u16, reqwest::Certificate)>,
}
impl Remote {
    pub fn config(&self) -> Result<ClientConfig> {
        #[cfg(test)]
        if self.fixture.is_some() {
            return Ok(ClientConfig {
                id: "test.apps.googleusercontent.com".into(),
                secret: Zeroizing::new("synthetic-client".into()),
            });
        }
        configured().ok_or_else(|| fail(503, "宿主未提供 Google 桌面 OAuth 配置"))
    }
    fn request(&self, path: &str, post: bool) -> Result<RequestBuilder> {
        let mut b = Client::builder()
            .no_proxy()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(12));
        let is_fixture = {
            #[cfg(test)]
            { self.fixture.is_some() }
            #[cfg(not(test))]
            { false }
        };
        if !is_fixture
            && let Some(env_p) = crate::global::http_proxy()
            && let Ok(proxy) = reqwest::Proxy::all(env_p.trim())
        {
            b = b.proxy(proxy);
        }
        let url = match path {
            "token" => "https://oauth2.googleapis.com/token".into(),
            "userinfo" => "https://openidconnect.googleapis.com/v1/userinfo".into(),
            _ => format!("{GATEWAY}/v1internal:{path}"),
        };
        #[cfg(test)]
        let (b, url) = match &self.fixture {
            None => (b, url),
            Some((port, cert)) => (
                b.add_root_certificate(cert.clone())
                    .resolve("byok.invalid", ([127, 0, 0, 1], *port).into()),
                format!(
                    "https://byok.invalid:{port}/{}",
                    url.trim_start_matches("https://")
                ),
            ),
        };
        let client = b
            .build()
            .map_err(|err| fail(502, crate::wire::format_net_error("Google 客户端初始化", &err)))?;
        let req = if post {
            client.post(url)
        } else {
            client.get(url)
        };
        Ok(if matches!(path, "token" | "userinfo") {
            req
        } else {
            req.header("User-Agent", CLOUDCODE_UA)
                .header("X-Goog-Api-Client", CLOUDCODE_API_CLIENT)
                .header("Client-Metadata", CLOUDCODE_METADATA)
        })
    }
    async fn send(&self, request: RequestBuilder) -> Result {
        let mut response = request
            .send()
            .await
            .map_err(|err| fail(502, crate::wire::format_net_error("Google/Antigravity", &err)))?;
        let status = response.status().as_u16();
        match status {
            200 => {}
            401 | 403 => {
                let snippet = crate::wire::read_error_snippet(&mut response).await;
                return Err(fail(401, crate::wire::format_http_error("Google 授权无效或权限不足", status, &snippet)));
            }
            429 => {
                let snippet = crate::wire::read_error_snippet(&mut response).await;
                return Err(fail(429, crate::wire::format_http_error("Google 请求过于频繁", status, &snippet)));
            }
            _ => {
                let snippet = crate::wire::read_error_snippet(&mut response).await;
                return Err(fail(502, crate::wire::format_http_error("Google/Antigravity", status, &snippet)));
            }
        }
        let mut raw = Zeroizing::new(Vec::new());
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|err| fail(502, crate::wire::format_net_error("Google/Antigravity 读取响应", &err)))?
        {
            if raw.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err(fail(502, "Google/Antigravity 响应体超过 2 MiB 上限"));
            }
            raw.extend_from_slice(&chunk);
        }
        let v: V = serde_json::from_slice(&raw)
            .map_err(|_| fail(502, "Google/Antigravity 返回了无法解析的 JSON 响应"))?;
        if !v.is_object() || !v["error"].is_null() {
            let detail = v["error_description"]
                .as_str()
                .or_else(|| v["error"]["message"].as_str())
                .or_else(|| v["error"].as_str())
                .map(|s| crate::wire::sanitize_error_text(s.as_bytes()))
                .unwrap_or_default();
            return Err(fail(
                502,
                if detail.is_empty() {
                    "Google/Antigravity 返回了错误响应".to_owned()
                } else {
                    format!("Google/Antigravity 返回错误：{detail}")
                },
            ));
        }
        Ok(v)
    }
    pub async fn exchange(&self, cb: &Callback, code: &str) -> Result<Login> {
        let cfg = self.config()?;
        let mut raw = self
            .send(self.request("token", true)?.form(&[
                ("grant_type", "authorization_code"),
                ("client_id", cfg.id.as_str()),
                ("client_secret", cfg.secret.as_str()),
                ("code_verifier", cb.verifier.as_str()),
                ("redirect_uri", cb.uri.as_str()),
                ("code", code),
            ]))
            .await?;
        let lifetime = raw["expires_in"]
            .as_i64()
            .or_else(|| raw["expires_in"].as_f64().filter(|f| f.is_finite()).map(|f| f.floor() as i64))
            .or_else(|| raw["expires_in"].as_str()?.parse::<f64>().ok().filter(|f| f.is_finite()).map(|f| f.floor() as i64))
            .filter(|v| (6..=86400).contains(v))
            .ok_or_else(bad)?;
        let V::String(token) = raw["access_token"].take() else {
            return Err(bad());
        };
        let refresh = match raw["refresh_token"].take() {
            V::String(s) if valid(&s, 16384) => Zeroizing::new(s),
            _ => Zeroizing::new(String::new()),
        };
        self.validate(Zeroizing::new(token), refresh, now() + lifetime, true)
            .await
    }
    pub async fn refresh_access_token(&self, login: &Login) -> Result<Login> {
        if !login.has_refresh_token() {
            return Err(fail(401, "Antigravity 访问令牌已过期且缺少离线刷新令牌，请重新授权"));
        }
        let cfg = self.config()?;
        let mut raw = self
            .send(self.request("token", true)?.form(&[
                ("grant_type", "refresh_token"),
                ("client_id", cfg.id.as_str()),
                ("client_secret", cfg.secret.as_str()),
                ("refresh_token", login.refresh_token.as_str()),
            ]))
            .await?;
        let lifetime = raw["expires_in"]
            .as_i64()
            .or_else(|| raw["expires_in"].as_f64().filter(|f| f.is_finite()).map(|f| f.floor() as i64))
            .unwrap_or(3600)
            .clamp(60, 86400);
        let V::String(token) = raw["access_token"].take() else {
            return Err(bad());
        };
        let next_refresh = match raw["refresh_token"].take() {
            V::String(s) if valid(&s, 16384) => Zeroizing::new(s),
            _ => login.refresh_token.clone(),
        };
        Ok(Login {
            token: Zeroizing::new(token),
            refresh_token: next_refresh,
            email: login.email.clone(),
            uid: login.uid.clone(),
            project: login.project.clone(),
            tier: login.tier.clone(),
            expires: now() + lifetime,
        })
    }
    pub async fn import(&self, mut body: V) -> Result<Login> {
        if !body.as_object().is_some_and(|o| o.len() == 2) {
            return Err(invalid());
        }
        let V::String(token) = body["access_token"].take() else {
            return Err(invalid());
        };
        let token = Zeroizing::new(token);
        let expiry = body["expires_at"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .ok_or_else(invalid)?
            .timestamp();
        self.validate(token, Zeroizing::new(String::new()), expiry, false)
            .await
    }
    async fn validate(
        &self,
        token: Zeroizing<String>,
        refresh_token: Zeroizing<String>,
        expires: i64,
        identity: bool,
    ) -> Result<Login> {
        if !valid(&token, 16384) || token.len() < 12 {
            return Err(invalid());
        }
        let mut email = String::new();
        let mut uid = String::new();
        if identity {
            let user = self
                .send(self.request("userinfo", false)?.bearer_auth(token.as_str()))
                .await?;
            let sub = plain(&user["sub"]).filter(|v| tag(v)).ok_or_else(bad)?;
            email = plain(&user["email"])
                .filter(|s| s.contains('@') && user["email_verified"] == true)
                .ok_or_else(bad)?
                .to_owned();
            uid = format!(
                "antigravity:local:{}",
                crate::plan_doc::hash(sub.as_bytes())
            );
        }
        let meta =
            json!({"ideType":"ANTIGRAVITY","platform":"WINDOWS_AMD64","pluginType":"GEMINI"});
        let data = self
            .send(
                self.request("loadCodeAssist", true)?
                    .bearer_auth(token.as_str())
                    .json(&json!({"metadata":meta})),
            )
            .await?;
        let tier = plain(&data["currentTier"]["id"])
            .or_else(|| {
                data["allowedTiers"]
                    .as_array()?
                    .iter()
                    .find(|r| r["isDefault"] == true)?["id"]
                    .as_str()
            })
            .filter(|s| tag(s))
            .ok_or_else(bad)?
            .to_string();
        let project = match data.get("cloudaicompanionProject") {
            None | Some(V::Null) => "aicode-consumers".to_string(),
            Some(V::String(s)) if s.trim().is_empty() => "aicode-consumers".to_string(),
            Some(V::String(s)) if tag(s.trim()) => s.trim().to_string(),
            Some(V::Object(m)) => m
                .get("id")
                .and_then(V::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && tag(s))
                .unwrap_or("aicode-consumers")
                .to_string(),
            _ => return Err(bad()),
        };
        if [&email, &tier, &project]
            .iter()
            .any(|s| s.contains(token.as_str()))
        {
            return Err(bad());
        }
        Ok(Login {
            token,
            refresh_token,
            email,
            uid,
            project,
            tier,
            expires,
        })
    }
    async fn rpc(&self, login: &Login, op: &str) -> Result {
        login.valid()?;
        self.send(
            self.request(op, true)?
                .bearer_auth(login.token.as_str())
                .json(&json!({"project":login.project})),
        )
        .await
    }
    pub async fn models(&self, login: &Login) -> Result<Vec<String>> {
        let data = self.rpc(login, "fetchAvailableModels").await?;
        fn names(v: &V) -> BTreeSet<String> {
            if let Some(obj) = v.as_object() {
                return obj.keys().cloned().collect();
            }
            v.as_array()
                .into_iter()
                .flatten()
                .filter_map(|m| {
                    m.as_str().or_else(|| {
                        ["modelId", "id", "name"]
                            .iter()
                            .find_map(|k| m[*k].as_str())
                    })
                })
                .map(str::to_owned)
                .collect()
        }
        let mut list = names(&data["models"]);
        for field in [
            "imageGenerationModelIds",
            "commandModelIds",
            "mqueryModelIds",
            "webSearchModelIds",
            "commitMessageModelIds",
            "audioTranscriptionModelIds",
        ] {
            for name in names(&data[field]) {
                list.remove(&name);
            }
        }
        list.retain(|s| !s.starts_with("tab_"));
        if list.is_empty()
            || list.len() > 512
            || list
                .iter()
                .any(|s| !tag(s) || s.contains(login.token.as_str()))
        {
            return Err(bad());
        }
        Ok(list.into_iter().collect())
    }
    pub async fn models_with_refresh(&self, login: &Login) -> Result<(Vec<String>, Option<Login>)> {
        match self.models(login).await {
            Ok(list) => Ok((list, None)),
            Err(Fault(s, _)) if s.as_u16() == 401 && login.has_refresh_token() && self.config().is_ok() => {
                let renewed = self.refresh_access_token(login).await?;
                let list = self.models(&renewed).await?;
                Ok((list, Some(renewed)))
            }
            Err(e) => Err(e),
        }
    }
    pub async fn quota_with_refresh(&self, login: &Login) -> Result<(V, Option<Login>)> {
        match self.quota(login).await {
            Ok(q) => Ok((q, None)),
            Err(Fault(s, _)) if s.as_u16() == 401 && login.has_refresh_token() && self.config().is_ok() => {
                let renewed = self.refresh_access_token(login).await?;
                let q = self.quota(&renewed).await?;
                Ok((q, Some(renewed)))
            }
            Err(e) => Err(e),
        }
    }
    pub async fn quota(&self, login: &Login) -> Result {
        // plan-r0108-1：宽容处理 protobuf3 省略的空数组，以及 retrieveUserQuotaSummary 返回 404/501 时回退 retrieveUserQuota。
        let summary = match self.rpc(login, "retrieveUserQuotaSummary").await {
            Ok(v) => v,
            Err(Fault(s, _)) if s.as_u16() == 401 => return Err(fail(401, "Google 授权无效或已过期，请重新登录")),
            Err(_) => json!({}),
        };
        let detail = match self.rpc(login, "retrieveUserQuota").await {
            Ok(v) => v,
            Err(e) if summary["groups"].as_array().is_some_and(|g| !g.is_empty()) && e.0.as_u16() != 401 => {
                json!({})
            }
            Err(e) => return Err(e),
        };
        let mut groups = Vec::new();
        let mut models = Vec::new();
        let mut pools = Vec::new();
        let mut windows = Vec::new();
        for group in opt_array(&summary, "groups", 128)? {
            let title = plain(&group["displayName"]).unwrap_or("Antigravity");
            let mut buckets = Vec::new();
            for b in opt_array(group, "buckets", 64)? {
                let pct = percent(b)?;
                let window = plain(&b["window"]).unwrap_or("");
                let name = plain(&b["displayName"]).unwrap_or(window);
                let reset = plain(&b["resetTime"]);
                let used = pct.map(|n| ((100.0 - n) * 10.0).round() / 10.0);
                buckets.push(json!({"bucket_id":plain(&b["bucketId"]),"display_name":name,"window":window,"reset_time":reset,"remaining_percent":pct}));
                pools.push(json!({"pool":title,"name":name,"window":window,"remaining_percent":pct,"used_percent":used,"reset_time":reset,"is_pool":true}));
            }
            if !buckets.is_empty() {
                groups.push(json!({"display_name":title,"buckets":buckets}));
            }
        }
        for b in opt_array(&detail, "buckets", 1024)? {
            let Some(id) = plain(&b["modelId"]) else {
                continue;
            };
            let pct = percent(b)?;
            let reset = plain(&b["resetTime"]);
            let used = pct.map(|n| ((100.0 - n) * 10.0).round() / 10.0);
            models.push(json!({"model_id":id,"token_type":plain(&b["tokenType"]),"reset_time":reset,"remaining_percent":pct}));
            windows.push(json!({"name":id,"model_id":id,"reset_time":reset,"used_percent":used,"remaining_percent":pct}));
        }
        if models.is_empty() && pools.is_empty() {
            return Err(bad());
        }
        let result = json!({"ok":true,"project":login.project,"tier":login.tier,"summary":{"groups":groups},"models":models,"pools":pools,"model_windows":windows});
        if result.to_string().contains(login.token.as_str()) {
            return Err(bad());
        }
        Ok(result)
    }
}
fn opt_array<'a>(v: &'a V, k: &str, max: usize) -> Result<&'a [V]> {
    match v.get(k) {
        None | Some(V::Null) => Ok(&[]),
        Some(V::Array(a)) if a.len() <= max => Ok(a.as_slice()),
        _ => Err(bad()),
    }
}
fn percent(v: &V) -> Result<Option<f64>> {
    let raw = &v["remainingFraction"];
    if raw.is_null() {
        return Ok(None);
    }
    let n = raw
        .as_f64()
        .or_else(|| raw.as_str()?.parse().ok())
        .filter(|n| (0.0..=1.0).contains(n))
        .ok_or_else(bad)?;
    Ok(Some((n * 1000.).round() / 10.))
}
