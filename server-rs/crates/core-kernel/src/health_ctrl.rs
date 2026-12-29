//! plan-20261219-native-master：全局健康调控与自适应背压门控（00-ARCHITECTURE.md §4.4）。
//! 叠加于 7 类路由 `Group`：AIMD 并发伸缩（无锁 `in_flight`）、交互高压让路、
//! 固定容量延迟环（P50/P95/P99）、`Closed -> Open -> HalfOpen -> Closed` 熔断器；
//! **`Control` 通道永受保护**：不降档、不让路、不熔断。

use serde::Serialize;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, atomic::{AtomicUsize, Ordering}},
    time::{Duration, Instant},
};

pub const DEFAULT_RING_CAPACITY: usize = 200;

/// 路由舱壁分组（与 `kernel::Group` 一一对应；Wave 2 通过 `From<kernel::Group>` 衔接）。
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LaneGroup { Control, Interactive, Analytics, Transfer, Index, Probe, Stream }

impl LaneGroup {
    pub const ALL: [Self; 7] = [Self::Control, Self::Interactive, Self::Analytics, Self::Transfer, Self::Index, Self::Probe, Self::Stream];
    pub fn name(self) -> &'static str {
        match self {
            Self::Control => "control",
            Self::Interactive => "interactive",
            Self::Analytics => "analytics",
            Self::Transfer => "transfer",
            Self::Index => "index",
            Self::Probe => "probe",
            Self::Stream => "stream",
        }
    }
    pub fn default_capacity(self) -> usize {
        match self {
            Self::Control => 32, Self::Interactive => 128, Self::Analytics => 2,
            Self::Transfer => 8, Self::Index => 12, Self::Probe => 4, Self::Stream => 128,
        }
    }
    pub fn yields_to_interactive(self) -> bool {
        matches!(self, Self::Analytics | Self::Index | Self::Probe)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CircuitState { Closed, Open, HalfOpen }

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RejectionReason { ConcurrencyLimit, InteractivePressureShed, CircuitOpen, HalfOpenProbeBusy }

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub struct GateRejection {
    pub group: LaneGroup,
    pub status: u16,
    pub retry_after_secs: u64,
    pub reason: RejectionReason,
}

#[derive(Clone, Debug)]
pub struct LanePolicy {
    pub min_limit: usize,
    pub initial_limit: usize,
    pub max_limit: usize,
    pub target_p95_us: u64,
    pub hard_p95_us: u64,
    pub additive_step: usize,
    pub multiplicative_beta: f64,
    pub adjust_interval: Duration,
    pub min_samples_for_adjust: usize,
    pub failure_threshold: u32,
    pub open_duration: Duration,
    pub half_open_max_probes: usize,
    pub half_open_success_threshold: u32,
}

impl LanePolicy {
    pub fn for_group(group: LaneGroup) -> Self {
        let cap = group.default_capacity();
        if group == LaneGroup::Control {
            return Self {
                min_limit: cap, initial_limit: cap, max_limit: cap,
                target_p95_us: 25_000, hard_p95_us: 100_000,
                additive_step: 0, multiplicative_beta: 1.0,
                adjust_interval: Duration::from_secs(1), min_samples_for_adjust: usize::MAX,
                failure_threshold: u32::MAX, open_duration: Duration::ZERO,
                half_open_max_probes: 0, half_open_success_threshold: 0,
            };
        }
        let min_limit = match group {
            LaneGroup::Analytics | LaneGroup::Probe => 1,
            LaneGroup::Transfer | LaneGroup::Index => 2,
            LaneGroup::Interactive | LaneGroup::Stream => 16,
            LaneGroup::Control => cap,
        };
        let (target_ms, hard_ms) = match group {
            LaneGroup::Interactive => (120, 400),
            LaneGroup::Analytics => (300, 1_000),
            LaneGroup::Transfer => (400, 1_500),
            LaneGroup::Index => (250, 900),
            LaneGroup::Probe => (800, 2_500),
            LaneGroup::Stream => (150, 500),
            LaneGroup::Control => (25, 100),
        };
        Self {
            min_limit, initial_limit: cap, max_limit: cap,
            target_p95_us: target_ms * 1_000, hard_p95_us: hard_ms * 1_000,
            additive_step: 1, multiplicative_beta: 0.75,
            adjust_interval: Duration::from_secs(2), min_samples_for_adjust: 8,
            failure_threshold: 5, open_duration: Duration::from_secs(5),
            half_open_max_probes: 1, half_open_success_threshold: 2,
        }
    }
}

#[derive(Clone, Debug)]
pub struct LatencyRing { buf: Vec<u64>, cap: usize, head: usize, len: usize }

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
pub struct LatencyPercentiles { pub samples: usize, pub p50: u64, pub p95: u64, pub p99: u64, pub max: u64, pub avg: u64 }

impl LatencyRing {
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self { buf: Vec::with_capacity(cap), cap, head: 0, len: 0 }
    }
    pub fn push(&mut self, value_us: u64) {
        if self.buf.len() < self.cap {
            self.buf.push(value_us);
            self.len = self.buf.len();
        } else {
            self.buf[self.head] = value_us;
            self.head = (self.head + 1) % self.cap;
        }
    }
    pub fn len(&self) -> usize { self.len }
    pub fn is_empty(&self) -> bool { self.len == 0 }
    pub fn percentiles(&self) -> LatencyPercentiles {
        if self.len == 0 { return LatencyPercentiles::default(); }
        let mut sorted = self.buf.clone();
        sorted.sort_unstable();
        let pct = |p: usize| sorted[(sorted.len() * p).div_ceil(100) - 1];
        let sum: u128 = sorted.iter().map(|&v| u128::from(v)).sum();
        LatencyPercentiles { samples: sorted.len(), p50: pct(50), p95: pct(95), p99: pct(99), max: *sorted.last().unwrap_or(&0), avg: (sum / sorted.len() as u128) as u64 }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct LaneSnapshot {
    pub group: &'static str,
    pub capacity: usize,
    pub effective_limit: usize,
    pub min_limit: usize,
    pub in_flight: usize,
    pub peak_in_flight: usize,
    pub rejected: u64,
    pub shed_pressure: u64,
    pub circuit_open_rejected: u64,
    pub circuit_state: CircuitState,
    pub retry_after_secs: u64,
    pub consecutive_failures: u32,
    pub total_errors: u64,
    pub half_open_probes_in_flight: usize,
    pub latency_us: LatencyPercentiles,
    pub latency_ms: LatencyMsSummary,
    pub last_adjustment_reason: &'static str,
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct LatencyMsSummary { pub p50: f64, pub p95: f64, pub p99: f64 }

/// 对接 `/api/diagnostics/performance` 的统一健康快照（含前端分配器联动建议）。
#[derive(Clone, Debug, Serialize)]
pub struct PerformanceHealthSnapshot {
    pub interactive_pressure: bool,
    pub suggested_frontend_tier_hint: &'static str,
    pub groups: Vec<LaneSnapshot>,
}

impl PerformanceHealthSnapshot {
    pub fn to_diagnostics_value(&self) -> Value { serde_json::to_value(self).unwrap_or(Value::Null) }
}

struct LaneMutable {
    effective_limit: usize,
    peak_in_flight: usize,
    rejected: u64,
    shed_pressure: u64,
    circuit_open_rejected: u64,
    circuit: CircuitState,
    opened_at: Option<Instant>,
    consecutive_failures: u32,
    total_errors: u64,
    half_open_in_flight: usize,
    half_open_successes: u32,
    last_adjusted: Instant,
    last_adjustment_reason: &'static str,
    ring: LatencyRing,
}

struct LaneState { group: LaneGroup, policy: LanePolicy, in_flight: AtomicUsize, inner: Mutex<LaneMutable> }

impl LaneState {
    fn new(group: LaneGroup, policy: LanePolicy, now: Instant) -> Self {
        let initial = policy.initial_limit.clamp(policy.min_limit, policy.max_limit);
        Self {
            group, policy, in_flight: AtomicUsize::new(0),
            inner: Mutex::new(LaneMutable {
                effective_limit: initial, peak_in_flight: 0, rejected: 0, shed_pressure: 0, circuit_open_rejected: 0,
                circuit: CircuitState::Closed, opened_at: None, consecutive_failures: 0, total_errors: 0,
                half_open_in_flight: 0, half_open_successes: 0, last_adjusted: now, last_adjustment_reason: "initial",
                ring: LatencyRing::new(DEFAULT_RING_CAPACITY),
            }),
        }
    }
    fn retry_after_secs(&self, st: &LaneMutable, now: Instant) -> u64 {
        if st.circuit != CircuitState::Open { return 1; }
        let Some(opened_at) = st.opened_at else { return self.policy.open_duration.as_secs().max(1); };
        self.policy.open_duration.saturating_sub(now.saturating_duration_since(opened_at)).as_secs().max(1)
    }
    fn maybe_transition_half_open(&self, st: &mut LaneMutable, now: Instant) {
        if self.group == LaneGroup::Control || st.circuit != CircuitState::Open { return; }
        if let Some(opened_at) = st.opened_at {
            if now.saturating_duration_since(opened_at) >= self.policy.open_duration {
                st.circuit = CircuitState::HalfOpen;
                st.half_open_in_flight = 0;
                st.half_open_successes = 0;
                st.last_adjustment_reason = "circuit_half_open";
            }
        }
    }
}

/// 准入许可 RAII 守卫；Drop 时原子归还在途计数与半开探测槽位。
pub struct AdmissionPermit {
    controller: HealthController,
    group: LaneGroup,
    is_half_open_probe: bool,
    started: Instant,
    recorded: bool,
}

impl AdmissionPermit {
    pub fn finish(mut self, succeeded: bool, latency: Duration) {
        self.recorded = true;
        self.controller.release_and_record(self.group, self.is_half_open_probe, succeeded, latency, Instant::now());
    }
    pub fn elapsed(&self) -> Duration { self.started.elapsed() }
}

impl Drop for AdmissionPermit {
    fn drop(&mut self) {
        if !self.recorded {
            self.controller.release_and_record(self.group, self.is_half_open_probe, true, self.started.elapsed(), Instant::now());
        }
    }
}

#[derive(Clone)]
pub struct HealthController { lanes: Arc<BTreeMap<LaneGroup, LaneState>> }

impl Default for HealthController {
    fn default() -> Self { Self::new(BTreeMap::new()) }
}

impl HealthController {
    pub fn new(overrides: BTreeMap<LaneGroup, LanePolicy>) -> Self {
        let now = Instant::now();
        let lanes = LaneGroup::ALL.into_iter().map(|group| {
            let policy = overrides.get(&group).cloned().unwrap_or_else(|| LanePolicy::for_group(group));
            (group, LaneState::new(group, policy, now))
        }).collect();
        Self { lanes: Arc::new(lanes) }
    }

    pub fn interactive_pressure(&self) -> bool {
        let lane = &self.lanes[&LaneGroup::Interactive];
        let in_flight = lane.in_flight.load(Ordering::Acquire);
        let st = lane.inner.lock().unwrap_or_else(|e| e.into_inner());
        let high_util = st.effective_limit > 0 && in_flight * 10 >= st.effective_limit * 8;
        let high_p95 = st.ring.len() >= lane.policy.min_samples_for_adjust && st.ring.percentiles().p95 >= lane.policy.target_p95_us;
        high_util || high_p95 || st.circuit != CircuitState::Closed
    }

    pub fn try_acquire(&self, group: LaneGroup) -> Result<AdmissionPermit, GateRejection> {
        self.try_acquire_at(group, Instant::now())
    }

    pub fn try_acquire_at(&self, group: LaneGroup, now: Instant) -> Result<AdmissionPermit, GateRejection> {
        let lane = &self.lanes[&group];
        let pressure_shed = group.yields_to_interactive() && self.interactive_pressure();
        let (limit, is_half_open_probe) = {
            let mut st = lane.inner.lock().unwrap_or_else(|e| e.into_inner());
            lane.maybe_transition_half_open(&mut st, now);
            if group == LaneGroup::Control {
                (lane.policy.max_limit, false)
            } else {
                match st.circuit {
                    CircuitState::Open => {
                        st.circuit_open_rejected += 1;
                        st.rejected += 1;
                        return Err(GateRejection { group, status: 503, retry_after_secs: lane.retry_after_secs(&st, now), reason: RejectionReason::CircuitOpen });
                    }
                    CircuitState::HalfOpen => {
                        if st.half_open_in_flight >= lane.policy.half_open_max_probes.max(1) {
                            st.rejected += 1;
                            return Err(GateRejection { group, status: 503, retry_after_secs: 1, reason: RejectionReason::HalfOpenProbeBusy });
                        }
                        st.half_open_in_flight += 1;
                        (st.effective_limit, true)
                    }
                    CircuitState::Closed => (if pressure_shed { lane.policy.min_limit } else { st.effective_limit }, false),
                }
            }
        };

        // 无锁 CAS 递增在途数，缩容后立即阻止新增超额请求进入。
        let mut current = lane.in_flight.load(Ordering::Acquire);
        loop {
            if current >= limit {
                let mut st = lane.inner.lock().unwrap_or_else(|e| e.into_inner());
                if is_half_open_probe { st.half_open_in_flight = st.half_open_in_flight.saturating_sub(1); }
                st.rejected += 1;
                if pressure_shed { st.shed_pressure += 1; }
                return Err(GateRejection {
                    group, status: 503, retry_after_secs: 1,
                    reason: if pressure_shed { RejectionReason::InteractivePressureShed } else { RejectionReason::ConcurrencyLimit },
                });
            }
            match lane.in_flight.compare_exchange_weak(current, current + 1, Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => {
                    let mut st = lane.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if current + 1 > st.peak_in_flight { st.peak_in_flight = current + 1; }
                    break;
                }
                Err(actual) => current = actual,
            }
        }
        Ok(AdmissionPermit { controller: self.clone(), group, is_half_open_probe, started: now, recorded: false })
    }

    pub fn record_outcome_at(&self, group: LaneGroup, succeeded: bool, latency: Duration, now: Instant) {
        self.apply_outcome(group, false, succeeded, latency, now);
    }

    fn release_and_record(&self, group: LaneGroup, is_half_open_probe: bool, succeeded: bool, latency: Duration, now: Instant) {
        self.lanes[&group].in_flight.fetch_sub(1, Ordering::AcqRel);
        self.apply_outcome(group, is_half_open_probe, succeeded, latency, now);
    }

    fn apply_outcome(&self, group: LaneGroup, is_half_open_probe: bool, succeeded: bool, latency: Duration, now: Instant) {
        let lane = &self.lanes[&group];
        let us = latency.as_micros().min(u128::from(u64::MAX)) as u64;
        let mut st = lane.inner.lock().unwrap_or_else(|e| e.into_inner());
        st.ring.push(us);
        if is_half_open_probe { st.half_open_in_flight = st.half_open_in_flight.saturating_sub(1); }
        if group == LaneGroup::Control {
            if !succeeded { st.total_errors += 1; }
            return;
        }
        if succeeded {
            st.consecutive_failures = 0;
            if st.circuit == CircuitState::HalfOpen {
                st.half_open_successes += 1;
                if st.half_open_successes >= lane.policy.half_open_success_threshold.max(1) {
                    st.circuit = CircuitState::Closed;
                    st.opened_at = None;
                    st.half_open_successes = 0;
                    st.effective_limit = lane.policy.min_limit;
                    st.last_adjustment_reason = "circuit_recovered";
                    st.last_adjusted = now;
                }
            }
        } else {
            st.total_errors += 1;
            st.consecutive_failures = st.consecutive_failures.saturating_add(1);
            if st.circuit == CircuitState::HalfOpen || st.consecutive_failures >= lane.policy.failure_threshold {
                st.circuit = CircuitState::Open;
                st.opened_at = Some(now);
                st.half_open_successes = 0;
                st.effective_limit = lane.policy.min_limit;
                st.last_adjustment_reason = "circuit_opened";
                st.last_adjusted = now;
                return;
            }
        }
        if st.circuit == CircuitState::Closed
            && now.saturating_duration_since(st.last_adjusted) >= lane.policy.adjust_interval
            && st.ring.len() >= lane.policy.min_samples_for_adjust
        {
            let pct = st.ring.percentiles();
            if pct.p95 >= lane.policy.hard_p95_us || !succeeded {
                let shrunk = ((st.effective_limit as f64 * lane.policy.multiplicative_beta).floor() as usize).max(lane.policy.min_limit);
                if shrunk < st.effective_limit {
                    st.effective_limit = shrunk;
                    st.last_adjustment_reason = "aimd_decrease";
                }
            } else if pct.p95 <= lane.policy.target_p95_us && st.effective_limit < lane.policy.max_limit {
                st.effective_limit = (st.effective_limit + lane.policy.additive_step).min(lane.policy.max_limit);
                st.last_adjustment_reason = "aimd_increase";
            }
            st.last_adjusted = now;
        }
    }

    pub fn snapshot(&self) -> PerformanceHealthSnapshot { self.snapshot_at(Instant::now()) }

    pub fn snapshot_at(&self, now: Instant) -> PerformanceHealthSnapshot {
        let interactive_pressure = self.interactive_pressure();
        let mut any_open = false;
        let mut groups = Vec::with_capacity(LaneGroup::ALL.len());
        for group in LaneGroup::ALL {
            let lane = &self.lanes[&group];
            let in_flight = lane.in_flight.load(Ordering::Acquire);
            let mut st = lane.inner.lock().unwrap_or_else(|e| e.into_inner());
            lane.maybe_transition_half_open(&mut st, now);
            if st.circuit != CircuitState::Closed { any_open = true; }
            let pct = st.ring.percentiles();
            groups.push(LaneSnapshot {
                group: group.name(), capacity: lane.policy.max_limit, effective_limit: st.effective_limit,
                min_limit: lane.policy.min_limit, in_flight, peak_in_flight: st.peak_in_flight,
                rejected: st.rejected, shed_pressure: st.shed_pressure, circuit_open_rejected: st.circuit_open_rejected,
                circuit_state: st.circuit, retry_after_secs: if st.circuit == CircuitState::Open { lane.retry_after_secs(&st, now) } else { 0 },
                consecutive_failures: st.consecutive_failures, total_errors: st.total_errors,
                half_open_probes_in_flight: st.half_open_in_flight, latency_us: pct,
                latency_ms: LatencyMsSummary { p50: pct.p50 as f64 / 1000.0, p95: pct.p95 as f64 / 1000.0, p99: pct.p99 as f64 / 1000.0 },
                last_adjustment_reason: st.last_adjustment_reason,
            });
        }
        let suggested_frontend_tier_hint = if any_open { "critical" } else if interactive_pressure { "degraded" } else { "normal" };
        PerformanceHealthSnapshot { interactive_pressure, suggested_frontend_tier_hint, groups }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latency_ring_computes_exact_percentiles_and_bounds_capacity() {
        let mut ring = LatencyRing::new(100);
        for v in 1..=200 { ring.push(v * 100); }
        let p = ring.percentiles();
        assert_eq!((p.samples, p.p50, p.p95, p.p99, p.max), (100, 15_000, 19_500, 19_900, 20_000));
    }

    #[test]
    fn aimd_shrinks_on_high_p95_and_recovers_additively() {
        let mut p = LanePolicy::for_group(LaneGroup::Index);
        p.initial_limit = 8; p.max_limit = 12; p.min_limit = 2;
        p.target_p95_us = 100_000; p.hard_p95_us = 300_000;
        p.adjust_interval = Duration::from_secs(1); p.min_samples_for_adjust = 4;
        let ctrl = HealthController::new(BTreeMap::from([(LaneGroup::Index, p)]));
        let t0 = Instant::now();
        for _ in 0..4 { ctrl.record_outcome_at(LaneGroup::Index, true, Duration::from_millis(500), t0); }
        let t1 = t0 + Duration::from_secs(2);
        ctrl.record_outcome_at(LaneGroup::Index, true, Duration::from_millis(500), t1);
        let idx = ctrl.snapshot_at(t1).groups.into_iter().find(|g| g.group == "index").unwrap();
        assert_eq!((idx.effective_limit, idx.last_adjustment_reason), (6, "aimd_decrease"));
        for _ in 0..200 { ctrl.record_outcome_at(LaneGroup::Index, true, Duration::from_millis(10), t1); }
        let t2 = t1 + Duration::from_secs(2);
        ctrl.record_outcome_at(LaneGroup::Index, true, Duration::from_millis(10), t2);
        let idx2 = ctrl.snapshot_at(t2).groups.into_iter().find(|g| g.group == "index").unwrap();
        assert_eq!((idx2.effective_limit, idx2.last_adjustment_reason), (7, "aimd_increase"));
    }

    #[test]
    fn circuit_breaker_recovers_via_half_open_while_control_stays_protected() {
        let mut p = LanePolicy::for_group(LaneGroup::Probe);
        p.failure_threshold = 3; p.open_duration = Duration::from_secs(5);
        p.half_open_max_probes = 1; p.half_open_success_threshold = 2;
        let ctrl = HealthController::new(BTreeMap::from([(LaneGroup::Probe, p)]));
        let t0 = Instant::now();
        for _ in 0..3 { ctrl.record_outcome_at(LaneGroup::Probe, false, Duration::from_millis(50), t0); }
        for _ in 0..10 { ctrl.record_outcome_at(LaneGroup::Control, false, Duration::from_millis(50), t0); }
        assert!(ctrl.try_acquire_at(LaneGroup::Control, t0).is_ok());
        assert!(matches!(ctrl.try_acquire_at(LaneGroup::Probe, t0 + Duration::from_secs(1)), Err(GateRejection { status: 503, reason: RejectionReason::CircuitOpen, retry_after_secs: 4, .. })));
        let t_half = t0 + Duration::from_secs(5);
        let p1 = ctrl.try_acquire_at(LaneGroup::Probe, t_half).unwrap();
        assert!(matches!(ctrl.try_acquire_at(LaneGroup::Probe, t_half), Err(GateRejection { reason: RejectionReason::HalfOpenProbeBusy, .. })));
        p1.finish(true, Duration::from_millis(20));
        ctrl.try_acquire_at(LaneGroup::Probe, t_half).unwrap().finish(true, Duration::from_millis(20));
        let snap = ctrl.snapshot_at(t_half);
        let probe = snap.groups.iter().find(|g| g.group == "probe").unwrap();
        assert_eq!((probe.circuit_state, probe.retry_after_secs, snap.suggested_frontend_tier_hint), (CircuitState::Closed, 0, "normal"));
    }

    #[test]
    fn analytics_yields_under_interactive_pressure_but_control_never_sheds() {
        let mut p = LanePolicy::for_group(LaneGroup::Interactive);
        p.initial_limit = 5; p.max_limit = 5; p.min_limit = 2;
        let ctrl = HealthController::new(BTreeMap::from([(LaneGroup::Interactive, p)]));
        let now = Instant::now();
        let _held: Vec<_> = (0..4).map(|_| ctrl.try_acquire_at(LaneGroup::Interactive, now).unwrap()).collect();
        assert!(ctrl.interactive_pressure());
        let _a1 = ctrl.try_acquire_at(LaneGroup::Analytics, now).unwrap();
        assert!(matches!(ctrl.try_acquire_at(LaneGroup::Analytics, now), Err(GateRejection { reason: RejectionReason::InteractivePressureShed, .. })));
        let _ctrl_permits: Vec<_> = (0..LaneGroup::Control.default_capacity()).map(|_| ctrl.try_acquire_at(LaneGroup::Control, now).unwrap()).collect();
        let snap = ctrl.snapshot_at(now);
        assert_eq!((snap.interactive_pressure, snap.suggested_frontend_tier_hint, snap.to_diagnostics_value()["groups"].as_array().unwrap().len()), (true, "degraded", 7));
    }
}
