//! plan-20261217-kernel：从已保存记录确定目标。仅用户主动测试时出站，探测不携带模型凭据。
use crate::{App, input::Input, store::*};
use reqwest::{Client, Proxy, Url};
use std::time::{Duration, Instant};

pub const ROUTES: crate::kernel::Routes = &[
    ("POST", "/api/db/connections/{conn_id}/test"),
    ("POST", "/api/providers/{provider_id}/proxy-test"),
];

pub async fn handle(app: &App, i: Input) -> Result {
    if !app.isolated {
        return Err(fail(403, "连接测试需要独立桌面工作区"));
    }
    if !i.body.is_null() && !i.body.as_object().is_some_and(|v| v.is_empty()) {
        return Err(fail(422, "测试仅使用已保存的配置"));
    }
    if i.route.ends_with("/proxy-test") {
        return test_proxy(app, i.id("provider_id")?).await;
    }
    crate::db_probe::test(&app.db, i.id("conn_id")?).await
}

#[derive(PartialEq)]
struct Target {
    url: String,
    kind: String,
    mode: String,
    custom: String,
}
fn load(c: &Connection, pid: i64) -> Result<Target> {
    c.query_row("SELECT coalesce(base_url,''),api_format,proxy_mode,coalesce(proxy_url,'') FROM providers WHERE id=?",
      [pid],|r|Ok(Target{url:r.get(0)?,kind:r.get(1)?,mode:r.get(2)?,custom:r.get(3)?}))
      .optional()?.ok_or_else(||fail(404,"供应商不存在"))
}
fn url(raw: &str, proxy: bool) -> Result<Url> {
    let invalid = || {
        fail(
            422,
            if proxy {
                "代理地址无效，请使用不含凭据的 HTTP 或 HTTPS 地址"
            } else {
                "请填写 HTTPS 地址或明确的本机回环地址"
            },
        )
    };
    let u = Url::parse(raw).map_err(|_| invalid())?;
    if raw.len() > 2048
        || raw.contains(['@', '\\'])
        || raw.chars().any(|v| v.is_whitespace() || v.is_control())
        || !u.username().is_empty()
        || u.password().is_some()
        || u.host().is_none()
        || u.query().is_some()
        || u.fragment().is_some()
        || (proxy && u.path() != "/")
        || !(u.scheme() == "https" || u.scheme() == "http")
    {
        return Err(invalid());
    }
    Ok(u)
}

async fn proxy(app: &App, target: &Target) -> Result<Option<Url>> {
    match target.mode.as_str() {
        "direct" => Ok(None),
        "custom" if !target.custom.trim().is_empty() => url(target.custom.trim(), true).map(Some),
        "global" | "inherit" | "custom" => {
            let value = app.settings.http_proxy().await?;
            let fallback = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
                .iter()
                .filter_map(|name| std::env::var(name).ok())
                .find(|s| !s.trim().is_empty());
            let value = if value.trim().is_empty() {
                fallback.unwrap_or_default()
            } else {
                value
            };
            if value.trim().is_empty() {
                Ok(None)
            } else {
                url(value.trim(), true).map(Some)
            }
        }
        _ => Err(fail(422, "无法识别代理方式")),
    }
}

async fn test_proxy(app: &App, pid: i64) -> Result {
    let target = app.db.run(false, move |c| load(c, pid)).await?;
    let base = target.url.trim_end_matches('/');
    let endpoint = if base.is_empty() && target.kind == "kiro" {
        "https://q.us-east-1.amazonaws.com".to_owned()
    } else if base.is_empty() {
        return Err(fail(400, "供应商未配置地址"));
    } else if target.kind == "ollama" {
        format!("{}/api/tags", base.trim_end_matches("/api").trim_end_matches("/v1"))
    } else {
        format!("{base}/models")
    };
    let endpoint = url(&endpoint, false)?;
    let proxy = proxy(app, &target).await?;
    let mut builder = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(5));
    if let Some(u) = &proxy {
        builder = builder.proxy(Proxy::all(u.as_str()).map_err(|_| fail(422, "代理地址无效"))?);
    }
    let client = builder
        .build()
        .map_err(|_| fail(503, "无法初始化探测客户端"))?;
    let start = Instant::now();
    let result = client.get(endpoint).send().await;
    let elapsed = start.elapsed().as_millis() as u64;
    if app.db.run(false, move |c| load(c, pid)).await? != target
        || self::proxy(app, &target).await? != proxy
    {
        return Err(fail(409, "测试期间配置已改变，请重新测试"));
    }
    let (status, error) = match result {
        Ok(reply) => {
            let code = reply.status();
            let error = if code.is_redirection() || code.is_server_error() || code.as_u16() == 407 {
                Some(format!("HTTP {}", code.as_u16()))
            } else {
                None
            };
            (Some(code.as_u16()), error)
        }
        Err(e) => (
            None,
            Some(
                if e.is_timeout() {
                    "连接超时"
                } else {
                    "网络连接或证书验证失败"
                }
                .to_string(),
            ),
        ),
    };
    Ok(
        json!({"ok":error.is_none(),"latency_ms":elapsed,"proxy":proxy.as_ref().map(|p|p.as_str().trim_end_matches('/')),
        "error":error,"http_status":status}),
    )
}
