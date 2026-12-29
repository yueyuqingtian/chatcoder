//! plan-20261217-kernel：分离许可等待、阻塞池调度、事务锁、领域处理、提交与响应编码。
//! 只以已注册路径和读写方向聚合，争用时丢样计数，不持有 SQL、查询串或用户行。
use serde_json::{Value as V, json};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

#[derive(Default, Clone)]
pub struct Metrics(Arc<State>);
type Key = (&'static str, bool);
const N: usize = 6;
type Sample = [u64; N];
const LABELS: [&str; N] = ["permit", "worker", "begin", "action", "commit", "encode"];
#[derive(Default)]
struct State {
    samples: Mutex<BTreeMap<Key, VecDeque<Sample>>>,
    skipped: AtomicU64,
}
pub struct Span {
    metrics: Metrics,
    key: Key,
    at: Instant,
    values: Sample,
}
impl Metrics {
    pub fn begin(&self, route: &'static str, write: bool) -> Span {
        Span {
            metrics: self.clone(),
            key: (route, write),
            at: Instant::now(),
            values: [0; N],
        }
    }
    pub fn snapshot(&self) -> V {
        let snapshot = self.0.samples.lock().unwrap().clone();
        let mut rows = vec![];
        for ((route, write), window) in snapshot {
            let mut row = json!({"route":route,"write":write,"samples":window.len()});
            for (i, name) in LABELS.iter().enumerate() {
                let mut values = window.iter().map(|sample| sample[i]).collect::<Vec<_>>();
                values.sort_unstable();
                let pct = |p: usize| values[(values.len() * p).div_ceil(100) - 1];
                row[*name] = json!({"p50":pct(50),"p95":pct(95),"p99":pct(99)});
            }
            rows.push(row);
        }
        json!({"unit":"us","capacity":200,"skipped":self.0.skipped.load(Ordering::Relaxed),"windows":rows})
    }
}
impl Span {
    pub fn mark(&mut self, phase: usize) {
        let now = Instant::now();
        self.values[phase] = now
            .duration_since(self.at)
            .as_micros()
            .min(u64::MAX as u128) as u64;
        self.at = now;
    }
    pub fn finish(self) {
        let state = &self.metrics.0;
        if let Ok(mut samples) = state.samples.try_lock() {
            let window = samples.entry(self.key).or_default();
            if window.len() >= 200 {
                window.pop_front();
            }
            window.push_back(self.values);
        } else {
            state.skipped.fetch_add(1, Ordering::Relaxed);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_and_never_waits_for_reporting() {
        let metrics = Metrics::default();
        let held = metrics.0.samples.lock().unwrap();
        metrics.begin("test", false).finish();
        drop(held);
        for _ in 0..220 {
            metrics.begin("test", true).finish();
        }
        let report = metrics.snapshot();
        assert_eq!(report["skipped"], 1);
        assert_eq!(report["windows"][0]["samples"], 200);
    }
}
