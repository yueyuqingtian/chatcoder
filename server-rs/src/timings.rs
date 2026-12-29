//! plan-20261216-native-qa：按静态路径模板采样，不保存查询串、请求参数、正文和用户路径。
//! 首次、错误、显式快照与常规成功样本分列；响应头为处理到生成响应的用时，不包含网络传输。
use crate::store::*;
use axum::{
    body::HttpBody,
    http::{HeaderValue, Method},
    response::Response,
};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

const WINDOW: usize = 200;
const MIN_WARM: usize = 20;
type Routes = HashMap<(&'static str, Method), Slot>;
const NO_FIRST: u64 = f64::NAN.to_bits();

#[derive(Default)]
struct HttpStats {
    routes: OnceLock<Routes>,
    missing_slot: AtomicU64,
}

#[derive(Default)]
struct Counts {
    n: AtomicU64,
    failed: AtomicU64,
    rejected: AtomicU64,
    snapshots: AtomicU64,
    slow: AtomicU64,
    subsequent_ok: AtomicU64,
    skipped: AtomicU64,
}

#[derive(Clone)]
struct Samples {
    latest_seq: u64,
    last_bytes: Option<u64>,
    recent: VecDeque<u64>,
    warm_ok: VecDeque<u64>,
}

impl Default for Samples {
    fn default() -> Self {
        Self {
            latest_seq: 0,
            last_bytes: None,
            recent: VecDeque::with_capacity(WINDOW),
            warm_ok: VecDeque::with_capacity(WINDOW),
        }
    }
}

struct Slot {
    counts: Counts,
    first_ok_ms: AtomicU64,
    samples: Mutex<Samples>,
}

impl Default for Slot {
    fn default() -> Self {
        Self {
            counts: Counts::default(),
            first_ok_ms: AtomicU64::new(NO_FIRST),
            samples: Mutex::new(Samples::default()),
        }
    }
}

#[derive(Default, Clone, Copy)]
struct Page {
    rows: usize,
    elapsed: Duration,
}
#[derive(Default)]
struct PageStats {
    queries: AtomicU64,
    skipped: AtomicU64,
    last: Mutex<Option<Page>>,
}
#[derive(Default, Clone)]
pub struct Stats(Arc<HttpStats>, Arc<PageStats>);

fn append(queue: &mut VecDeque<u64>, value: u64) {
    if queue.len() >= WINDOW {
        queue.pop_front();
    }
    queue.push_back(value);
}
fn ms(us: u64) -> f64 {
    us as f64 / 1000.0
}
fn pct(values: &[u64], p: usize) -> Option<f64> {
    let index = (values.len() * p).div_ceil(100).checked_sub(1)?;
    values.get(index).copied().map(ms)
}
impl Samples {
    fn record(&mut self, seq: u64, us: u64, warm: bool, bytes: Option<u64>) {
        if seq > self.latest_seq {
            self.latest_seq = seq;
            self.last_bytes = bytes;
        }
        append(&mut self.recent, us);
        if warm {
            append(&mut self.warm_ok, us);
        }
    }
}

impl Slot {
    fn record(&self, us: u64, status: u16, snapshot: bool, bytes: Option<u64>, slow: bool) {
        let c = &self.counts;
        // Count and sequence share the same ingress point, even for a skipped sample.
        let seq = c.n.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
        if status >= 500 {
            c.failed.fetch_add(1, Ordering::SeqCst);
        }
        if (400..500).contains(&status) {
            c.rejected.fetch_add(1, Ordering::SeqCst);
        }
        if slow {
            c.slow.fetch_add(1, Ordering::SeqCst);
        }
        if snapshot {
            c.snapshots.fetch_add(1, Ordering::SeqCst);
        }
        let warm = if (200..300).contains(&status) && !snapshot {
            // The successful CAS itself counts the first response, even if that writer
            // is paused here or never enters the optional window.
            let first = self.first_ok_ms.load(Ordering::SeqCst) == NO_FIRST
                && self
                    .first_ok_ms
                    .compare_exchange(NO_FIRST, ms(us).to_bits(), Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok();
            if !first {
                c.subsequent_ok.fetch_add(1, Ordering::SeqCst);
            }
            !first
        } else {
            false
        };
        match self.samples.try_lock() {
            Ok(mut samples) => samples.record(seq, us, warm, bytes),
            Err(_) => {
                c.skipped.fetch_add(1, Ordering::SeqCst);
            }
        }
    }

    fn row(&self, route: String) -> Option<V> {
        // Take the captured subset first, then subsequent successes, then the first.
        // A captured warm sample follows its subsequent counter, which follows the
        // winning first CAS. Cumulative counters aren't a transaction snapshot.
        let samples = self.samples.lock().unwrap_or_else(|error| error.into_inner()).clone();
        let c = &self.counts;
        let subsequent_ok = c.subsequent_ok.load(Ordering::SeqCst);
        let first = self.first_ok_ms.load(Ordering::SeqCst);
        let first_ok = (first != NO_FIRST).then(|| f64::from_bits(first));
        let direct_ok = subsequent_ok.saturating_add(u64::from(first_ok.is_some()));
        let errors = c.failed.load(Ordering::SeqCst);
        let rejected = c.rejected.load(Ordering::SeqCst);
        let slow = c.slow.load(Ordering::SeqCst);
        let snapshots = c.snapshots.load(Ordering::SeqCst);
        let skipped = c.skipped.load(Ordering::SeqCst);
        let n = c.n.load(Ordering::SeqCst);
        if n == 0 {
            return None;
        }
        // An older captured body is not the last response if the latest ingress
        // sample was skipped, still in flight, or had no exact size hint.
        let bytes = if samples.latest_seq == n { samples.last_bytes } else { None };
        let mut all = Vec::from(samples.recent);
        let mut hot = Vec::from(samples.warm_ok);
        all.sort_unstable();
        hot.sort_unstable();
        let avg = if all.is_empty() {
            None
        } else {
            Some(all.iter().copied().map(ms).sum::<f64>() / all.len() as f64)
        };
        Some(json!({
            "route":route,"count":n,"errors":errors,"client_errors":rejected,
            "slow_count":slow,"snapshot_requests":snapshots,"bytes":bytes.unwrap_or(0),
            "bytes_known":bytes.is_some(),"window_count":all.len(),"avg_ms":avg,
            "samples_skipped":skipped,
            "p50_ms":pct(&all,50),"p95_ms":pct(&all,95),"p99_ms":pct(&all,99),"max_ms":pct(&all,100),
            "direct_ok":direct_ok,"first_ok_ms":first_ok,
            "warm_count":hot.len(),"warm_p50_ms":pct(&hot,50),"warm_p95_ms":pct(&hot,95),"warm_p99_ms":pct(&hot,99),
            "warm_rankable":hot.len()>=MIN_WARM
        }))
    }
}

impl Stats {
    pub(crate) fn install_http_routes(
        &self,
        keys: impl IntoIterator<Item = (&'static str, Method)>,
    ) {
        let mut routes = Routes::new();
        for key in keys {
            routes.entry(key).or_default();
        }
        // Reusing one Stats at assembly is allowed only with the same key set.
        if let Err(incoming) = self.0.routes.set(routes) {
            let installed = self.0.routes.get().expect("HTTP timing slots initialized");
            assert!(installed.len() == incoming.len()
                && incoming.keys().all(|key| installed.contains_key(key)),
                "HTTP timing slots changed after router assembly");
        }
    }

    pub fn response(
        &self,
        method: &Method,
        route: &'static str,
        elapsed: Duration,
        snapshot: bool,
        mut response: Response,
    ) -> Response {
        let us = elapsed.as_micros().min(u128::from(u64::MAX)) as u64;
        let status = response.status().as_u16();
        let bytes = response.body().size_hint().exact();
        let slow = us
            > if method == Method::GET || method == Method::HEAD {
                150_000
            } else {
                500_000
            };
        if let Some(slot) = self.0.routes.get().and_then(|r| r.get(&(route, method.clone()))) {
            slot.record(us, status, snapshot, bytes, slow);
        } else {
            // Do not lazily add an unbound key on a live request. Keep the response/header.
            self.0.missing_slot.fetch_add(1, Ordering::SeqCst);
        }
        if let Ok(value) = HeaderValue::from_str(&format!("{}.{:03}", us / 1000, us % 1000)) {
            response.headers_mut().insert("x-process-time-ms", value);
        }
        response
    }
    pub fn page(&self, rows: usize, elapsed: Duration) {
        // This is called inside the SQLite read lease. Count calls even when
        // diagnostics holds the sample lock; only the optional last pair can be dropped.
        self.1.queries.fetch_add(1, Ordering::Relaxed);
        match self.1.last.try_lock() {
            Ok(mut last) => *last = Some(Page { rows, elapsed }),
            Err(_) => {
                self.1.skipped.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
    pub fn output(&self) -> V {
        let mut entries = Vec::new();
        if let Some(routes) = self.0.routes.get() {
            for ((route, method), slot) in routes {
                if let Some(row) = slot.row(format!("{method} {route}")) {
                    entries.push(row);
                }
            }
        }
        // 兼容旧面板的全样本排序；新增榜单只含至少 20 次非快照成功热样。
        let order = |a: &V, b: &V, key: &str| {
            b[key]
                .as_f64()
                .unwrap_or_default()
                .total_cmp(&a[key].as_f64().unwrap_or_default())
                .then_with(|| a["route"].as_str().cmp(&b["route"].as_str()))
        };
        entries.sort_by(|a, b| order(a, b, "p95_ms"));
        let mut ranked = entries
            .iter()
            .filter(|row| row["warm_rankable"] == true)
            .collect::<Vec<_>>();
        ranked.sort_by(|a, b| order(a, b, "warm_p95_ms"));
        let ranked = ranked
            .into_iter()
            .map(|row| row["route"].clone())
            .collect::<Vec<_>>();
        // A diagnostic reader can recover the previous complete Copy pair from a
        // poisoned lock; writers skip it. The counters and pair aren't an atomic snapshot.
        let last = *self.1.last.lock().unwrap_or_else(|error| error.into_inner());
        let page = last.unwrap_or_default();
        json!({"http":entries,"warm_order":ranked,"sample_capacity":WINDOW,"warm_min":MIN_WARM,
            "http_capture":{"missing_slot":self.0.missing_slot.load(Ordering::SeqCst)},
            "message_window":{
                "queries":self.1.queries.load(Ordering::Relaxed),
                "last_rows":page.rows,"last_query_ms":page.elapsed.as_secs_f64()*1000.,
                "skipped":self.1.skipped.load(Ordering::Relaxed),"last_sample_known":last.is_some()
            }})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    fn add(stats: &Stats, path: &'static str, n: u64, status: u16, snapshot: bool) {
        let response = Response::builder()
            .status(status)
            .body(Body::from("abc"))
            .unwrap();
        let response = stats.response(
            &Method::GET,
            path,
            Duration::from_millis(n),
            snapshot,
            response,
        );
        assert_eq!(response.headers()["x-process-time-ms"], format!("{n}.000"));
    }
    #[test]
    fn page_count_survives_a_contended_optional_last_sample() {
        let stats = Stats::default();
        assert_eq!(stats.output()["message_window"], json!({
            "queries":0,"last_rows":0,"last_query_ms":0.,"skipped":0,"last_sample_known":false
        }));
        stats.page(9, Duration::from_millis(3));
        let held = stats.1.last.lock().unwrap();
        let (done, returned) = std::sync::mpsc::channel();
        let writer = stats.clone();
        let record = std::thread::spawn(move || {
            writer.page(99, Duration::from_millis(20));
            done.send(()).unwrap();
        });
        let result = returned.recv_timeout(Duration::from_secs(3));
        // Release even on a regression so a failed assertion cannot strand the thread.
        drop(held);
        record.join().unwrap();
        assert!(result.is_ok(), "diagnostic sampling waited for the last-pair lock");
        assert_eq!(stats.output()["message_window"], json!({
            "queries":2,"last_rows":9,"last_query_ms":3.,"skipped":1,"last_sample_known":true
        }));
        stats.page(11, Duration::from_millis(7));
        assert_eq!(stats.output()["message_window"], json!({
            "queries":3,"last_rows":11,"last_query_ms":7.,"skipped":1,"last_sample_known":true
        }));
    }

    #[test]
    fn contended_http_window_drops_no_counts_header_or_first_success() {
        let stats = Stats::default();
        let route = "/test";
        stats.install_http_routes([(route, Method::GET)]);
        let table = stats.0.routes.get().unwrap();
        let slot = &table[&(route, Method::GET)];
        let held = slot.samples.lock().unwrap();
        let cloned = stats.clone();
        let (done, returned) = std::sync::mpsc::channel();
        let writer = std::thread::spawn(move || {
            add(&cloned, route, 11, 200, false);
            add(&cloned, route, 12, 403, false);
            add(&cloned, route, 170, 503, false);
            add(&cloned, route, 15, 200, true);
            done.send(()).unwrap();
        });
        let result = returned.recv_timeout(Duration::from_secs(3));
        drop(held);
        writer.join().unwrap();
        assert!(result.is_ok(), "HTTP response waited for its diagnostics window");
        let out = stats.output();
        let row = &out["http"][0];
        for (key, expected) in [
            ("count", 4), ("direct_ok", 1), ("errors", 1), ("client_errors", 1),
            ("slow_count", 1), ("snapshot_requests", 1), ("samples_skipped", 4),
            ("window_count", 0), ("warm_count", 0), ("bytes", 0),
        ] {
            assert_eq!(row[key], expected, "{key}");
        }
        assert_eq!(row["first_ok_ms"], 11.);
        assert_eq!(row["bytes_known"], false);
        add(&stats, route, 16, 200, false);
        let out = stats.output();
        let row = &out["http"][0];
        assert_eq!(row["bytes"], 3);
        assert_eq!(row["bytes_known"], true);
        assert_eq!(row["warm_count"], 1);
        assert_eq!(row["direct_ok"], 2);
        assert_eq!(row["first_ok_ms"], 11.);
    }

    #[test]
    fn first_cas_counts_immediately_while_a_later_success_enters_the_window() {
        let stats = Stats::default();
        let route = "/test";
        stats.install_http_routes([(route, Method::GET)]);
        let slot = &stats.0.routes.get().unwrap()[&(route, Method::GET)];
        // Pause the first response immediately after its CAS, before its sample capture.
        slot.counts.n.fetch_add(1, Ordering::SeqCst);
        assert_eq!(
            slot.first_ok_ms.compare_exchange(NO_FIRST, ms(0).to_bits(), Ordering::SeqCst, Ordering::SeqCst),
            Ok(NO_FIRST),
        );
        slot.record(12, 200, false, Some(4), false);
        let out = stats.output();
        let row = &out["http"][0];
        assert_eq!(row["count"], 2);
        assert_eq!(row["first_ok_ms"], 0.);
        assert_eq!(row["direct_ok"], 2);
        assert_eq!(row["warm_count"], 1);
    }

    #[test]
    fn latest_known_size_is_never_inferred_from_an_older_captured_sample() {
        let stats = Stats::default();
        let route = "/test";
        stats.install_http_routes([(route, Method::GET)]);
        let slot = &stats.0.routes.get().unwrap()[&(route, Method::GET)];
        slot.record(10, 200, false, Some(8), false);
        slot.record(12, 200, false, Some(9), false);
        let mut sample = slot.samples.lock().unwrap();
        // Account one newer, skipped response without asking a potentially regressed
        // writer to take this same mutex; the held-lock case above exercises that writer.
        slot.counts.n.fetch_add(1, Ordering::SeqCst);
        slot.counts.skipped.fetch_add(1, Ordering::SeqCst);
        // Simulate late completion of an older window write; it cannot become the latest.
        sample.record(1, 5, false, Some(21));
        assert_eq!(sample.latest_seq, 2);
        assert_eq!(sample.last_bytes, Some(9));
        drop(sample);
        let out = stats.output();
        assert_eq!(out["http"][0]["bytes_known"], false);
        assert_eq!(out["http"][0]["bytes"], 0);
        slot.record(25, 200, false, None, false);
        let out = stats.output();
        assert_eq!(out["http"][0]["bytes_known"], false);
        assert_eq!(out["http"][0]["bytes"], 0);
        slot.record(30, 200, false, Some(0), false);
        let out = stats.output();
        assert_eq!(out["http"][0]["bytes_known"], true);
        assert_eq!(out["http"][0]["bytes"], 0);
    }


    #[test]
    fn successful_warm_samples_are_not_diluted_by_rejections_or_snapshots() {
        let stats = Stats::default();
        let route = "/api/test/{id}";
        stats.install_http_routes([(route, Method::GET)]);
        add(&stats, route, 1000, 400, false);
        add(&stats, route, 5, 200, true);
        add(&stats, route, 400, 200, false);
        add(&stats, route, 1, 503, false);
        for i in 1..20 {
            add(&stats, route, i, 200, false);
        }
        assert_eq!(stats.output()["warm_order"], json!([]));
        add(&stats, route, 20, 200, false);
        let result = stats.output();
        assert_eq!(result["warm_order"], json!(["GET /api/test/{id}"]));
        let r = &result["http"][0];
        for (key, value) in [
            ("count", 24),
            ("direct_ok", 21),
            ("warm_count", 20),
            ("errors", 1),
            ("client_errors", 1),
            ("slow_count", 2),
            ("snapshot_requests", 1),
            ("bytes", 3),
        ] {
            assert_eq!(r[key], value, "{key}");
        }
        assert_eq!(r["first_ok_ms"], 400.);
        assert_eq!(r["warm_p95_ms"], 19.);
        assert_eq!(r["warm_p99_ms"], 20.);
    }
    #[test]
    fn rolling_capacity_order_and_empty_state() {
        let stats = Stats::default();
        assert_eq!(stats.output()["http"], json!([]));
        stats.install_http_routes([
            ("/low", Method::GET), ("/high", Method::GET), ("/error", Method::GET),
        ]);
        assert_eq!(stats.output()["http"], json!([]));
        for n in 0..=220 {
            add(&stats, "/low", 2, 200, false);
            add(&stats, "/high", n, 200, false);
        }
        add(&stats, "/error", 700, 500, false);
        let result = stats.output();
        assert!(result["http"][0]["warm_p95_ms"].is_null());
        assert_eq!(result["warm_order"], json!(["GET /high", "GET /low"]));
        assert_eq!(result["http"][1]["count"], 221);
        assert_eq!(result["http"][1]["warm_count"], 200);
        assert_eq!(result["http"][1]["warm_p95_ms"], 210.);
        assert_eq!(result["http"][1]["window_count"], 200);
    }
}
