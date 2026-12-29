//! 供应商连接测试（/test）与模型目录扫描（/scan）。
//! 兼容宿主指定的本机无凭证测试夹具，同时对真实供应商使用已保存的 DPAPI 凭据、协议与代理配置发起真实探测。
use crate::{config::Config, input::Input, key_vault, protocol::Format, providers, store::*};
use reqwest::{Client, Proxy, Url};
use std::{
    env,
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;
use zeroize::Zeroizing;

const MAX_BYTES: usize = 1024 * 1024;
static ACTIVE: Semaphore = Semaphore::const_new(4);
static FIXTURE_CLIENT: LazyLock<Option<Client>> = LazyLock::new(|| {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(2)
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(6))
        .build()
        .ok()
});

struct Selection {
    provider_id: i64,
    format: String,
    base_url: String,
    proxy_mode: String,
    proxy_url: String,
    is_fixture: bool,
    model: Option<String>,
    credential: Option<(i64, String, bool)>, // (cred_id, raw_or_cipher, is_dpapi)
}

fn load_selection(c: &Connection, id: i64, fixture_base: &str, ping: bool) -> Result<Selection> {
    let (format, base_url, proxy_mode, proxy_url, legacy_key, is_active, auth_status, account_label): (
        String, String, String, String, String, bool, Option<String>, Option<String>
    ) = c.query_row(
        "SELECT lower(api_format), coalesce(base_url,''), coalesce(proxy_mode,'inherit'), coalesce(proxy_url,''),
                coalesce(api_key,''), is_active=1, auth_status, account_label
         FROM providers WHERE id=?",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
    )
    .optional()?
    .ok_or_else(|| fail(404, "provider not found"))?;

    let cred_row: Option<(i64, String)> = c
        .query_row(
            "SELECT id, api_key FROM provider_credentials
             WHERE provider_id=?1 AND is_active=1 AND token_ref IS NULL AND coalesce(api_key,'')<>''
             ORDER BY CASE WHEN status='ok' THEN 0 ELSE 1 END, priority, id LIMIT 1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;

    let model: Option<String> = if ping {
        c.query_row(
            "SELECT name FROM models WHERE provider_id=?1 AND is_active=1 ORDER BY id LIMIT 1",
            [id],
            |r| r.get(0),
        )
        .optional()?
    } else {
        None
    };

    let clean_base = base_url.trim().trim_end_matches('/').to_owned();
    let is_fixture = !fixture_base.is_empty()
        && clean_base == fixture_base
        && legacy_key.is_empty()
        && auth_status.is_none()
        && account_label.is_none()
        && proxy_mode == "direct"
        && proxy_url.is_empty()
        && is_active
        && cred_row.is_none();

    let credential = if let Some((cid, stored)) = cred_row {
        let is_dpapi = stored.starts_with(key_vault::PREFIX);
        Some((cid, stored, is_dpapi))
    } else if !legacy_key.is_empty() {
        Some((0, legacy_key, false))
    } else {
        None
    };

    Ok(Selection {
        provider_id: id,
        format,
        base_url: clean_base,
        proxy_mode,
        proxy_url: proxy_url.trim().to_owned(),
        is_fixture,
        model,
        credential,
    })
}

fn validate_url(raw: &str, is_proxy: bool) -> Result<Url> {
    let u = Url::parse(raw).map_err(|_| fail(422, if is_proxy { "代理地址无效" } else { "Base URL 格式无效" }))?;
    if !matches!(u.scheme(), "http" | "https")
        || u.host_str().is_none()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
        || raw.chars().any(char::is_control)
    {
        return Err(fail(422, if is_proxy { "代理地址不合法" } else { "Base URL 不合法" }));
    }
    Ok(u)
}

fn safe_snippet(bytes: &[u8], secret: Option<&str>) -> String {
    let mut text = String::from_utf8_lossy(bytes)
        .chars()
        .take(240)
        .collect::<String>()
        .replace(['\r', '\n'], " ");
    if let Some(s) = secret.filter(|s| s.len() >= 4) {
        text = text.replace(s, "***");
    }
    text.trim().to_owned()
}

async fn build_client(sel: &Selection, settings: &Config) -> Result<Client> {
    let mut builder = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(2)
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(18));

    let proxy_raw = match sel.proxy_mode.as_str() {
        "direct" => String::new(),
        "custom" if !sel.proxy_url.is_empty() => sel.proxy_url.clone(),
        _ => {
            let global = settings.http_proxy().await.unwrap_or_default();
            if !global.trim().is_empty() {
                global
            } else {
                ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
                    .iter()
                    .filter_map(|k| env::var(k).ok())
                    .find(|v| !v.trim().is_empty())
                    .unwrap_or_default()
            }
        }
    };
    if !proxy_raw.trim().is_empty() {
        let u = validate_url(proxy_raw.trim(), true)?;
        builder = builder.proxy(Proxy::all(u.as_str()).map_err(|_| fail(422, "代理地址无效"))?);
    }
    builder.build().map_err(|_| fail(503, "无法初始化网络客户端"))
}

fn models_from_openai(raw: &[u8]) -> Result {
    let bad = || fail(400, "供应商返回格式异常：缺少 data 列表");
    let doc: V = serde_json::from_slice(raw).map_err(|_| bad())?;
    let data = doc["data"].as_array().ok_or_else(bad)?;
    if data.len() > 4096 {
        return Err(fail(413, "模型条目超过上限"));
    }
    let mut result = vec![];
    for item in data {
        let Some(id) = ["id", "name"]
            .iter()
            .find_map(|k| item[*k].as_str().filter(|s| !s.is_empty()))
        else {
            continue;
        };
        if id.len() > 512 {
            return Err(fail(400, "模型名称超长"));
        }
        let ctx = [
            "context_window",
            "context_length",
            "max_context_tokens",
            "max_input_tokens",
        ]
        .iter()
        .find_map(|k| item[*k].as_i64().filter(|n| *n > 0))
        .or_else(|| providers::meta(id).and_then(|m| m["context_window"].as_i64()));
        result.push(json!({"id":id,"context_window":ctx,"owned_by":item["owned_by"].as_str()}));
    }
    result.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    Ok(json!({"models":result}))
}

fn models_from_ollama(raw: &[u8]) -> Result {
    let doc: V = serde_json::from_slice(raw).map_err(|_| fail(400, "Ollama 返回格式异常"))?;
    let rows = doc["models"].as_array().ok_or_else(|| fail(400, "Ollama 返回缺少 models 列表"))?;
    let mut result = vec![];
    for item in rows {
        let Some(id) = item["name"].as_str().or_else(|| item["model"].as_str()).filter(|s| !s.is_empty()) else {
            continue;
        };
        let ctx = providers::meta(id).and_then(|m| m["context_window"].as_i64());
        result.push(json!({"id": id, "context_window": ctx, "owned_by": "ollama"}));
    }
    result.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    Ok(json!({"models": result}))
}

fn models_from_gemini(raw: &[u8]) -> Result {
    let doc: V = serde_json::from_slice(raw).map_err(|_| fail(400, "Gemini 返回格式异常"))?;
    let rows = doc["models"].as_array().ok_or_else(|| fail(400, "Gemini 返回缺少 models 列表"))?;
    let mut result = vec![];
    for item in rows {
        let Some(name) = item["name"].as_str().filter(|s| !s.is_empty()) else { continue };
        let id = name.strip_prefix("models/").unwrap_or(name);
        let ctx = item["inputTokenLimit"].as_i64().filter(|n| *n > 0)
            .or_else(|| providers::meta(id).and_then(|m| m["context_window"].as_i64()));
        result.push(json!({"id": id, "context_window": ctx, "owned_by": "google"}));
    }
    result.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    Ok(json!({"models": result}))
}

fn resolve_target(sel: &Selection, ping: bool) -> Result<(Url, &'static str)> {
    if matches!(sel.format.as_str(), "ta3" | "trae" | "workbuddy" | "antigravity" | "kiro") {
        return Err(fail(
            400,
            if ping {
                "登录态供应商（ta3/trae/workbuddy/antigravity/kiro）请使用「同步模型」或「查询额度」验证连通性"
            } else {
                "登录态供应商的模型目录来自账号登录，请使用「同步模型」"
            },
        ));
    }
    if sel.base_url.is_empty() {
        return Err(fail(400, "供应商未配置 Base URL"));
    }
    let root = sel.base_url.trim_end_matches('/');
    match sel.format.as_str() {
        "ollama" => {
            let api_root = root.trim_end_matches("/api").trim_end_matches("/v1");
            Ok((validate_url(&format!("{api_root}/api/tags"), false)?, "models"))
        }
        "gemini" => {
            let api_root = if root.ends_with("/v1beta") || root.ends_with("/v1") {
                root.to_owned()
            } else {
                format!("{root}/v1beta")
            };
            Ok((validate_url(&format!("{api_root}/models"), false)?, "models"))
        }
        "anthropic" => {
            let base = root.trim_end_matches("/messages").trim_end_matches('/');
            let url = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            Ok((validate_url(&url, false)?, "models"))
        }
        _ => {
            // openai / openai-responses / commandcode
            let base = root
                .trim_end_matches("/chat/completions")
                .trim_end_matches("/responses")
                .trim_end_matches('/');
            if ping && sel.format != "openai-responses" {
                if let Some(model) = &sel.model {
                    if !model.is_empty() && model.len() <= 160 && !model.chars().any(char::is_control) {
                        return Ok((validate_url(&format!("{base}/chat/completions"), false)?, "chat"));
                    }
                }
            }
            Ok((validate_url(&format!("{base}/models"), false)?, "models"))
        }
    }
}

pub(super) async fn run(db: &Db, settings: &Config, i: Input) -> Result {
    let id = i.id("provider_id")?;
    let ping = i.route.ends_with("/test");
    let port = env::var("CHATCODER_ADDON_MODEL_FIXTURE_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or_default();
    let fixture_base = if port >= 1024 {
        format!("http://127.0.0.1:{port}/v1")
    } else {
        String::new()
    };
    let sel = db
        .run(false, move |c| load_selection(c, id, &fixture_base, ping))
        .await?;

    let (url, via) = if sel.is_fixture {
        let mut u = Format::load()
            .map_err(|_| fail(409, "夹具配置异常"))?
            .into_iter()
            .find_map(|(fmt, url)| {
                let exact = match fmt {
                    Format::Chat => "/v1/chat/completions",
                    Format::Messages => "/v1/messages",
                    _ => return None,
                };
                (fmt.name() == sel.format && url.port() == Some(port) && url.path() == exact)
                    .then_some(url)
            })
            .ok_or_else(|| fail(409, "夹具端点不匹配"))?;
        if sel.format != "openai" || sel.model.is_none() {
            u.set_path("/v1/models");
            (u, "models")
        } else {
            (u, "chat")
        }
    } else {
        resolve_target(&sel, ping)?
    };

    let _permit = ACTIVE
        .try_acquire()
        .map_err(|_| fail(503, "模型检查繁忙，请稍后重试"))?;

    let secret: Option<Zeroizing<String>> = match &sel.credential {
        Some((cid, stored, true)) => {
            let pid = sel.provider_id;
            let cid = *cid;
            let cipher = stored.clone();
            Some(
                tokio::task::spawn_blocking(move || key_vault::open(pid, cid, &cipher))
                    .await
                    .map_err(|_| fail(503, "密钥读取未完成"))??,
            )
        }
        Some((_, raw, false)) => Some(Zeroizing::new(raw.clone())),
        None => None,
    };

    let client = if sel.is_fixture {
        FIXTURE_CLIENT
            .clone()
            .ok_or_else(|| fail(503, "无法初始化本机传输"))?
    } else {
        build_client(&sel, settings).await?
    };

    let mut req = if via == "chat" {
        let model = sel.model.as_deref().unwrap_or_default();
        client.post(url).json(&json!({
            "model": model,
            "messages": [{"role": "user", "content": "ping"}],
            "max_tokens": 1,
            "stream": false
        }))
    } else {
        client.get(url)
    };

    if let Some(key) = secret.as_deref().filter(|s| !s.is_empty()) {
        match sel.format.as_str() {
            "anthropic" => {
                req = req
                    .header("x-api-key", key.as_str())
                    .header("anthropic-version", "2023-06-01");
            }
            "gemini" => {
                req = req.header("x-goog-api-key", key.as_str());
            }
            "ollama" => {}
            _ => {
                req = req.bearer_auth(key.as_str());
            }
        }
    } else if sel.format == "anthropic" {
        req = req.header("anthropic-version", "2023-06-01");
    }

    let started = Instant::now();
    let mut resp = match req.send().await {
        Ok(r) => r,
        Err(err) => {
            let why = if err.is_timeout() {
                "连接或读取超时"
            } else if err.is_connect() {
                "连接失败"
            } else {
                "请求失败"
            };
            if ping {
                return Ok(json!({
                    "ok": false,
                    "latency_ms": started.elapsed().as_millis() as u64,
                    "error": why,
                    "model": sel.model,
                    "via": via,
                }));
            }
            return Err(fail(502, format!("无法连接供应商：{why}")));
        }
    };

    let code = resp.status().as_u16();
    let mut bytes = vec![];
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| fail(502, "供应商响应中断"))?
    {
        if bytes.len() + chunk.len() > MAX_BYTES {
            return Err(fail(413, "模型响应超过上限"));
        }
        bytes.extend_from_slice(&chunk);
    }

    if !resp.status().is_success() {
        let snippet = safe_snippet(&bytes, secret.as_deref().map(|s| s.as_str()));
        let msg = if snippet.is_empty() {
            format!("HTTP {code}")
        } else {
            format!("HTTP {code}: {snippet}")
        };
        if ping {
            return Ok(json!({
                "ok": false,
                "latency_ms": started.elapsed().as_millis() as u64,
                "error": msg,
                "model": sel.model,
                "via": via,
            }));
        }
        return Err(fail(502, format!("供应商返回错误：{msg}")));
    }

    if ping {
        return Ok(json!({
            "ok": true,
            "latency_ms": started.elapsed().as_millis() as u64,
            "error": null,
            "model": sel.model,
            "via": via,
        }));
    }

    match sel.format.as_str() {
        "ollama" => models_from_ollama(&bytes),
        "gemini" => models_from_gemini(&bytes),
        _ => models_from_openai(&bytes),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn directory_projects_the_three_legacy_fields() {
        let result = models_from_openai(
            br#"{"data":[null,{},{"name":"z","context_length":123,"extra":true},{"id":"gpt-4o","owned_by":"demo"}]}"#,
        )
        .unwrap();
        assert_eq!(
            result,
            json!({"models":[{"id":"gpt-4o","context_window":128000,"owned_by":"demo"},{"id":"z","context_window":123,"owned_by":null}]})
        );
        assert!(models_from_openai(br#"{"models":[]}"#).is_err());
    }
    #[test]
    fn ollama_and_gemini_directories_parse_cleanly() {
        let ol = models_from_ollama(br#"{"models":[{"name":"qwen2.5-coder:7b"}]}"#).unwrap();
        assert_eq!(ol["models"][0]["id"], "qwen2.5-coder:7b");
        let gm = models_from_gemini(br#"{"models":[{"name":"models/gemini-2.5-flash","inputTokenLimit":1048576}]}"#).unwrap();
        assert_eq!(gm["models"][0]["id"], "gemini-2.5-flash");
        assert_eq!(gm["models"][0]["context_window"], 1048576);
    }
}
