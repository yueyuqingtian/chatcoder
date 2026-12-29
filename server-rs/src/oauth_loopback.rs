//! plan-20261217-kernel：授权回调只绑定本机。每次尝试独立持有监听与校验材料，取消时同时释放。
use crate::{room_live::key, store::*};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Url;
use ring::digest::{SHA256, digest};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};
use zeroize::Zeroizing;

fn invalid() -> Fault {
    fail(400, "未取得有效的浏览器授权，请重新登录")
}
pub struct Callback {
    pub uri: String,
    pub state: String,
    pub verifier: Zeroizing<String>,
    listener: JoinHandle<Result<Zeroizing<String>>>,
}
impl Drop for Callback {
    fn drop(&mut self) {
        self.listener.abort()
    }
}
impl Callback {
    pub async fn bind(path: &'static str, seconds: u64) -> Result<Self> {
        Self::local("localhost", path, seconds).await
    }
    pub async fn ipv4(path: &'static str, seconds: u64) -> Result<Self> {
        Self::local("127.0.0.1", path, seconds).await
    }
    async fn local(name: &str, path: &'static str, seconds: u64) -> Result<Self> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|_| fail(503, "本机回调监听不可用"))?;
        let port = listener.local_addr().map_err(|_| invalid())?.port();
        let host = format!("{name}:{port}");
        let uri = format!("http://{host}{path}");
        let state = key()? + &key()?;
        let verifier = Zeroizing::new(key()? + &key()?);
        let expected = state.clone();
        let task = tokio::spawn(async move {
            let wait = async {
                loop {
                    let (mut socket, peer) = listener.accept().await.map_err(|_| invalid())?;
                    if !peer.ip().is_loopback() {
                        continue;
                    }
                    let answer = tokio::time::timeout(
                        Duration::from_secs(3),
                        receive(&mut socket, &host, path, &expected),
                    )
                    .await;
                    if let Ok(Some(code)) = answer {
                        return code;
                    }
                }
            };
            tokio::time::timeout(Duration::from_secs(seconds), wait)
                .await
                .map_err(|_| fail(408, "浏览器授权超时"))?
        });
        Ok(Self {
            uri,
            state,
            verifier,
            listener: task,
        })
    }
    pub fn challenge(&self) -> String {
        URL_SAFE_NO_PAD.encode(digest(&SHA256, self.verifier.as_bytes()).as_ref())
    }
    pub fn ta3_challenge(&self) -> String {
        crate::ta3_pkce::challenge(self.verifier.as_str())
    }
    pub fn ready(&self) -> bool {
        self.listener.is_finished()
    }
    pub async fn code(&mut self) -> Result<Zeroizing<String>> {
        (&mut self.listener).await.map_err(|_| invalid())?
    }
}
fn parse(raw: &[u8], host: &str, path: &str, state: &str) -> Option<Result<Zeroizing<String>>> {
    let mut lines = std::str::from_utf8(raw).ok()?.split("\r\n");
    let line = lines
        .next()?
        .strip_prefix("GET ")?
        .strip_suffix(" HTTP/1.1")?;
    let (target, query) = line.split_once('?')?;
    if target != path {
        return None;
    }
    let mut hosts = lines
        .filter_map(|line| line.split_once(':'))
        .filter(|(k, _)| k.eq_ignore_ascii_case("host"));
    if hosts.next()?.1.trim() != host || hosts.next().is_some() {
        return None;
    }
    let url = Url::parse(&format!("http://{host}{path}?{query}")).ok()?;
    let mut valid = false;
    let mut code = None;
    let mut refused = false;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "state" if !valid && v == state => valid = true,
            "authCodeInfo" if path == "/authorize" && code.is_none() => {
                let mut obj: V = serde_json::from_str(&v).ok()?;
                let V::String(s) = obj.get_mut("AuthCode")?.take() else {
                    return None;
                };
                if s.is_empty() || s.len() > 4096 || !s.bytes().all(|b| b.is_ascii_graphic()) {
                    return None;
                }
                code = Some(Zeroizing::new(s));
            }
            "authCodeInfo" => return None,
            "error_code" if path == "/authorize" => refused = true,
            "code" if path == "/authorize" => return None,
            "code"
                if code.is_none()
                    && !v.is_empty()
                    && v.len() <= 4096
                    && v.bytes().all(|b| b.is_ascii_graphic()) =>
            {
                code = Some(Zeroizing::new(v.into_owned()))
            }
            "code" | "state" => return None,
            "error" => refused = true,
            _ => {}
        }
    }
    if !valid {
        return None;
    }
    if refused {
        return Some(Err(invalid()));
    }
    Some(Ok(code?))
}
async fn receive(
    socket: &mut TcpStream,
    host: &str,
    path: &str,
    state: &str,
) -> Option<Result<Zeroizing<String>>> {
    let mut raw = Zeroizing::new([0u8; 16384]);
    let mut size = 0;
    while size < raw.len() {
        let n = socket.read(&mut raw[size..]).await.ok()?;
        if n == 0 {
            return None;
        }
        size += n;
        if raw[..size].windows(4).any(|b| b == b"\r\n\r\n") {
            break;
        }
    }
    let header = raw[..size].windows(4).position(|b| b == b"\r\n\r\n")?;
    let result = parse(&raw[..header], host, path, state);
    let (status, text) = match &result {
        Some(Ok(_)) => ("200 OK", "已收到回调，请返回 ChatCoder 核对登录结果。"),
        Some(Err(_)) => ("400 Bad Request", "未获授权，请返回应用重试。"),
        None => ("400 Bad Request", "无效回调。"),
    };
    let reply = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
        text.len()
    );
    let _ = socket.write_all(reply.as_bytes()).await;
    result
}

#[test]
fn reject_foreign_or_ambiguous_callback() {
    for query in [
        "state=s&state=s&code=a",
        "code=a",
        "state=s&code=a&code=b",
        "state=other&code=a",
        "state=s&code=%0A",
    ] {
        let raw = format!("GET /callback?{query} HTTP/1.1\r\nHost: localhost:123");
        assert!(parse(raw.as_bytes(), "localhost:123", "/callback", "s").is_none());
    }
    let raw = b"GET /callback?state=s&code=a HTTP/1.1\r\nHost: other:123";
    assert!(parse(raw, "localhost:123", "/callback", "s").is_none());
}
