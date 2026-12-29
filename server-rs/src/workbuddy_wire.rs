//! plan-20261217-kernel：登录只去固定站点，目录、积分、签到只投影经核对的业务字段。
use super::{BASE, bad, vault::Account};
use crate::store::*;
use reqwest::{Client, RequestBuilder, Url};
use std::{collections::HashSet, time::Duration};
use zeroize::Zeroizing;

#[derive(Default, Clone)]
pub struct Remote {
    #[cfg(test)]
    pub fixture: Option<(u16, reqwest::Certificate)>,
}
fn string(v: &V, names: &[&str]) -> Option<String> {
    names.iter().find_map(|k| match &v[*k] {
        V::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        V::Number(n) if n.is_u64() => Some(n.to_string()),
        _ => None,
    })
}
fn valid(s: &str, limit: usize) -> bool {
    !s.is_empty() && s.len() <= limit && s.bytes().all(|b| b.is_ascii_graphic())
}
fn success(v: &V) -> bool {
    matches!(v.get("code"), None | Some(V::Null))
        || matches!(
            string(v, &["code"]).as_deref(),
            Some("0" | "200" | "OK" | "ok")
        )
}
fn payload(v: &V) -> Result<&V> {
    if !success(v) || !v["data"].is_object() {
        return Err(bad());
    }
    Ok(&v["data"])
}
fn number(v: &V) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.parse().ok())
        .filter(|v| v.is_finite() && v.abs() < 1e13)
}
fn credits(body: &V) -> Option<f64> {
    for d in [body, &body["data"], &body["summary"], &body["userResource"]] {
        for k in ["Packages", "resources", "Resources", "resourceList"] {
            if let Some(rows) = d[k].as_array().filter(|a| !a.is_empty()) {
                let mut total = 0.0;
                for r in rows {
                    total += [
                        "CycleRemainCapacity",
                        "CycleRemain",
                        "cycleRemain",
                        "left",
                        "Left",
                        "usageLeft",
                        "UsageLeft",
                        "remaining",
                        "Remaining",
                    ]
                    .iter()
                    .find_map(|name| number(&r[*name]))?
                    .max(0.);
                }
                return Some((total * 100.).round() / 100.);
            }
        }
        if let Some(n) = [
            "usageLeft",
            "UsageLeft",
            "credits",
            "Credits",
            "balance",
            "Balance",
            "left",
            "Left",
        ]
        .iter()
        .find_map(|k| number(&d[*k]))
        .filter(|v| *v >= 0.)
        {
            return Some(n);
        }
    }
    None
}
fn catalog(v: &V, token: &str) -> Result<Vec<V>> {
    if !success(v) {
        return Err(bad());
    }
    let body = if v["data"].is_object() { &v["data"] } else { v };
    let mut keep = HashSet::new();
    for agent in body["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| r["name"] == "cli")
    {
        keep.extend(
            agent["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(V::as_str),
        );
    }
    let mut models = Vec::new();
    let mut seen = HashSet::new();
    let raw = body["models"]
        .as_array()
        .filter(|a| a.len() <= 4096)
        .ok_or_else(bad)?;
    for m in raw {
        let Some(name) = m["id"].as_str() else {
            continue;
        };
        if name.starts_with("custom-local:")
            || (!keep.contains(name)
                && !m["tags"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == "craft")))
        {
            continue;
        }
        if !valid(name, 160) || name.contains(token) || !seen.insert(name) || seen.len() > 512 {
            return Err(bad());
        }
        let context = m["maxInputTokens"]
            .as_i64()
            .filter(|n| (1..=100_000_000).contains(n));
        let efforts = if m["supportsReasoning"] == true {
            json!(["minimal", "low", "medium", "high", "xhigh"])
        } else {
            json!([])
        };
        models.push(
            json!({"name":name,"context_window":context,"is_multimodal":m["supportsImages"]==true,
            "reasoning_efforts":efforts,"only_reasoning":m["onlyReasoning"]==true,
            "max_output_tokens":m["maxOutputTokens"].as_u64()}),
        );
    }
    if models.is_empty() {
        return Err(bad());
    }
    Ok(models)
}
impl Remote {
    fn request(&self, path: &str, post: bool) -> Result<RequestBuilder> {
        let mut builder = Client::builder()
            .https_only(true)
            .no_proxy()
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(10));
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
            builder = builder.proxy(proxy);
        }
        let origin = BASE.to_owned();
        #[cfg(test)]
        let (builder, origin) = match &self.fixture {
            None => (builder, origin),
            Some((port, cert)) => (
                builder
                    .add_root_certificate(cert.clone())
                    .resolve("byok.invalid", ([127, 0, 0, 1], *port).into()),
                format!("https://byok.invalid:{port}"),
            ),
        };
        let client = builder.build().map_err(|err| fail(502, crate::wire::format_net_error("WorkBuddy", &err)))?;
        let url = origin + path;
        let req = if post {
            client.post(url).json(&json!({}))
        } else {
            client.get(url)
        };
        // plan-wbagy23：对齐老版 WorkBuddy CLI User-Agent，避免网关因非预期 UA 拒绝登录/签到。
        Ok(req
            .header("X-Domain", "copilot.tencent.com")
            .header("Accept", "application/json")
            .header("User-Agent", "WorkBuddy/5.3.14 WorkBuddy/5.3.14 CLI/2.115.0"))
    }
    async fn json(&self, request: RequestBuilder) -> Result {
        let mut r = request
            .send()
            .await
            .map_err(|err| fail(502, crate::wire::format_net_error("WorkBuddy", &err)))?;
        let status = r.status().as_u16();
        match status {
            200 | 201 => {}
            401 => {
                let snippet = crate::wire::read_error_snippet(&mut r).await;
                return Err(fail(401, if snippet.is_empty() { "WorkBuddy 访问令牌未获接受".to_owned() } else { format!("WorkBuddy 访问令牌未获接受（{snippet}）") }));
            }
            403 => {
                let snippet = crate::wire::read_error_snippet(&mut r).await;
                return Err(fail(403, if snippet.is_empty() { "WorkBuddy 未授予本次操作权限".to_owned() } else { format!("WorkBuddy 未授予本次操作权限（{snippet}）") }));
            }
            404 => return Err(fail(404, "WorkBuddy 服务未提供此资源（HTTP 404）")),
            429 => return Err(fail(429, "WorkBuddy 请求频繁，请稍后重试（HTTP 429）")),
            _ => {
                let snippet = crate::wire::read_error_snippet(&mut r).await;
                return Err(fail(502, crate::wire::format_http_error("WorkBuddy", status, &snippet)));
            }
        }
        let mut bytes = Zeroizing::new(Vec::new());
        while let Some(chunk) = r
            .chunk()
            .await
            .map_err(|err| fail(502, crate::wire::format_net_error("WorkBuddy 响应读取", &err)))?
        {
            if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err(fail(502, "WorkBuddy 响应体积超出上限"));
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice::<V>(&bytes)
            .ok()
            .filter(V::is_object)
            .ok_or_else(|| fail(502, "WorkBuddy 返回了非 JSON 对象响应"))
    }
    async fn auth(&self, path: &str, state: Option<&str>, token: Option<&str>) -> Result {
        let req = self
            .request(path, state.is_none())?
            .header("X-No-User-Id", "true")
            .header("X-No-Enterprise-Id", "true")
            .header("X-No-Department-Info", "true");
        let req = if let Some(s) = state {
            req.query(&[("state", s)])
        } else {
            req.query(&[("platform", "workbuddy")])
        };
        self.json(if let Some(v) = token {
            req.bearer_auth(v)
        } else {
            req.header("X-No-Authorization", "true")
        })
        .await
    }
    pub async fn start(&self) -> Result<(String, String)> {
        let raw = self.auth("/v2/plugin/auth/state", None, None).await?;
        let v = payload(&raw)?;
        let state = string(v, &["state"])
            .filter(|s| valid(s, 1024))
            .ok_or_else(bad)?;
        let url =
            Url::parse(&string(v, &["authUrl", "auth_url"]).ok_or_else(bad)?).map_err(|_| bad())?;
        if url.scheme() != "https"
            || url.host_str() != Some("copilot.tencent.com")
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.as_str().len() > 4096
        {
            return Err(bad());
        }
        Ok((state, url.into()))
    }
    pub async fn poll(&self, state: &str) -> Result<Option<Account>> {
        let mut raw = self
            .auth("/v2/plugin/auth/token", Some(state), None)
            .await?;
        let code = string(&raw, &["code"]);
        if code.as_deref() == Some("RetryFetchToken")
            || raw["msg"] == "RetryFetchToken"
            || raw["message"] == "RetryFetchToken"
        {
            return Ok(None);
        }
        // plan-wbagy23：对齐老版 oauth.py：尚未完成浏览器授权时服务端可能返回空 data 或等待态业务码；
        // 仅当确实没有 accessToken 且业务码未明确表示失败拒收时继续等待，避免误杀本次登录编号。
        if raw["data"].is_null() || raw["data"].as_object().is_some_and(|o| o.is_empty()) {
            if success(&raw) || code.as_deref().is_some_and(|c| c.to_ascii_lowercase().contains("retry") || c.to_ascii_lowercase().contains("pending")) {
                return Ok(None);
            }
            let detail = string(&raw, &["msg", "message"]).unwrap_or_default();
            if detail.to_ascii_lowercase().contains("retry") || detail.contains("等待") || detail.contains("未完成") {
                return Ok(None);
            }
            let sanitized = crate::wire::sanitize_error_text(detail.as_bytes());
            return Err(fail(502, match (code.as_deref(), sanitized.is_empty()) {
                (Some(c), false) => format!("WorkBuddy 授权未就绪（{c}：{sanitized}）"),
                (Some(c), true) => format!("WorkBuddy 授权未就绪（{c}）"),
                (None, false) => format!("WorkBuddy 授权未就绪（{sanitized}）"),
                (None, true) => "未取得可核对的 WorkBuddy 授权令牌".to_owned(),
            }));
        }
        if !success(&raw) {
            let detail = crate::wire::sanitize_error_text(string(&raw, &["msg", "message"]).unwrap_or_default().as_bytes());
            return Err(fail(502, if detail.is_empty() { "WorkBuddy 授权回执异常".to_owned() } else { format!("WorkBuddy 授权回执异常（{detail}）") }));
        }
        let data = raw["data"].as_object_mut().ok_or_else(bad)?;
        let Some(V::String(token)) = data
            .remove("accessToken")
            .or_else(|| data.remove("access_token"))
        else {
            return Ok(None);
        };
        let refresh = Zeroizing::new(string(&V::Object(data.clone()),&["refreshToken","refresh_token"]).unwrap_or_default());
        if !refresh.is_empty() && !valid(&refresh,16384) {return Err(bad());}
        let token = Zeroizing::new(token);
        if !valid(&token, 16384) {
            return Err(bad());
        }
        let raw = self
            .auth("/v2/plugin/login/account", Some(state), Some(&token))
            .await?;
        let v = payload(&raw)?;
        let uid = string(v, &["uid", "id"])
            .filter(|s| valid(s, 180))
            .ok_or_else(bad)?;
        let enterprise = string(v, &["enterpriseId"]).unwrap_or_default();
        let label = string(v, &["nickname", "name"]).unwrap_or_else(|| "WorkBuddy".to_string());
        if (!enterprise.is_empty() && !valid(&enterprise, 180))
            || label.chars().count() > 80
            || label.chars().any(char::is_control)
            || label.contains(token.as_str())
            || label.contains(state)
        {
            return Err(bad());
        }
        Ok(Some(Account {
            token,refresh,
            uid,
            enterprise,
            label,
        }))
    }
    pub(super) async fn refresh(&self,mut account:Account)->Result<Account>{
        if account.refresh.is_empty(){return Err(fail(401,"本机未保存 WorkBuddy 续期凭据，请重新登录"));}
        let mut rt=reqwest::header::HeaderValue::from_str(&account.refresh).map_err(|_|bad())?;
        rt.set_sensitive(true);
        let body=self.json(self.request("/v2/plugin/auth/token/refresh",true)?
            .bearer_auth(account.token.as_str()).header("X-Refresh-Token",rt)
            .header("X-Auth-Refresh-Source","plugin")).await?;
        if body["code"]=="invalid_grant" || body["code"]==401 {
            return Err(fail(401,"WorkBuddy 授权已失效，请重新登录"));
        }
        let data=payload(&body)?;
        let token=string(data,&["accessToken","access_token"]).filter(|s|valid(s,16384)).ok_or_else(bad)?;
        if string(data,&["uid","userId"]).is_some_and(|uid|uid!=account.uid)
            || string(data,&["enterpriseId"]).is_some_and(|id|id!=account.enterprise){return Err(bad());}
        if let Some(refresh)=string(data,&["refreshToken","refresh_token"]) {
            if !valid(&refresh,16384){return Err(bad());}
            account.refresh=Zeroizing::new(refresh);
        }
        account.token=Zeroizing::new(token);
        Ok(account)
    }
    async fn user(&self, account: &Account, path: &str, post: bool) -> Result {
        let mut req = self
            .request(path, post)?
            .bearer_auth(account.token.as_str())
            .header("X-Product", "SaaS")
            .header("X-IDE-Type", "CLI")
            .header("X-IDE-Name", "workbuddy-desktop")
            .header("X-IDE-Version", "1.0.0")
            .header("X-Private-Data", "false")
            .header("X-User-Id", &account.uid);
        if !account.enterprise.is_empty() {
            req = req
                .header("X-Enterprise-Id", &account.enterprise)
                .header("X-Tenant-Id", &account.enterprise);
        }
        self.json(req).await
    }
    pub async fn models(&self, account: &Account) -> Result<Vec<V>> {
        catalog(
            &self.user(account, "/v3/config", false).await?,
            &account.token,
        )
    }
    pub async fn balance(&self, account: &Account) -> Result<f64> {
        if !account.enterprise.is_empty() {
            let raw = self
                .user(account, "/v2/billing/meter/get-enterprise-user-usage", true)
                .await?;
            let v = payload(&raw)?;
            let limit = number(&v["limit_num"]).ok_or_else(bad)?;
            if limit == -1. {
                return Ok(-1.);
            }
            let used = number(&v["used_num"]).ok_or_else(bad)?;
            if limit < 0. || used < 0. {
                return Err(bad());
            }
            return Ok((limit - used).max(0.));
        }
        for path in [
            "/billing/meter/get-user-resource-summary",
            "/v2/billing/meter/get-user-resource-summary",
        ] {
            match self.user(account, path, true).await {
                Ok(v) => {
                    if let Some(amount) = credits(payload(&v)?) {
                        return Ok(amount);
                    }
                }
                Err(Fault(status, _)) if status.as_u16() == 404 => continue,
                Err(e) => return Err(e),
            }
        }
        Err(bad())
    }
    pub async fn checkin(&self, account: &Account) -> Result {
        // plan-wbagy23：对齐老版 credits.py：兼容 code 为 0/null、可选 credit 字段以及明确业务错误文案。
        let raw = self
            .user(account, "/v2/billing/meter/daily-checkin", true)
            .await?;
        let code = string(&raw, &["code"]);
        match code.as_deref() {
            Some("1") => Ok(json!({"status":"already_claimed","message":"今日已签到"})),
            None | Some("0") => {
                let data = &raw["data"];
                let credit = if data.is_object() {
                    number(&data["credit"])
                        .or_else(|| number(&data["Credit"]))
                        .filter(|v| *v >= 0.)
                } else {
                    None
                };
                let msg = if data.is_object() {
                    string(data, &["msg", "message"]).unwrap_or_else(|| "签到成功".to_owned())
                } else {
                    "签到成功".to_owned()
                };
                Ok(json!({"status":"claimed","credit":credit,"message":msg}))
            }
            Some(other) => {
                let detail = crate::wire::sanitize_error_text(
                    string(&raw, &["msg", "message"]).unwrap_or_default().as_bytes(),
                );
                let msg = if detail.is_empty() {
                    format!("签到未通过（业务码 {other}）")
                } else {
                    format!("签到未通过（{other}：{detail}）")
                };
                Ok(json!({"status":"not_eligible","error":msg,"message":msg}))
            }
        }
    }
}
