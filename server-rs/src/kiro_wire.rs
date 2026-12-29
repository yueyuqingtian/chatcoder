//! plan-20261217-kernel：导入时只能把登录资料发往所选区域的固定积分端点，禁止自定义转发与重定向。
use crate::store::*;
use chrono::DateTime;
use reqwest::{Client, Url};
use std::time::Duration;
use zeroize::Zeroizing;

fn invalid() -> Fault {
    fail(422, "请选择有效的 Kiro 登录资料并核对区域和有效期")
}
fn bad() -> Fault {
    fail(502, "未取得可核对的 Kiro 积分，请检查区域和网络后重试")
}
pub fn base(region: &str) -> Result<String> {
    let parts = region.split('-').collect::<Vec<_>>();
    if !(3..=4).contains(&parts.len())
        || parts[0].len() != 2
        || region.len() > 32
        || !parts[..parts.len() - 1]
            .iter()
            .all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_lowercase()))
        || !matches!(parts.last(),Some(n) if n.len()==1 && matches!(n.as_bytes()[0],b'1'..=b'9'))
    {
        return Err(invalid());
    }
    Ok(format!("https://q.{region}.amazonaws.com"))
}
pub fn region(url: &str) -> Result<&str> {
    let value = url
        .strip_prefix("https://q.")
        .and_then(|s| s.strip_suffix(".amazonaws.com"))
        .ok_or_else(invalid)?;
    if base(value)? != url {
        return Err(invalid());
    }
    Ok(value)
}
pub struct Login {
    pub token: Zeroizing<String>,
    pub profile: String,
    pub region: String,
    pub expires: String,
}
impl Login {
    pub fn parse(mut body: V) -> Result<Self> {
        let fields = body.as_object_mut().ok_or_else(invalid)?;
        let token = match fields.remove("access_token") {
            Some(V::String(s)) => Zeroizing::new(s),
            _ => return Err(invalid()),
        };
        if !fields
            .keys()
            .all(|k| matches!(k.as_str(), "profile_arn" | "region" | "expires_at"))
            || !(12..=16384).contains(&token.len())
            || !token.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(invalid());
        }
        let region = body["region"].as_str().ok_or_else(invalid)?.to_string();
        base(&region)?;
        let profile = match body.get("profile_arn") {
            None | Some(V::Null) => String::new(),
            Some(V::String(s))
                if s.is_empty()
                    || (s.starts_with("arn:aws:")
                        && s.len() <= 300
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-_:/.".contains(&b))) =>
            {
                s.clone()
            }
            _ => return Err(invalid()),
        };
        let expires = body["expires_at"].as_str().unwrap_or_default().to_string();
        let row = Self {
            token,
            region,
            profile,
            expires,
        };
        row.valid()?;
        Ok(row)
    }
    pub fn valid(&self) -> Result<()> {
        // 凭证永久有效：导入或读取时不再按本地过期时间拦截。
        Ok(())
    }
    pub fn encode(&self) -> Zeroizing<Vec<u8>> {
        // plan-20261217-kernel：凭据与有效期同封，禁止通过改资料库延长授权。
        let mut data = Zeroizing::new(Vec::new());
        for part in [&*self.token, &self.region, &self.profile, &self.expires] {
            data.extend_from_slice(part.as_bytes());
            data.push(b'\n');
        }
        data
    }
    pub fn decode(data: &[u8]) -> Result<Self> {
        let mut parts = std::str::from_utf8(data).map_err(|_| invalid())?.lines();
        let mut take = || parts.next().map(str::to_string).ok_or_else(invalid);
        let row = Self {
            token: Zeroizing::new(take()?),
            region: take()?,
            profile: take()?,
            expires: take()?,
        };
        if parts.next().is_some() {
            return Err(invalid());
        }
        base(&row.region)?;
        row.valid()?;
        Ok(row)
    }
}
fn pick<'a>(body: &'a V, fields: &[&str]) -> Option<&'a V> {
    fields
        .iter()
        .find_map(|k| body.get(*k).filter(|v| !v.is_null()))
}
fn value(v: &V, keys: &[&str]) -> Result<f64> {
    let x = pick(v, keys).ok_or_else(bad)?;
    x.as_f64()
        .or_else(|| x.as_str()?.parse().ok())
        .filter(|n| n.is_finite() && *n >= 0.)
        .ok_or_else(bad)
}
fn normalize(body: &V) -> Result {
    let mut list = Vec::new();
    let entries = match pick(
        body,
        &["usageBreakdownList", "usageBreakdown", "breakdowns"],
    ) {
        Some(V::Array(a)) if a.len() <= 128 && !a.is_empty() => a.as_slice(),
        Some(V::Array(a)) if a.is_empty() => std::slice::from_ref(body),
        None => std::slice::from_ref(body),
        _ => return Err(bad()),
    };
    for row in entries {
        let kind = pick(row, &["resourceType", "type"])
            .and_then(V::as_str)
            .unwrap_or("CREDIT")
            .to_ascii_uppercase();
        if kind.is_empty()
            || kind.len() > 48
            || !kind.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
        {
            return Err(bad());
        }
        let used = value(row, &["currentUsageWithPrecision", "currentUsage", "used"])?;
        let limit = value(row, &["usageLimitWithPrecision", "usageLimit", "limit"])?;
        list.push(json!({"type":kind,"used":used,"limit":limit,"remaining":(limit-used).max(0.)}));
    }
    let item = list
        .iter()
        .find(|v| v["type"] == "CREDIT")
        .unwrap_or(&list[0]);
    let reset = pick(body, &["nextDateReset", "resetAt", "resetDate"]).and_then(|v| match v {
        V::Number(n) => Some(n.to_string()),
        V::String(s) if DateTime::parse_from_rfc3339(s).is_ok() => Some(s.to_string()),
        _ => None,
    });
    Ok(
        json!({"available":item["limit"].as_f64().unwrap_or_default()>0.0,"used":item["used"],"limit":item["limit"],
        "remaining":item["remaining"],"unit":"credits","reset_at":reset,"breakdown":list}),
    )
}

#[derive(Clone, Default)]
pub struct Remote {
    #[cfg(test)]
    pub fixture: Option<(u16, reqwest::Certificate)>,
}
impl Remote {
    pub async fn quota(&self, s: &Login) -> Result {
        s.valid()?;
        let url =
            Url::parse(&format!("{}/getUsageLimits", base(&s.region)?)).map_err(|_| invalid())?;
        let mut builder = Client::builder()
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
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
            builder = builder.proxy(proxy);
        }
        #[cfg(test)]
        let (builder, url) = match &self.fixture {
            Some((port, cert)) => (
                builder
                    .add_root_certificate(cert.clone())
                    .resolve("byok.invalid", ([127, 0, 0, 1], *port).into()),
                Url::parse(&format!("https://byok.invalid:{port}/getUsageLimits")).unwrap(),
            ),
            None => (builder, url),
        };
        let mut url = url;
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("isEmailRequired", "false")
                .append_pair("origin", "AI_EDITOR")
                .append_pair("resourceType", "AGENTIC_REQUEST");
            if !s.profile.is_empty() {
                q.append_pair("profileArn", &s.profile);
            }
        }
        let mut res = builder
            .build()
            .map_err(|err| fail(502, crate::wire::format_net_error("Kiro 客户端初始化", &err)))?
            .get(url)
            .bearer_auth(&*s.token)
            .send()
            .await
            .map_err(|err| fail(502, crate::wire::format_net_error("Kiro", &err)))?;
        let status = res.status().as_u16();
        match status {
            200 => {}
            401 | 403 => {
                let snippet = crate::wire::read_error_snippet(&mut res).await;
                return Err(fail(401, crate::wire::format_http_error("Kiro 授权校验失败", status, &snippet)));
            }
            429 => {
                let snippet = crate::wire::read_error_snippet(&mut res).await;
                return Err(fail(429, crate::wire::format_http_error("Kiro 请求过于频繁", status, &snippet)));
            }
            _ => {
                let snippet = crate::wire::read_error_snippet(&mut res).await;
                return Err(fail(502, crate::wire::format_http_error("Kiro", status, &snippet)));
            }
        }
        let mut bytes = Zeroizing::new(Vec::new());
        while let Some(chunk) = res
            .chunk()
            .await
            .map_err(|err| fail(502, crate::wire::format_net_error("Kiro 读取响应", &err)))?
        {
            if bytes.len() + chunk.len() > 512 * 1024 {
                return Err(fail(502, "Kiro 响应体超过 512 KiB 上限"));
            }
            bytes.extend_from_slice(&chunk);
        }
        let body: V = serde_json::from_slice(&bytes)
            .map_err(|_| fail(502, "Kiro 返回了无法解析的 JSON 响应"))?;
        normalize(&body)
    }
}
#[test]
fn rejects_other_hosts_and_invalid_usage() {
    for r in [
        "us-east-1@example.org",
        "us-east-1/",
        "us-east-1.",
        "us--1",
        "us-east-1.evil",
        "US-East-1",
        "",
    ] {
        assert!(base(r).is_err());
    }
    assert_eq!(
        region(&base("eu-central-1").unwrap()).unwrap(),
        "eu-central-1"
    );
    for v in [
        json!({}),
        json!({"used":"NaN","limit":2}),
        json!({"used":0,"limit":-1}),
        json!({"usageBreakdownList":[{}]}),
    ] {
        assert!(normalize(&v).is_err());
    }
    let q=normalize(&json!({"usageBreakdown":[{"type":"request","used":2,"limit":9},
        {"resourceType":"CREDIT","currentUsageWithPrecision":5.5,"usageLimit":4}],"token":"hidden"})).unwrap();
    assert_eq!(q["remaining"], 0.0);
    assert!(!q.to_string().contains("hidden"));
}
