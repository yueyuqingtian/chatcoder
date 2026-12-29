//! 分支只复制连续完成前缀。工具配对按线程隔离；被截断或已回滚轮次不进入快照。
use crate::store::*;
use std::collections::{HashMap, HashSet};
pub type Id = i64;
pub type IdMap = HashMap<Id, Id>;
pub fn id(v: &V) -> Id {
    v.as_i64().unwrap_or(0)
}
pub fn list(v: &V) -> &[V] {
    v.as_array().map_or(&[], Vec::as_slice)
}
const BLOCKED: &str = "当前未完成轮次未包含在分支中";
const TOOLS: &str = "部分历史工具记录不完整，已截取此前完整轮次";
#[derive(Default)]
pub struct Group {
    pub turn: Option<V>,
    pub members: Vec<usize>,
    legacy: bool,
}
fn pair(group: &Group, items: &[V], pairs: &mut IdMap) -> bool {
    let mut pending = HashMap::<(Option<Id>, &str, &str), Vec<&V>>::new();
    for &pos in &group.members {
        let m = &items[pos];
        let content = &m["content"];
        let key = content["call_key"].as_str().unwrap_or("");
        let tool = content["tool"].as_str().unwrap_or("");
        let k = (
            m["thread_id"].as_i64(),
            key,
            if key.is_empty() { tool } else { "" },
        );
        if m["msg_type"] == "tool_call" {
            pending.entry(k).or_default().push(m)
        }
        if m["msg_type"] == "tool_result" {
            let Some(values) = pending.remove(&k) else {
                return false;
            };
            if values.len() != 1 || !tool.is_empty() && values[0]["content"]["tool"] != tool {
                return false;
            }
            pairs.insert(id(&m["id"]), id(&values[0]["id"]));
        }
    }
    pending.is_empty()
}
pub struct Prefix {
    pub groups: Vec<Group>,
    pub pairs: IdMap,
    pub selected: HashSet<usize>,
    pub reason: Option<&'static str>,
}
pub fn select(items: &[V], turns: Vec<V>) -> Prefix {
    let blocked = turns
        .iter()
        .filter(|v| v["status"] != "completed" && v["status"] != "rolled_back")
        .map(|v| id(&v["id"]))
        .min();
    let mut turns: HashMap<_, _> = turns.into_iter().map(|v| (id(&v["id"]), v)).collect();
    let mut groups = Vec::<Group>::new();
    let mut by_id = HashMap::<Id, usize>::new();
    for (pos, m) in items.iter().enumerate() {
        if let Some(tid) = m["turn_id"].as_i64() {
            if turns
                .get(&tid)
                .is_some_and(|v| v["status"] == "rolled_back")
            {
                continue;
            }
            let idx = *by_id.entry(tid).or_insert_with(|| {
                groups.push(Group {
                    turn: turns.remove(&tid),
                    ..Default::default()
                });
                groups.len() - 1
            });
            groups[idx].members.push(pos);
        } else {
            let legacy = m["sender_type"] == "user" && m["thread_id"].is_null();
            if legacy || groups.is_empty() {
                groups.push(Group {
                    legacy,
                    ..Default::default()
                })
            }
            groups.last_mut().unwrap().members.push(pos)
        }
    }
    let mut accepted = 0;
    let mut reason = None;
    let mut pairs = HashMap::new();
    for (i, g) in groups.iter().enumerate() {
        let batch = || g.members.iter().map(|&index| &items[index]);
        if let Some(t) = &g.turn {
            if blocked.is_some_and(|first| id(&t["id"]) >= first) || t["status"] != "completed" {
                reason = Some(BLOCKED);
                break;
            }
        } else if g.legacy {
            if i + 1 == groups.len()
                || !batch().any(|m| {
                    m["sender_type"] == "agent"
                        && (m["msg_type"] == "tool_result" || m["msg_type"] == "text")
                })
            {
                reason = Some("旧版历史末轮的结束边界无法确认，已排除该轮");
                break;
            }
        } else if batch().any(|m| m["sender_type"] != "system") {
            reason = Some("部分历史缺少轮次归属，已截取此前完整内容");
            break;
        }
        if !pair(g, items, &mut pairs) {
            reason = Some(TOOLS);
            break;
        }
        accepted += 1;
    }
    if reason.is_none() && blocked.is_some() {
        reason = Some(BLOCKED)
    }
    let floor = groups[accepted..]
        .iter()
        .flat_map(|g| g.members.iter().copied())
        .min()
        .unwrap_or(usize::MAX);
    groups.truncate(accepted);
    let mut selected = HashSet::new();
    groups.retain(|g| {
        let real = g.turn.is_some() || g.legacy;
        let keep = real && g.members.iter().all(|&j| j < floor);
        selected.extend(
            g.members
                .iter()
                .copied()
                .filter(|&j| j < floor && (keep || items[j]["turn_id"].is_null())),
        );
        keep
    });
    Prefix {
        groups,
        pairs,
        selected,
        reason,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn interleaved_cut() {
        let messages = vec![
            json!({"turn_id":1}),
            json!({"turn_id":2}),
            json!({"turn_id":1}),
        ];
        let p = select(
            &messages,
            vec![
                json!({"id":1,"status":"completed"}),
                json!({"id":2,"status":"running"}),
            ],
        );
        assert_eq!(p.reason, Some(BLOCKED));
        assert!(p.groups.is_empty());
        assert!(p.selected.is_empty());
    }
    #[test]
    fn unpaired_cut() {
        let messages = vec![json!({"turn_id":1,"msg_type":"tool_call"})];
        let p = select(&messages, vec![json!({"id":1,"status":"completed"})]);
        assert_eq!(p.reason, Some(TOOLS));
        assert!(p.selected.is_empty());
    }
}
