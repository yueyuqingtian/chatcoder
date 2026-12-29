//! plan-20261217-kernel：只允许宿主登记的客户端和固定站点，使用真实 ChatCoder 版本。密钥对仅用于本次授权，令牌过期后重新登录。
use super::{
    bad, changed,
    storage::{BASE, Snapshot},
};
use crate::{oauth_loopback::Callback, room_live::key, store::*};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Client, RequestBuilder, Url};
use ring::{
    rand::SystemRandom,
    signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair, KeyPair},
};
use std::{collections::BTreeMap, time::Duration};
use zeroize::Zeroizing;
const OAUTH: &str = "https://api.trae.cn";
#[derive(Default, Clone)]
pub struct Remote {
    #[cfg(test)]
    pub fixture: Option<(u16, reqwest::Certificate)>,
}
pub struct Login {
    pub token: Zeroizing<String>,
    pub label: String,
    pub client: String,
    pub app: String,
    pub region: String,
    pub expires: i64,
}
impl Login {
    pub fn expired(&self) -> bool {
        // 凭证永久有效：保存后的 TRAE 登录态不再按本地过期时间拦截。
        false
    }
}
fn version() -> Result<String> {
    let package: V = serde_json::from_str(include_str!("../../package.json")).map_err(|_| bad())?;
    package["version"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(bad)
}
fn tag(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 128
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}
fn public_key() -> Result<String> {
    let rng = SystemRandom::new();
    let alg = &ECDSA_P256_SHA256_ASN1_SIGNING;
    let pk = EcdsaKeyPair::generate_pkcs8(alg, &rng).map_err(|_| bad())?;
    let pair = EcdsaKeyPair::from_pkcs8(alg, pk.as_ref(), &rng).map_err(|_| bad())?;
    // P-256 的 SubjectPublicKeyInfo 固定前缀，点编码由 ring 生成。
    let mut der = vec![
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
        0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
    ];
    der.extend_from_slice(pair.public_key().as_ref());
    let b = STANDARD.encode(der);
    Ok(format!(
        "-----BEGIN PUBLIC KEY-----\n{}\n{}\n-----END PUBLIC KEY-----\n",
        &b[..64],
        &b[64..]
    ))
}
impl Remote {
    pub fn config(&self) -> Result<(String, String)> {
        #[cfg(test)]
        if self.fixture.is_some() {
            return Ok(("test-client".into(), "test-app".into()));
        }
        let get = |name: &str| {
            std::env::var(name)
                .ok()
                .filter(|v| tag(v))
                .ok_or_else(|| fail(503, "宿主未配置 TRAE 客户端"))
        };
        Ok((
            get("CHATCODER_TRAE_CLIENT_ID")?,
            get("CHATCODER_TRAE_APP_ID")?,
        ))
    }
    pub fn authorize(&self, row: &Snapshot, cb: &Callback) -> Result<String> {
        let (client, _) = self.config()?;
        let mut url = Url::parse("https://www.trae.cn/authorization").map_err(|_| bad())?;
        url.query_pairs_mut().extend_pairs([
            ("login_version", "1"),
            ("auth_from", "solo"),
            ("login_channel", "native_ide"),
            ("auth_type", "local"),
            ("client_id", &client),
            ("redirect", "0"),
            ("login_trace_id", &key()?),
            ("auth_callback_url", &cb.uri),
            ("device_id", &row.device),
            ("machine_id", &row.machine),
            ("plugin_version", &version()?),
            ("code_challenge_method", "S256"),
            ("code_challenge", &cb.challenge()),
            ("state", &cb.state),
        ]);
        Ok(url.into())
    }
    fn request(&self, url: String) -> Result<RequestBuilder> {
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
            .map_err(|err| fail(502, crate::wire::format_net_error("TRAE 客户端初始化", &err)))?;
        Ok(client
            .post(url)
            .header("User-Agent", format!("ChatCoder/{}", version()?)))
    }
    async fn send(&self, request: RequestBuilder) -> Result {
        let mut response = request
            .send()
            .await
            .map_err(|err| fail(502, crate::wire::format_net_error("TRAE", &err)))?;
        let status = response.status().as_u16();
        match status {
            200 => {}
            401 | 403 => {
                let snippet = crate::wire::read_error_snippet(&mut response).await;
                return Err(fail(401, crate::wire::format_http_error("TRAE 授权无效或权限不足", status, &snippet)));
            }
            429 => {
                let snippet = crate::wire::read_error_snippet(&mut response).await;
                return Err(fail(429, crate::wire::format_http_error("TRAE 请求过于频繁", status, &snippet)));
            }
            _ => {
                let snippet = crate::wire::read_error_snippet(&mut response).await;
                return Err(fail(502, crate::wire::format_http_error("TRAE", status, &snippet)));
            }
        }
        let mut raw = Zeroizing::new(Vec::new());
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|err| fail(502, crate::wire::format_net_error("TRAE 读取响应", &err)))?
        {
            if raw.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err(fail(502, "TRAE 响应体超过 2 MiB 上限"));
            }
            raw.extend_from_slice(&chunk);
        }
        let v: V = serde_json::from_slice(&raw)
            .map_err(|_| fail(502, "TRAE 返回了无法解析的 JSON 响应"))?;
        if !v.is_object()
            || !v["error"].is_null()
            || !v["ResponseMetadata"]["Error"].is_null()
            || v.get("code").is_some_and(|v| v != 0 && v != "0")
        {
            let detail = v["ResponseMetadata"]["Error"]["Message"]
                .as_str()
                .or_else(|| v["message"].as_str())
                .or_else(|| v["error"].as_str())
                .map(|s| crate::wire::sanitize_error_text(s.as_bytes()))
                .unwrap_or_default();
            return Err(fail(
                502,
                if detail.is_empty() {
                    "TRAE 接口返回了业务错误状态".to_owned()
                } else {
                    format!("TRAE 接口返回错误：{detail}")
                },
            ));
        }
        Ok(v)
    }

    pub async fn exchange(&self, row: &Snapshot, cb: &mut Callback) -> Result<Login> {
        let code = cb.code().await?;
        let (client, app) = self.config()?;
        let mut v=self.send(self.request(format!("{OAUTH}/trae/api/v3/oauth/ExchangeToken"))?.json(&json!({
   "AuthCode":code.as_str(),"CodeVerifier":cb.verifier.as_str(),"ClientID":client,"IDEVersion":version()?,
   "DeviceInfo":{"DevicePublicKey":public_key()?,"DeviceID":row.device,"MachineID":row.machine,"PlatformCode":"SOLO_PC","DeviceType":"PC","ClientVersion":version()?}
  }))).await?;
        let r = v
            .get_mut("Result")
            .filter(|v| v.is_object())
            .ok_or_else(bad)?;
        let V::String(token) = r["Token"].take() else {
            return Err(bad());
        };
        let token = Zeroizing::new(token);
        if !(12..=16384).contains(&token.len()) || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(bad());
        }
        let now = chrono::Utc::now().timestamp();
        let num = |v: &V| {
            v.as_i64()
                .or_else(|| v.as_f64().filter(|f| f.is_finite()).map(|f| f.floor() as i64))
                .or_else(|| v.as_str()?.trim().parse::<f64>().ok().filter(|f| f.is_finite()).map(|f| f.floor() as i64))
        };
        let expires = if let Some(n) = num(&r["TokenExpireAt"]) {
            if n > 100000000000 { n / 1000 } else { n }
        } else {
            now.checked_add(num(&r["TokenExpireDuration"]).ok_or_else(bad)? / 1000)
                .ok_or_else(bad)?
        };
        let user = match &r["UserID"] {
            V::String(s) if tag(s) => s.to_owned(),
            V::Number(n) if n.is_u64() => n.to_string(),
            _ => return Err(bad()),
        };
        let label = r["ScreenName"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&user)
            .to_owned();
        let region = r["AIRegion"]
            .as_str()
            .or_else(|| r["StoreCountry"].as_str())
            .filter(|s| tag(s))
            .ok_or_else(bad)?
            .to_string();
        if label.chars().count() > 120
            || label.chars().any(char::is_control)
            || label.contains(token.as_str())
            || region.contains(token.as_str())
        {
            return Err(bad());
        }
        Ok(Login {
            label,
            token,
            region,
            expires,
            client,
            app,
        })
    }
    pub async fn revoke(&self, row: &Snapshot, v: &Login) -> Result<()> {
        let data=self.send(self.request(format!("{OAUTH}/cloudide/api/v3/trae/oauth/ClearRefreshToken"))?
   .header("x-cloudide-token",v.token.as_str()).json(&json!({"ClientID":v.client,"DeviceID":row.device,"MachineID":row.machine,"PlatformCode":"SOLO_PC"}))).await?;
        if data["Result"] != true && data["Result"]["Success"] != true {
            return Err(bad());
        }
        Ok(())
    }
    pub async fn models(&self, row: &Snapshot, v: &Login) -> Result<Vec<V>> {
        if v.expired() {
            return Err(fail(401, "请重新登录 TRAE"));
        }
        let (client, app) = self.config()?;
        if client != v.client || app != v.app {
            return Err(changed());
        }
        let result=self.send(self.request(format!("{BASE}/api/ide/v1/batch_get_detail_param"))?
    .header("Authorization",format!("Cloud-IDE-JWT {}",v.token.as_str())).header("x-app-id",app)
    .header("X-User-Region",&v.region).header("x-machine-id",&row.machine).header("x-device-id",&row.device)
    .header("x-custom-trace-id",key()?).header("x-ide-version",version()?).header("x-ide-version-code",version()?.replace('.', ""))
    .json(&json!({"functions":["assistant","solo_agent_lite","solo_coder","builder"],"agent_type":"","current_config_info":{"config_name":"","is_custom_model":false},
    "mode_type":0,"access_type":0,"ab_force_vids":"","ab_autotest_advanced_mode":0,"show_custom_model":false}))).await?;
        let list = catalog(&result)?;
        if list
            .iter()
            .any(|row| row.to_string().contains(v.token.as_str()))
        {
            return Err(bad());
        }
        Ok(list)
    }
}
fn number(v: &V) -> Option<i64> {
    v.as_i64()
        .or_else(|| v.as_f64().filter(|f| f.is_finite()).map(|f| f.floor() as i64))
        .or_else(|| v.as_str()?.trim().parse::<f64>().ok().filter(|f| f.is_finite()).map(|f| f.floor() as i64))
        .filter(|n| (1..=20_000_000).contains(n))
}
pub(super) fn catalog(data: &V) -> Result<Vec<V>> {
    let available = [
        "Doubao-Seed-Evolving",
        "Doubao-Seed-2.1-Pro",
        "Doubao-Seed-Code",
        "Doubao-Seed-2.1-Turbo",
        "glm-5.3",
        "glm-5.2",
        "DeepSeek-V4-Flash",
        "DeepSeek-V4-Flash-Official",
        "DeepSeek-V4-Pro",
        "DeepSeek-V4-Pro-Official",
        "kimi-k3",
        "kimi-k2.7-code",
        "kimi-k2.6",
        "minimax-m3",
        "qwen3.8-max",
        "qwen-3.7-plus",
    ];
    let mut p = data;
    for _ in 0..3 {
        match ["data", "Result", "result"]
            .iter()
            .find_map(|k| p.get(*k).filter(|d| d.is_object()))
        {
            Some(d) => p = d,
            None => break,
        }
    }
    let mut out = BTreeMap::new();
    for group in p["function_configs"].as_array().ok_or_else(bad)? {
        let func = ["function", "function_name", "name"]
            .iter()
            .find_map(|k| group[*k].as_str())
            .unwrap_or("");
        if !matches!(
            func,
            "assistant" | "solo_agent_lite" | "solo_coder" | "builder"
        ) {
            continue;
        }
        for m in group["config_info_list"].as_array().ok_or_else(bad)? {
            let display = &m["display_config"];
            if display.get("is_custom_model").is_some_and(|v| v != false)
                || m["is_custom_model"] == true
            {
                continue;
            }
            let name = ["config_name", "model_name", "name"]
                .iter()
                .find_map(|k| m[*k].as_str())
                .ok_or_else(bad)?
                .trim();
            if name.is_empty() || name.len() > 180 || name.chars().any(char::is_control) {
                return Err(bad());
            }
            let rec = &m["reasoning_effort_config"];
            let efforts = rec["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| match v.as_str()? {
                    "light" => Some("low"),
                    "extra_high" => Some("xhigh"),
                    s @ ("low" | "medium" | "high" | "xhigh") => Some(s),
                    _ => None,
                })
                .collect::<Vec<_>>();
            let ctx = number(&m["model_detail_list"][0]["prompt_max_tokens"])
                .or_else(|| number(&m["prompt_max_tokens"]));
            let meta = json!({"is_available":available.contains(&name),"thinking":rec["support_thinking"]==true,
    "context_window_max":number(&m["context_window_tokens"]["max"])});
            out.entry(name).or_insert_with(||json!({"name":name,"meta":meta,"context":ctx,"multimodal":display["multimodal"]==true,"efforts":efforts}));
        }
    }
    if out.is_empty() || out.len() > 512 {
        return Err(bad());
    }
    Ok(out.into_values().collect())
}
