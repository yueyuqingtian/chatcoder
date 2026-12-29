//! plan-ui08-1 桌面端浏览器宿主桥，1:1 复刻老版 orchestration/browser/bridge.py。
//! 桌面端连接 `/ws/global` 后发送 `browser.host.hello` 登记为宿主；服务端下发 `browser.request`，宿主回 `browser.response`。
use crate::{store::*, ws::Hub};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot};

pub(crate) const PROTOCOL_VERSION: i64 = 1;
pub(crate) const KIT_VERSION: i64 = 10;
// plan-core4-1228：构建时合成一个自执行闭包，页面内只有一份元素身份表，不向页面导出内部帮助函数。
pub(crate) const KIT_SOURCE:&str=concat!(
    "(()=>{if(window.__ccKit?.v===10)return 'present';\n",
    include_str!("../assets/browser-kit.js"),"\n",
    include_str!("../assets/browser-kit-targets.js"),"\n",
    include_str!("../assets/browser-kit-observe.js"),"\nreturn 'installed';})()"
);
const UNKNOWN_TTL: Duration = Duration::from_secs(180);

fn request_id() -> String {
    let mut bytes = [0u8; 16];
    let _ = SystemRandom::new().fill(&mut bytes);
    format!("{:032x}", u128::from_be_bytes(bytes))
}

struct HostConn {
    conn_id: u64,
    host_id: String,
    version: i64,
    capabilities: Vec<String>,
    connected_at: Instant,
    tx: mpsc::UnboundedSender<String>,
}

struct Pending {
    conn_id: u64,
    tx: oneshot::Sender<std::result::Result<V, String>>,
}

#[derive(Default)]
struct State {
    next_conn: u64,
    hosts: HashMap<u64, HostConn>,
    pending: HashMap<String, Pending>,
    unknown: HashMap<String, Instant>,
}

#[derive(Clone, Default)]
pub(crate) struct BrowserBridge(Arc<Mutex<State>>);

static GLOBAL_BRIDGE: LazyLock<BrowserBridge> = LazyLock::new(BrowserBridge::default);

pub(crate) fn global() -> &'static BrowserBridge {
    &GLOBAL_BRIDGE
}

impl BrowserBridge {
    pub(crate) fn register(
        &self,
        payload: &V,
        tx: mpsc::UnboundedSender<String>,
    ) -> (u64, String) {
        let mut st = self.0.lock().unwrap();
        st.next_conn += 1;
        let conn_id = st.next_conn;
        let host_id = payload["host_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| request_id()[..8].to_owned());
        let version = payload["protocol"].as_i64().unwrap_or(0);
        let capabilities = payload["capabilities"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(V::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        st.hosts.insert(
            conn_id,
            HostConn {
                conn_id,
                host_id: host_id.clone(),
                version,
                capabilities,
                connected_at: Instant::now(),
                tx: tx.clone(),
            },
        );
        drop(st);
        let welcome = json!({
            "event": "browser.host.welcome",
            "payload": {
                "protocol": PROTOCOL_VERSION,
                "kit_version": KIT_VERSION,
                "kit_source": KIT_SOURCE,
                "host_id": host_id,
            }
        })
        .to_string();
        let _ = tx.send(welcome);
        (conn_id, host_id)
    }

    pub(crate) fn unregister(&self, conn_id: u64) {
        let mut st = self.0.lock().unwrap();
        st.hosts.remove(&conn_id);
        let dropped: Vec<String> = st
            .pending
            .iter()
            .filter(|(_, p)| p.conn_id == conn_id)
            .map(|(k, _)| k.clone())
            .collect();
        for rid in dropped {
            if let Some(p) = st.pending.remove(&rid) {
                let _ = p.tx.send(Err("桌面端连接已断开".into()));
            }
        }
    }

    pub(crate) fn has_host(&self) -> bool {
        self.0
            .lock()
            .unwrap()
            .hosts
            .values()
            .any(|h| h.version == PROTOCOL_VERSION)
    }

    #[allow(dead_code)]
    pub(crate) fn status(&self) -> V {
        let st = self.0.lock().unwrap();
        let active = st
            .hosts
            .values()
            .filter(|h| h.version == PROTOCOL_VERSION)
            .max_by_key(|h| h.connected_at);
        let headless = crate::global::limits().browser_headless;
        match active {
            Some(h) => json!({
                "connected": true,
                "host_id": h.host_id,
                "protocol": h.version,
                "capabilities": h.capabilities,
                "browser_headless": headless,
            }),
            None => json!({"connected": false, "browser_headless": headless}),
        }
    }

    #[allow(dead_code)]
    pub(crate) async fn request(
        &self,
        session_id: i64,
        op: &str,
        args: V,
        timeout_dur: Duration,
    ) -> Result<V> {
        let rid = request_id();
        let (conn_id, sender, rx) = {
            let mut st = self.0.lock().unwrap();
            let Some(host) = st
                .hosts
                .values()
                .filter(|h| h.version == PROTOCOL_VERSION)
                .max_by_key(|h| h.connected_at)
            else {
                return Err(fail(503, "没有已连接的桌面端浏览器"));
            };
            // plan-core4-1228：宿主可能在能力查询后切换。老宿主不识别融合目标，会把空坐标解释成原点。
            let required=match op{
                "batch"=>Some("batch"),
                "mouse"|"keys"|"text" if args.get("target").is_some()||args.get("frame").is_some()=>Some("target_input"),
                _=>None,
            };
            if required.is_some_and(|cap|!host.capabilities.iter().any(|v|v==cap)){
                return Err(fail(409,"浏览器宿主已变更，未派发，请重新观察页面"));
            }
            let (tx, rx) = oneshot::channel();
            let conn_id = host.conn_id;
            let sender = host.tx.clone();
            st.pending.insert(rid.clone(), Pending { conn_id, tx });
            (conn_id, sender, rx)
        };
        let frame = json!({
            "event": "browser.request",
            "payload": {
                "request_id": rid,
                "session_id": session_id,
                "op": op,
                "args": args,
            }
        })
        .to_string();
        if sender.send(frame).is_err() {
            self.unregister(conn_id);
            return Err(fail(503, "发送到桌面端浏览器失败"));
        }
        match tokio::time::timeout(timeout_dur, rx).await {
            Ok(Ok(Ok(val))) => Ok(val),
            Ok(Ok(Err(msg))) => Err(fail(502, msg)),
            Ok(Err(_)) => Err(fail(503, "桌面端浏览器连接已中断")),
            Err(_) => {
                let mut st = self.0.lock().unwrap();
                st.pending.remove(&rid);
                let now = Instant::now();
                st.unknown.retain(|_, ts| now.duration_since(*ts) <= UNKNOWN_TTL);
                st.unknown.insert(rid, now);
                Err(fail(
                    504,
                    format!(
                        "浏览器操作超时（{op}）：宿主可能已经执行了这次操作，请先核对页面状态再决定是否重试"
                    ),
                ))
            }
        }
    }

    pub(crate) fn resolve(&self, payload: &V) -> bool {
        let rid = payload["request_id"].as_str().unwrap_or("");
        if rid.is_empty() {
            return false;
        }
        let mut st = self.0.lock().unwrap();
        let Some(entry) = st.pending.remove(rid) else {
            let _ = st.unknown.remove(rid);
            return false;
        };
        let res = if payload["ok"] == true {
            let val = &payload["result"];
            Ok(if val.is_object() {
                val.clone()
            } else {
                json!({"value": val})
            })
        } else {
            Err(payload["error"]
                .as_str()
                .unwrap_or("浏览器操作失败")
                .to_owned())
        };
        let _ = entry.tx.send(res);
        true
    }
}

#[allow(dead_code)]
pub(crate) fn notify_unavailable(_hub: &Hub, req_id: &str, ev: &str) -> String {
    json!({
        "event": "ack",
        "payload": {
            "ref": req_id,
            "event": ev,
            "ok": false,
            "error": "当前内置浏览器代理未连接或不支持远程指令",
        }
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn registers_dispatches_and_resolves_browser_host() {
        let bridge = BrowserBridge::default();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (cid, _) = bridge.register(&json!({"protocol": 1, "host_id": "h1", "capabilities": ["click"]}), tx);
        assert!(bridge.has_host());
        let welcome: V = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
        assert_eq!(welcome["event"], "browser.host.welcome");
        let b2 = bridge.clone();
        let task = tokio::spawn(async move {
            b2.request(1, "snapshot", json!({}), Duration::from_secs(2)).await
        });
        let req: V = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
        assert_eq!(req["event"], "browser.request");
        let rid = req["payload"]["request_id"].as_str().unwrap().to_owned();
        assert!(bridge.resolve(&json!({"request_id": rid, "ok": true, "result": {"title": "demo"}})));
        let res = task.await.unwrap().unwrap();
        assert_eq!(res["title"], "demo");
        bridge.unregister(cid);
        assert!(!bridge.has_host());
    }
}
