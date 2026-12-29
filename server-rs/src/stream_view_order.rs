//! Newly observed normalized stream order for display only. Canonical reply buffers are unchanged.
use crate::store::*;

const MAX_RUNS: usize = 256;

#[derive(Default)]
struct Step {
    ends: [usize; 2],
    runs: Vec<(bool, usize)>,
    unproven: bool,
}
impl Step {
    fn push(&mut self, thinking: bool, text: &str, simultaneous: bool) {
        if self.unproven || text.is_empty() {
            return;
        }
        let same = self.runs.last().is_some_and(|(channel, _)| *channel == thinking);
        if simultaneous || !same && self.runs.len() >= MAX_RUNS {
            self.unproven = true;
            self.runs.clear();
            return;
        }
        let i = thinking as usize;
        self.ends[i] += text.encode_utf16().count();
        if same {
            if let Some((_, end)) = self.runs.last_mut() {
                *end = self.ends[i];
            }
        } else {
            self.runs.push((thinking, self.ends[i]));
        }
    }
    fn complete(&self, text: &str, thinking: &str) -> bool {
        !self.unproven
            && self.ends.iter().all(|n| *n > 0)
            // Plain thinking followed by text already has its original archive order.
            && (self.runs.len() > 2 || self.runs.first().is_some_and(|(thinking, _)| !*thinking))
            && self.ends == [text.encode_utf16().count(), thinking.encode_utf16().count()]
    }
    fn value(&self, thinking_id: i64, text: &str, thinking: &str) -> Option<V> {
        if thinking_id <= 0 || !self.complete(text, thinking) {
            return None;
        }
        let runs: Vec<_> = self.runs.iter().map(|(thought, end)| {
            (if *thought { "thinking" } else { "text" }, *end)
        }).collect();
        Some(json!({"v":1,"thinking_message_id":thinking_id,"runs":runs}))
    }
}

#[derive(Default)]
pub(super) struct Order {
    enabled: bool,
    current: Step,
    // plan-flow22-1 长轮次也要保留交错顺序，按对话位置查询避免逐条扫描。
    completed: std::collections::HashMap<usize, Step>,
}
impl Order {
    pub(super) fn enable(&mut self) {
        self.enabled = true;
    }
    pub(super) fn push(&mut self, thinking: bool, delta: &str, simultaneous: bool) {
        if self.enabled {
            self.current.push(thinking, delta, simultaneous);
        }
    }
    pub(super) fn seal(&mut self, index: usize, text: Option<&str>, thinking: Option<&str>) {
        let step = std::mem::take(&mut self.current);
        if self.enabled
            && let (Some(text), Some(thinking)) = (text, thinking)
            && step.complete(text, thinking)
        {
            self.completed.insert(index, step);
        }
    }
    pub(super) fn note(&self, index: usize, id: i64, text: &str, thinking: &str) -> Option<V> {
        self.completed.get(&index)?.value(id, text, thinking)
    }
    pub(super) fn tail(&self, id: i64, text: &str, thinking: &str) -> Option<V> {
        self.current.value(id, text, thinking)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn separate_unicode_chunks_certify_utf16_without_replacing_text() {
        let mut order = Order::default();
        order.enable();
        order.push(false, "甲🧪", false);
        order.push(false, "!", false);
        order.push(true, "思🦉", false);
        order.push(false, "乙", false);
        let got = order.tail(13, "甲🧪!乙", "思🦉").unwrap();
        assert_eq!(got, json!({"v":1,"thinking_message_id":13,"runs":[["text",4],["thinking",3],["text",5]]}));
        order.seal(3, Some("甲🧪!乙"), Some("思🦉"));
        assert_eq!(order.note(3, 13, "甲🧪!乙", "思🦉"), Some(got));
        assert_eq!(order.note(4, 13, "甲🧪!乙", "思🦉"), None);
        assert_eq!(order.note(3, 13, "甲🧪!", "思🦉"), None);
        assert_eq!(order.tail(14, "甲🧪!乙", "思🦉"), None);
    }

    #[test]
    fn long_turn_keeps_order_after_twenty_four_steps() {
        let mut order = Order::default();
        order.enable();
        for index in 0..40 {
            order.push(false, "正文", false);
            order.push(true, "思考", false);
            order.seal(index, Some("正文"), Some("思考"));
        }
        for index in 0..40 {
            assert!(order.note(index, 3, "正文", "思考").is_some());
        }
    }

    #[test]
    fn ambiguity_cap_and_disabled_order_omit_the_whole_proof() {
        let mut order = Order::default();
        order.push(false, "甲", false);
        order.push(true, "乙", false);
        assert!(order.tail(9, "甲", "乙").is_none());
        order.enable();
        order.push(false, "甲", true);
        order.push(true, "乙", true);
        assert!(order.tail(9, "甲", "乙").is_none());
        order.seal(1, Some("甲"), Some("乙"));
        assert!(order.note(1, 9, "甲", "乙").is_none());

        for i in 0..MAX_RUNS {
            order.push(i % 2 == 1, "🧪", false);
        }
        let full = "🧪".repeat(MAX_RUNS / 2);
        assert_eq!(order.tail(10, &full, &full).unwrap()["runs"].as_array().unwrap().len(), MAX_RUNS);
        order.push(false, "多", false);
        assert!(order.tail(10, &(full.clone() + "多"), &full).is_none());
        order.seal(2, None, None);
        order.push(true, "先", false);
        order.push(false, "后", false);
        assert!(order.tail(11, "后", "先").is_none());
        order.push(true, "思", false);
        assert!(order.tail(0, "后", "先思").is_none());
        assert!(order.tail(11, "后", "先思").is_some());
    }
}
