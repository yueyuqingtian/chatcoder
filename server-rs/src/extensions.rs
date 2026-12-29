//! 只有宿主显式预置、名称和参数完全一致的本机程序可用于读取 MCP 工具目录。
//! HTTP 声明本身不能授权启动；不经 shell、不继承账号配置、不从请求读取环境变量。
use crate::store::*;
use std::{path::Path, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout, Command},
    sync::{OwnedSemaphorePermit, Semaphore},
    time::timeout,
};

// plan-20261217-kernel：保留旧资料和手工连接器，仅隐藏退役的内置调试项。
pub(crate) const AVAILABLE_MCP_ROW:&str="(source IS NOT 'builtin' OR name IS NOT 'debugger')";
pub(crate) fn retired_builtin(source:&str,name:&str)->bool{source=="builtin"&&name=="debugger"}

#[derive(Clone)]
pub struct Catalog {
    entries: Arc<Vec<V>>,
    slots: Arc<Semaphore>,
}
impl Catalog {
    pub fn init() -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let entries = std::env::var("CHATCODER_LOCAL_MCP_CATALOG")
            .ok()
            .map(|s| serde_json::from_str::<Vec<V>>(&s))
            .transpose()?
            .unwrap_or_default();
        Ok(Self {
            entries: Arc::new(entries),
            slots: Arc::new(Semaphore::new(2)),
        })
    }
    // Queue linked-document reads briefly without holding a SQLite lease.
    pub async fn acquire_linked(&self) -> Result<OwnedSemaphorePermit> {
        tokio::time::timeout(
            std::time::Duration::from_millis(900),
            self.slots.clone().acquire_owned(),
        )
        .await
        .map_err(|_| fail(503, "本机目录读取排队超时"))?
        .map_err(|_| fail(503, "本机目录正在关闭"))
    }
    pub fn acquire(&self) -> Result<OwnedSemaphorePermit> {
        self.slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| fail(429, "本机目录读取繁忙，请稍后重试"))
    }
    pub async fn list(&self, row: &V) -> Result {
        if retired_builtin(row["source"].as_str().unwrap_or(""),row["name"].as_str().unwrap_or("")){
            return Err(fail(410,"内置调试连接器已下线"));
        }
        if row["transport"] != "stdio" {
            return Err(fail(400, "该连接器不是本机 stdio 服务"));
        }
        let entry = self
            .entries
            .iter()
            .find(|e| {
                e["name"] == row["name"]
                    && e["command"] == row["command"]
                    && e["args"] == row["args"]
            })
            .ok_or_else(|| fail(403, "本机连接器须先通过宿主授权"))?;
        if !row["env"].is_null() && !row["env"].as_object().is_some_and(|env| env.is_empty()) {
            return Err(fail(403, "目录握手不使用请求中的环境变量"));
        }
        let executable = entry["command"]
            .as_str()
            .map(Path::new)
            .filter(|p| p.is_absolute() && p.is_file())
            .ok_or_else(|| fail(400, "连接器程序不存在"))?;
        let args = entry["args"]
            .as_array()
            .ok_or_else(|| fail(400, "连接器参数格式错误"))?;
        let _slot = self.acquire()?;
        let mut cmd = Command::new(executable);
        for v in args {
            cmd.arg(v.as_str().ok_or_else(|| fail(400, "连接器参数格式错误"))?);
        }
        cmd.env_clear();
        for name in ["SYSTEMROOT", "WINDIR", "TEMP", "TMP"] {
            if let Some(val) = std::env::var_os(name) {
                cmd.env(name, val);
            }
        }
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let mut child = cmd
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| fail(400, "无法启动授权连接器"))?;
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        let result = timeout(Duration::from_secs(12), handshake(input, output)).await;
        if timeout(Duration::from_millis(300), child.wait())
            .await
            .is_err()
        {
            let _ = child.kill().await;
        }
        result.map_err(|_| fail(400, "MCP 握手超时"))?
    }
}
type Feed = BufReader<tokio::io::Take<ChildStdout>>;
fn bad() -> Fault {
    fail(400, "未获取到工具清单（命令可能不存在、超时或协议不兼容）")
}
async fn send(input: &mut ChildStdin, msg: V) -> Result<()> {
    let encoded = msg.to_string() + "\n";
    input.write_all(encoded.as_bytes()).await.map_err(|_| bad())
}
async fn receive(output: &mut Feed, id: usize) -> Result {
    let mut line = vec![];
    for _ in 0..128 {
        line.clear();
        if output
            .read_until(b'\n', &mut line)
            .await
            .map_err(|_| bad())?
            == 0
        {
            return Err(bad());
        }
        let row: V = serde_json::from_slice(&line).map_err(|_| bad())?;
        if row["jsonrpc"] != "2.0" || !row["error"].is_null() {
            return Err(bad());
        }
        if row["id"].as_u64() == Some(id as u64) {
            return Ok(row);
        }
    }
    Err(bad())
}
async fn handshake(mut input: ChildStdin, raw: ChildStdout) -> Result {
    let mut output = BufReader::new(raw.take(8 * 1024 * 1024));
    send(&mut input,json!({"jsonrpc":"2.0","id":0,"method":"initialize",
   "params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"chatcoder","version":env!("CARGO_PKG_VERSION")}}})).await?;
    let hello = receive(&mut output, 0).await?;
    if !matches!(
        hello["result"]["protocolVersion"].as_str(),
        Some("2024-11-05" | "2025-03-26" | "2025-06-18")
    ) {
        return Err(bad());
    }
    send(
        &mut input,
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
    )
    .await?;
    let mut all = vec![];
    let mut cursor = None;
    for id in 1..=32 {
        let mut request = json!({"jsonrpc":"2.0","id":id,"method":"tools/list"});
        if let Some(previous) = cursor.take() {
            request["params"] = json!({"cursor":previous})
        }
        send(&mut input, request).await?;
        let mut reply = receive(&mut output, id).await?;
        let part = reply["result"]["tools"].as_array_mut().ok_or_else(bad)?;
        if part
            .iter()
            .any(|item| !item["name"].is_string() || !item["inputSchema"].is_object())
        {
            return Err(bad());
        }
        all.append(part);
        if all.len() > 4096 {
            return Err(bad());
        }
        cursor = reply["result"]["nextCursor"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if cursor.is_none() {
            return if all.is_empty() {
                Err(bad())
            } else {
                Ok(V::Array(all))
            };
        }
    }
    Err(bad())
}

#[cfg(test)]
#[tokio::test]
async fn catalog_cancelled_waiter_releases_slots() {
    use std::time::Duration;
    let pool = Catalog {
        entries: Arc::new(vec![]),
        slots: Arc::new(Semaphore::new(2)),
    };
    let first = pool.acquire_linked().await.unwrap();
    let second = pool.acquire_linked().await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(10), pool.acquire_linked())
            .await
            .is_err()
    );
    drop(first);
    drop(second);
    let a = pool.acquire().unwrap();
    let b = pool.acquire().unwrap();
    assert!(pool.acquire().is_err());
    drop((a, b));
    assert!(pool.acquire_linked().await.is_ok());
}
