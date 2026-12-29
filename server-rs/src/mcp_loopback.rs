//! Closed, source-only single-endpoint MCP transport. Not registered in the
//! product, and there is deliberately no production lease issuer. A future
//! issuer must own explicit consent and pin the connector revision and live
//! owner; neither configuration rows nor renderer input create a lease.
use reqwest::{
    Client, Response, StatusCode, Url,
    header::{ACCEPT, CONTENT_ENCODING, CONTENT_TYPE, HeaderMap, PROXY_AUTHENTICATE, SET_COOKIE, WWW_AUTHENTICATE},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{collections::BTreeSet, net::{Ipv4Addr, SocketAddr}, num::{NonZeroU16, NonZeroU64}, time::{Duration, Instant}};
use tokio::{sync::watch, time::timeout};

const PREFIX: &str = "http://127.0.0.1:";
const PATH: &str = "/mcp";
const REQUEST_LIMIT: usize = 2 * 1024;
const RESPONSE_LIMIT: usize = 64 * 1024;
const TOOL_LIMIT: usize = 24;
const TEXT_LIMIT: usize = 24 * 1024;
const ROUND_LIMIT: Duration = Duration::from_secs(4);

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Fault {
    BeforeSend,
    Unconfirmed,
    UnexpectedResponse,
    TooLarge,
    ToolRejected,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Endpoint(NonZeroU16);

impl Endpoint {
    fn parse_exact(raw: &str) -> Option<Self> {
        let port = raw.strip_prefix(PREFIX)?.strip_suffix(PATH)?;
        if port.is_empty() || port.len() > 5 || port.starts_with('0') ||
            !port.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        Some(Self(NonZeroU16::new(port.parse::<u16>().ok()?)?))
    }

    fn url(self) -> Result<Url, Fault> {
        Url::parse(&format!("{PREFIX}{}{PATH}", self.0)).map_err(|_| Fault::BeforeSend)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Owner {
    connector: NonZeroU64,
    revision: NonZeroU64,
    project: NonZeroU64,
    session: NonZeroU64,
    turn: NonZeroU64,
}

enum Action {
    Discover,
    Call { tool: String, args: Map<String, Value> },
}

impl Action {
    fn method(&self) -> &'static str {
        match self {
            Self::Discover => "tools/list",
            Self::Call { .. } => "tools/call",
        }
    }

    fn request(&self, id: NonZeroU16) -> Result<Vec<u8>, Fault> {
        let params = match self {
            Self::Discover => json!({}),
            Self::Call { tool, args } if valid_tool(tool) => json!({"name":tool,"arguments":args}),
            Self::Call { .. } => return Err(Fault::BeforeSend),
        };
        let bytes = serde_json::to_vec(&json!({
            "jsonrpc":"2.0","id":id.get(),"method":self.method(),"params":params,
        })).map_err(|_| Fault::BeforeSend)?;
        if bytes.len() > REQUEST_LIMIT { return Err(Fault::TooLarge); }
        Ok(bytes)
    }
}

/// One owner, one destination and one action. Consumed for every attempt;
/// no retry or discovery fallback. Intentionally neither Clone nor Deserialize.
pub(crate) struct Lease {
    owner: Owner,
    endpoint: Endpoint,
    action: Action,
    id: NonZeroU16,
    expires: Instant,
    live: watch::Receiver<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ToolSchema {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(rename = "inputSchema")]
    input_schema: Map<String, Value>,
}

#[derive(Debug)]
pub(crate) enum Data {
    Listed(Vec<ToolSchema>),
    Called(String),
}

#[derive(Debug)]
pub(crate) struct Receipt {
    owner: Owner,
    data: Data,
}

impl Lease {
    fn remaining(&self, now: Instant) -> Result<Duration, Fault> {
        if !*self.live.borrow() || !self.live.has_changed().is_ok_and(|changed| !changed) {
            return Err(Fault::BeforeSend);
        }
        self.expires.checked_duration_since(now).filter(|d| !d.is_zero())
            .map(|d| d.min(ROUND_LIMIT)).ok_or(Fault::BeforeSend)
    }

    pub(crate) async fn run(mut self) -> Result<Receipt, Fault> {
        self.remaining(Instant::now())?;
        let request = self.action.request(self.id)?;
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .pool_max_idle_per_host(0)
            .connect_timeout(Duration::from_millis(900))
            .timeout(ROUND_LIMIT)
            .build()
            .map_err(|_| Fault::BeforeSend)?;
        let endpoint = self.endpoint.url()?;
        let peer = SocketAddr::from((Ipv4Addr::LOCALHOST, self.endpoint.0.get()));
        let call = client.post(endpoint.clone())
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json")
            .body(request)
            .build().map_err(|_| Fault::BeforeSend)?;
        // A pending revocation wins before the first transport poll. Canceling
        // after that poll does not prove delivery didn't occur or permit resends.
        let remaining = self.remaining(Instant::now())?;
        let action = &self.action;
        let id = self.id;
        let data = tokio::select! {
            biased;
            _ = self.live.changed() => return Err(Fault::Unconfirmed),
            result = timeout(remaining, async move {
                let mut response = client.execute(call).await.map_err(|_| Fault::Unconfirmed)?;
                if response.url() != &endpoint || response.remote_addr() != Some(peer) {
                    return Err(Fault::UnexpectedResponse);
                }
                let body = read_reply(&mut response).await?;
                decode(&body, id, action)
            }) => result.map_err(|_| Fault::Unconfirmed)??,
        };
        if self.remaining(Instant::now()).is_err() { return Err(Fault::Unconfirmed); }
        Ok(Receipt { owner: self.owner, data })
    }
}

fn verify_headers(status: StatusCode, headers: &HeaderMap, bytes: Option<u64>) -> Result<(), Fault> {
    if status != StatusCode::OK || [SET_COOKIE, WWW_AUTHENTICATE, PROXY_AUTHENTICATE, CONTENT_ENCODING]
        .iter().any(|h| headers.contains_key(h)) {
        return Err(Fault::UnexpectedResponse);
    }
    let content_types = headers.get_all(CONTENT_TYPE);
    let mut types = content_types.iter();
    let Some(raw) = types.next().and_then(|s| s.to_str().ok()) else {
        return Err(Fault::UnexpectedResponse);
    };
    let mut parts = raw.split(';').map(str::trim);
    if types.next().is_some() || !parts.next().is_some_and(|s| s.eq_ignore_ascii_case("application/json")) ||
        parts.next().is_some_and(|s| !s.eq_ignore_ascii_case("charset=utf-8")) || parts.next().is_some() {
        return Err(Fault::UnexpectedResponse);
    }
    if bytes.is_some_and(|n| n > RESPONSE_LIMIT as u64) { return Err(Fault::TooLarge); }
    Ok(())
}

fn append_bytes(out: &mut Vec<u8>, chunk: &[u8]) -> Result<(), Fault> {
    if chunk.len() > RESPONSE_LIMIT.saturating_sub(out.len()) {
        return Err(Fault::TooLarge);
    }
    out.extend_from_slice(chunk);
    Ok(())
}

async fn read_reply(response: &mut Response) -> Result<Vec<u8>, Fault> {
    verify_headers(response.status(), response.headers(), response.content_length())?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Fault::Unconfirmed)? {
        append_bytes(&mut bytes, &chunk)?;
    }
    Ok(bytes)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope<T> {
    jsonrpc: String,
    id: u16,
    result: T,
}

fn envelope<T: serde::de::DeserializeOwned>(bytes: &[u8], id: NonZeroU16) -> Result<T, Fault> {
    if bytes.len() > RESPONSE_LIMIT { return Err(Fault::TooLarge); }
    let wire: Envelope<T> = serde_json::from_slice(bytes).map_err(|_| Fault::UnexpectedResponse)?;
    if wire.jsonrpc != "2.0" || wire.id != id.get() { return Err(Fault::UnexpectedResponse); }
    Ok(wire.result)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Listing { tools: Vec<ToolSchema> }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Answer {
    content: Vec<TextPart>,
    #[serde(rename = "isError")]
    is_error: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TextPart {
    #[serde(rename = "type")]
    kind: String,
    text: String,
}

fn valid_tool(name: &str) -> bool {
    !name.is_empty() && name.len() <= 80 &&
        name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn decode(bytes: &[u8], id: NonZeroU16, action: &Action) -> Result<Data, Fault> {
    match action {
        Action::Discover => {
            let Listing { tools } = envelope(bytes, id)?;
            let mut names = BTreeSet::new();
            if tools.len() > TOOL_LIMIT || tools.iter().any(|item|
                !valid_tool(&item.name) || !names.insert(item.name.as_str()) ||
                item.description.len() > 512 ||
                item.input_schema.get("type").and_then(Value::as_str) != Some("object")
            ) {
                return Err(Fault::UnexpectedResponse);
            }
            Ok(Data::Listed(tools))
        }
        Action::Call { .. } => {
            let Answer { content, is_error } = envelope(bytes, id)?;
            if is_error { return Err(Fault::ToolRejected); }
            let [part] = content.as_slice() else { return Err(Fault::UnexpectedResponse); };
            if part.kind != "text" || part.text.is_empty() { return Err(Fault::UnexpectedResponse); }
            if part.text.len() > TEXT_LIMIT { return Err(Fault::TooLarge); }
            Ok(Data::Called(part.text.clone()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::{HeaderValue, LOCATION};
    use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpListener};

    fn id() -> NonZeroU16 { NonZeroU16::new(17).unwrap() }
    fn call() -> Action { Action::Call { tool: "fixture_marker".into(), args: Map::new() } }

    fn authorized_fixture(endpoint: Endpoint, action: Action, now: Instant) -> (watch::Sender<bool>, Lease) {
        let (tx, live) = watch::channel(true);
        let n = NonZeroU64::new(1).unwrap();
        (tx, Lease {
            owner: Owner { connector: n, revision: n, project: n, session: n, turn: n },
            endpoint, action, id: id(), expires: now + ROUND_LIMIT, live,
        })
    }

    #[test]
    fn endpoint_accepts_only_exact_numeric_ipv4_and_fixed_path() {
        assert_eq!(Endpoint::parse_exact("http://127.0.0.1:34567/mcp").unwrap().0.get(), 34567);
        for bad in [
            "http://127.0.0.1:0/mcp", "http://127.0.0.1:0001/mcp", "http://127.0.0.1:65536/mcp",
            "http://127.0.0.1/mcp", "http://127.0.0.1:12/anything", "http://127.0.0.1:12/mcp/",
            "http://127.0.0.1:12/mcp?x", "http://127.0.0.1:12/mcp#x",
            "http://localhost:12/mcp", "https://127.0.0.1:12/mcp", "http://[::1]:12/mcp",
            "http://127.0.0.2:12/mcp", "http://127.0.0.1:12/mcp\r\n",
        ] {
            assert_eq!(Endpoint::parse_exact(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn expiry_revocation_and_owner_drop_are_closed() {
        let now = Instant::now();
        let (grant, lease) = authorized_fixture(Endpoint(id()), Action::Discover, now);
        assert_eq!(lease.remaining(now), Ok(ROUND_LIMIT));
        assert_eq!(lease.remaining(now + ROUND_LIMIT), Err(Fault::BeforeSend));
        grant.send(false).unwrap();
        assert_eq!(lease.remaining(now), Err(Fault::BeforeSend));
        grant.send(true).unwrap(); // The old lease cannot be re-armed.
        assert_eq!(lease.remaining(now), Err(Fault::BeforeSend));
        let (grant, lease) = authorized_fixture(Endpoint(id()), call(), now);
        drop(grant);
        assert_eq!(lease.remaining(now), Err(Fault::BeforeSend));
    }

    #[test]
    fn typed_json_shapes_no_wrong_id_method_or_response_kind() {
        let listing = br#"{"jsonrpc":"2.0","id":17,"result":{"tools":[{"name":"fixture_marker","inputSchema":{"type":"object"}}]}}"#;
        assert!(matches!(decode(listing, id(), &Action::Discover), Ok(Data::Listed(rows)) if rows.len()==1));
        assert!(matches!(decode(listing, id(), &call()), Err(Fault::UnexpectedResponse)));
        let result = br#"{"jsonrpc":"2.0","id":17,"result":{"content":[{"type":"text","text":"synthetic"}],"isError":false}}"#;
        assert!(matches!(decode(result, id(), &call()), Ok(Data::Called(s)) if s=="synthetic"));
        for bad in [
            br#"{"jsonrpc":"2.0","id":18,"result":{}}"#.as_slice(),
            br#"{"jsonrpc":"2.0","id":"17","result":{"tools":[]}}"#,
            br#"{"jsonrpc":"2.0","id":17,"id":17,"result":{"tools":[]}}"#,
            br#"{"jsonrpc":"2.0","id":17,"error":{},"result":{"tools":[]}}"#,
            br#"{"jsonrpc":"2.0","id":17,"result":{"tools":[{"name":"x","inputSchema":{} }]}}"#,
        ] {
            assert!(matches!(decode(bad, id(), &Action::Discover), Err(Fault::UnexpectedResponse)));
        }
        let sent: Value = serde_json::from_slice(&call().request(id()).unwrap()).unwrap();
        assert_eq!(sent, json!({"jsonrpc":"2.0","id":17,"method":"tools/call",
            "params":{"name":"fixture_marker","arguments":{}}}));
    }

    #[test]
    fn transport_rejects_redirects_mismatched_type_and_size() {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
        assert_eq!(verify_headers(StatusCode::OK, &headers, None), Ok(()));
        headers.insert(LOCATION, HeaderValue::from_static("/invalid"));
        assert_eq!(verify_headers(StatusCode::PERMANENT_REDIRECT, &headers, None), Err(Fault::UnexpectedResponse));
        assert_eq!(verify_headers(StatusCode::OK, &headers, Some((RESPONSE_LIMIT+1) as u64)), Err(Fault::TooLarge));
        headers.append(CONTENT_TYPE, HeaderValue::from_static("text/plain"));
        assert_eq!(verify_headers(StatusCode::OK, &headers, None), Err(Fault::UnexpectedResponse));
        let mut reply = Vec::new();
        assert_eq!(append_bytes(&mut reply, &vec![0;RESPONSE_LIMIT]), Ok(()));
        assert_eq!(append_bytes(&mut reply, b"1"), Err(Fault::TooLarge));
        assert_eq!(reply.len(), RESPONSE_LIMIT);
        assert!(matches!(decode(&vec![0;RESPONSE_LIMIT+1], id(), &call()), Err(Fault::TooLarge)));
        let long = Action::Call { tool:"fixture_marker".into(), args: [("big".into(), json!("A".repeat(REQUEST_LIMIT)))].into_iter().collect() };
        assert_eq!(long.request(id()), Err(Fault::TooLarge));
    }

    #[tokio::test]
    #[ignore = "explicit isolated synthetic loopback execution only"]
    async fn authorized_single_loopback_round_trip() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let endpoint = Endpoint(NonZeroU16::new(listener.local_addr().unwrap().port()).unwrap());
        let proof = tokio::spawn(async move {
            let (mut socket, peer) = listener.accept().await.unwrap();
            assert!(peer.ip().is_loopback());
            let needle = b"\r\n\r\n";
            let mut bytes = Vec::new();
            let end = loop {
                if let Some(offset) = bytes.windows(needle.len()).position(|slice| slice == needle) {
                    break offset;
                }
                assert!(bytes.len() < 8192);
                bytes.push(socket.read_u8().await.unwrap());
            };
            let head = std::str::from_utf8(&bytes[..end]).unwrap().to_ascii_lowercase();
            assert!(head.starts_with("post /mcp http/1.1\r\n"));
            for name in ["authorization:", "proxy-authorization:", "cookie:", "x-chatcoder-desktop:"] {
                assert!(!head.lines().skip(1).any(|line| line.starts_with(name)));
            }
            let len: usize = head.lines().find_map(|line| line.strip_prefix("content-length:"))
                .unwrap().trim().parse().unwrap();
            assert!((1..=REQUEST_LIMIT).contains(&len));
            let mut body = vec![0; len];
            socket.read_exact(&mut body).await.unwrap();
            let request: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(request, json!({"jsonrpc":"2.0","id":17,"method":"tools/call",
                "params":{"name":"fixture_marker","arguments":{}}}));
            let reply = r#"{"jsonrpc":"2.0","id":17,"result":{"content":[{"type":"text","text":"fixture receipt"}],"isError":false}}"#;
            let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len());
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let (_permit, lease) = authorized_fixture(endpoint, call(), Instant::now());
        let receipt = lease.run().await.unwrap();
        assert_eq!(receipt.owner.connector.get(), 1);
        assert!(matches!(receipt.data, Data::Called(s) if s=="fixture receipt"));
        timeout(ROUND_LIMIT, proof).await.unwrap().unwrap();
    }
}
