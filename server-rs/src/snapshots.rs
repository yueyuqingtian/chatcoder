//! 显式 opt-in 的轻量元数据短快照。正文、diff、内容检索和默认请求都不复用。
use crate::{input::Input, store::*};
use std::path::Path;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::OnceCell;
const TTL: Duration = Duration::from_millis(650);
const MAX: usize = 32;
type Slot = Arc<OnceCell<(Instant, V)>>;
#[derive(Default, Clone)]
pub struct Snapshots(Arc<Mutex<HashMap<String, Slot>>>);

pub fn key(root: &Path, i: &Input) -> Option<String> {
    match i.route {
        "/api/git/status"
        | "/api/git/status-all"
        | "/api/git/repos"
        | "/api/git/branches"
        | "/api/git/log"
        | "/api/git/stashes"
        | "/api/git/diff-stat"
        | "/api/projects/{project_id}/repo-candidates" => {}
        "/api/projects/{project_id}/files/search"
            if i.query.get("mode").is_none_or(|m| m == "path") => {}
        _ => return None,
    }
    let mut pairs = i.query.iter().collect::<Vec<_>>();
    pairs.sort_unstable();
    let key = serde_json::to_string(&(root, i.route, pairs)).ok()?;
    (key.len() <= 3072).then_some(key)
}
impl Snapshots {
    pub fn clear(&self) {
        self.0.lock().unwrap().clear()
    }
    pub async fn load(&self, key: Option<String>, run: impl Future<Output = Result>) -> Result {
        let Some(k) = key else { return run.await };
        let slot = {
            let mut active = self.0.lock().unwrap();
            active.retain(|_, s| s.get().is_none_or(|(t, _)| t.elapsed() < TTL));
            if active.len() >= MAX && !active.contains_key(&k) {
                None
            } else {
                Some(active.entry(k.clone()).or_default().clone())
            }
        };
        let Some(slot) = slot else { return run.await };
        let reply = slot
            .get_or_try_init(|| async {
                let v = run.await?;
                Ok::<_, Fault>((Instant::now(), v))
            })
            .await;
        // 大记录允许同一波请求共享结果，但不常驻内存。写操作 clear 后老请求不会重新填充新一代。
        if reply.is_err() || reply.as_ref().is_ok_and(|(_, v)| large(v)) {
            let mut active = self.0.lock().unwrap();
            if active.get(&k).is_some_and(|s| Arc::ptr_eq(s, &slot)) {
                active.remove(&k);
            }
        }
        reply.map(|(_, v)| v.clone())
    }
}
fn large(v: &V) -> bool {
    fn visit(v: &V, max: &mut usize) -> bool {
        *max = max.saturating_sub(24);
        if *max == 0 {
            return true;
        }
        match v {
            V::String(s) => {
                *max = max.saturating_sub(s.len());
                *max == 0
            }
            V::Object(m) => m.values().any(|n| visit(n, max)),
            V::Array(a) => a.iter().any(|n| visit(n, max)),
            _ => false,
        }
    }
    visit(v, &mut (256 * 1024))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn one_origin_per_generation() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let c = Snapshots::default();
        let n = AtomicUsize::new(0);
        let load = || {
            c.load(Some("a".into()), async {
                tokio::task::yield_now().await;
                Ok(json!(n.fetch_add(1, Ordering::Relaxed)))
            })
        };
        let (a, b) = tokio::join!(load(), load());
        assert_eq!(a.unwrap(), 0);
        assert_eq!(b.unwrap(), 0);
        c.clear();
        assert_eq!(load().await.unwrap(), 1);
        assert_eq!(c.load(None, async { Ok(json!(42)) }).await.unwrap(), 42);
        assert_eq!(load().await.unwrap(), 1);
    }
}
