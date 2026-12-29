//! plan-ownedpause-01 仅在私有交换完成、当前租约与原宿主状态均已验证后调用。
//! 请求来自桥内部已发出的状态帧，不能使用 HTTP 输入或关闭历史作为凭证。
use serde_json::{Value, json};

fn positive(v: &Value) -> bool {
    matches!(v.as_u64(), Some(1..=9_007_199_254_740_991))
}
fn token(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 32
            && s.bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    })
}

pub fn status_sample(sent: &Value, reply: &Value) -> Option<Value> {
    let scope = &sent["scope"];
    let sample = &reply["sample"];
    if sent.as_object()?.len() != 5
        || sent["op"] != "status"
        || !positive(&sent["id"])
        || scope.as_object()?.len() != 5
        || !["profile", "actor"].iter().all(|k| token(&scope[*k]))
        || scope["profile"] == scope["actor"]
        || !["project", "session", "generation"]
            .iter()
            .all(|k| positive(&scope[*k]))
        || !token(&sent["handle"])
        || !token(&sent["viewEpoch"])
        || reply["ok"] != true
        || reply.get("error").is_some()
        || ["id", "scope", "handle"]
            .iter()
            .any(|k| sent[*k] != reply[*k])
        || reply["report"]["connected"] != true
        || reply["report"]["paused"] != true
        || sample.as_object()?.len() != 5
        || sample["id"] != sent["id"]
        || sample["viewEpoch"] != sent["viewEpoch"]
        || !positive(&sample["pause"])
        || !matches!(sample["line"].as_u64(), Some(4 | 5))
        || sample["sequence"].as_u64()? > 9_007_199_254_740_991
    {
        return None;
    }
    // plan-ownedpause-01 私有句柄和代次不送到渲染层，不缓存上一帧。
    Some(json!({"line":sample["line"],"sequence":sample["sequence"]}))
}
