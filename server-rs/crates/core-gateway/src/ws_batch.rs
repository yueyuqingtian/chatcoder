//! plan-20261219-native-master：L1-BE-004 WS 高频 delta 帧微窗合批与控制帧零延迟直通。
//! 原则：控制帧（approval/turn.completed/turn.failed/turn.rolled_back/error/sync.response）零延迟直通；
//! 高频增量帧（token.delta / thinking.delta / tool.output）在 8–16ms 微窗内合并推送，
//! 慢订阅者队列严格有界（超限丢弃最旧增量并标记需要 resync，绝不互相拖垮）。
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

pub const DEFAULT_BATCH_WINDOW: Duration = Duration::from_millis(12);
pub const DEFAULT_MAX_DELTAS: usize = 64;
pub const DEFAULT_QUEUE_CAPACITY: usize = 256;

/// 判断事件名是否为必须零延迟直通的控制帧。
pub fn is_control_event(event: &str) -> bool {
    !matches!(event, "token.delta" | "thinking.delta" | "tool.output")
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingDelta {
    pub seq: u64,
    pub event: String,
    pub raw: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OutboundAction {
    /// 立即直通发送的控制帧（若前面有未 flush 增量，先冲刷以维持 seq 顺序）。
    FlushThenControl {
        deltas: Vec<PendingDelta>,
        control_seq: u64,
        control_raw: String,
    },
    /// 微窗到达或达条数上限时批量冲刷的高频增量帧。
    FlushDeltas(Vec<PendingDelta>),
    /// 暂存入微窗等待后续合并。
    Buffered,
}

/// 单订阅者微窗合批器（无锁纯状态机，可在 WS 发送任务内零开销运行）。
pub struct WsMicroBatcher {
    window: Duration,
    max_deltas: usize,
    queue_cap: usize,
    deltas: VecDeque<PendingDelta>,
    window_started: Option<Instant>,
    dropped_deltas: u64,
    needs_resync: bool,
}

impl Default for WsMicroBatcher {
    fn default() -> Self {
        Self::new(DEFAULT_BATCH_WINDOW, DEFAULT_MAX_DELTAS, DEFAULT_QUEUE_CAPACITY)
    }
}

impl WsMicroBatcher {
    pub fn new(window: Duration, max_deltas: usize, queue_cap: usize) -> Self {
        Self {
            window: window.clamp(Duration::from_millis(8), Duration::from_millis(16)),
            max_deltas: max_deltas.max(1),
            queue_cap: queue_cap.max(1),
            deltas: VecDeque::new(),
            window_started: None,
            dropped_deltas: 0,
            needs_resync: false,
        }
    }

    pub fn push(&mut self, seq: u64, event: &str, raw: String, now: Instant) -> OutboundAction {
        if is_control_event(event) {
            let drained = self.drain_internal();
            return OutboundAction::FlushThenControl {
                deltas: drained,
                control_seq: seq,
                control_raw: raw,
            };
        }
        // 慢订阅者有界背压：只淘汰最旧高频增量，置位 needs_resync，不中断控制帧。
        if self.deltas.len() >= self.queue_cap {
            self.deltas.pop_front();
            self.dropped_deltas += 1;
            self.needs_resync = true;
        }
        if self.window_started.is_none() {
            self.window_started = Some(now);
        }
        self.deltas.push_back(PendingDelta {
            seq,
            event: event.to_owned(),
            raw,
        });
        if self.deltas.len() >= self.max_deltas {
            return OutboundAction::FlushDeltas(self.drain_internal());
        }
        OutboundAction::Buffered
    }

    pub fn poll_flush(&mut self, now: Instant) -> Option<Vec<PendingDelta>> {
        let started = self.window_started?;
        if now.saturating_duration_since(started) >= self.window {
            Some(self.drain_internal())
        } else {
            None
        }
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        self.window_started.map(|s| s + self.window)
    }

    pub fn dropped_deltas(&self) -> u64 {
        self.dropped_deltas
    }

    pub fn take_needs_resync(&mut self) -> bool {
        let flag = self.needs_resync;
        self.needs_resync = false;
        flag
    }

    fn drain_internal(&mut self) -> Vec<PendingDelta> {
        self.window_started = None;
        self.deltas.drain(..).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batches_high_frequency_deltas_within_window_and_flushes_at_deadline() {
        let t0 = Instant::now();
        let mut b = WsMicroBatcher::new(Duration::from_millis(12), 4, 16);
        assert_eq!(b.push(1, "token.delta", "a".into(), t0), OutboundAction::Buffered);
        assert_eq!(
            b.push(2, "thinking.delta", "b".into(), t0 + Duration::from_millis(4)),
            OutboundAction::Buffered
        );
        assert!(b.poll_flush(t0 + Duration::from_millis(10)).is_none());
        let flushed = b.poll_flush(t0 + Duration::from_millis(12)).unwrap();
        assert_eq!(flushed.len(), 2);
        assert_eq!((flushed[0].seq, flushed[1].seq), (1, 2));
        assert!(b.next_deadline().is_none());
    }

    #[test]
    fn control_frames_bypass_window_preserving_order() {
        let t0 = Instant::now();
        let mut b = WsMicroBatcher::default();
        assert_eq!(b.push(10, "token.delta", "x".into(), t0), OutboundAction::Buffered);
        match b.push(11, "approval.request", "ctrl".into(), t0 + Duration::from_millis(1)) {
            OutboundAction::FlushThenControl { deltas, control_seq, control_raw } => {
                assert_eq!(deltas.len(), 1);
                assert_eq!(deltas[0].seq, 10);
                assert_eq!((control_seq, control_raw.as_str()), (11, "ctrl"));
            }
            other => panic!("unexpected action: {other:?}"),
        }
        assert!(b.next_deadline().is_none());
    }

    #[test]
    fn slow_subscriber_caps_delta_queue_and_flags_resync() {
        let t0 = Instant::now();
        let mut b = WsMicroBatcher::new(Duration::from_millis(8), 10, 2);
        b.push(1, "tool.output", "o1".into(), t0);
        b.push(2, "tool.output", "o2".into(), t0);
        b.push(3, "tool.output", "o3".into(), t0);
        assert_eq!(b.dropped_deltas(), 1);
        assert!(b.take_needs_resync());
        assert!(!b.take_needs_resync());
        let flushed = b.poll_flush(t0 + Duration::from_millis(8)).unwrap();
        assert_eq!(flushed.iter().map(|d| d.seq).collect::<Vec<_>>(), vec![2, 3]);
    }
}
