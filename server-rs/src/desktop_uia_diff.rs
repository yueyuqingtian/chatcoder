//! plan-core4-1228：同一窗口连续观察时展示结构变化。eN 只代表当帧索引，不参与元素身份比较。
use super::{observe::format_element_line, state::*};

fn same_target(a: &CachedElement, b: &CachedElement) -> bool {
    a.ctrl_type == b.ctrl_type
        && if !a.automation_id.is_empty() || !b.automation_id.is_empty() {
            a.automation_id == b.automation_id
        } else {
            a.name == b.name && a.near == b.near
        }
}

fn mappings(ids: &[(u64, u64)]) -> String {
    let mut result = Vec::new();
    let mut start = 0;
    while start < ids.len() {
        let mut end = start;
        while end + 1 < ids.len() && ids[end + 1] == (ids[end].0 + 1, ids[end].1 + 1) {
            end += 1;
        }
        let (old, new) = ids[start];
        result.push(if start == end {
            format!("e{old}→e{new}")
        } else {
            format!("e{old}–e{}→e{new}–e{}", ids[end].0, ids[end].1)
        });
        start = end + 1;
    }
    result.join("、")
}

pub(super) fn describe(previous: &[CachedElement], current: &[CachedElement]) -> Vec<String> {
    let full = || {
        let mut out = vec!["可交互元素（直接用 element=\"eN\" 点击，无需手填坐标）：".to_owned()];
        out.extend(current.iter().map(format_element_line));
        out
    };
    if current.is_empty() {
        return if previous.is_empty() {
            vec![]
        } else {
            vec!["本帧未取得可交互元素，旧编号已失效。".to_string()]
        };
    }
    if previous.is_empty() {
        return full();
    }
    let mut used = vec![false; previous.len()];
    let mut added = Vec::new();
    let mut changed = Vec::new();
    let mut stable = Vec::new();
    for e in current {
        let mut candidates = previous
            .iter()
            .enumerate()
            .filter(|(i, p)| !used[*i] && same_target(p, e));
        let Some((mut idx, mut old)) = candidates.next() else {
            added.push(format!(
                "+ {}",
                format_element_line(e).trim_start_matches("- ")
            ));
            continue;
        };
        // 同名多控件没有唯一对应关系时回退全量，绝不把旧编号指向猜测的目标。
        if candidates.next().is_some() {
            let mut exact = previous.iter().enumerate().filter(|(i, p)| {
                !used[*i]
                    && same_target(p, e)
                    && p.x == e.x
                    && p.y == e.y
                    && p.name == e.name
                    && p.near == e.near
            });
            let Some(pair) = exact.next() else {
                return full();
            };
            if exact.next().is_some() {
                return full();
            }
            (idx, old) = pair;
        }
        used[idx] = true;
        if e.name != old.name
            || e.near != old.near
            || e.val != old.val
            || e.is_pwd != old.is_pwd
            || e.enabled != old.enabled
            || (e.x, e.y, e.w, e.h) != (old.x, old.y, old.w, old.h)
        {
            changed.push(format!(
                "~ {}（原 {}）",
                format_element_line(e).trim_start_matches("- "),
                old.id
            ));
        } else if let (Some(a), Some(b)) = (parse_en_id(&old.id), parse_en_id(&e.id)) {
            stable.push((a, b));
        } else {
            return full();
        }
    }
    let removed: Vec<_> = previous
        .iter()
        .zip(used)
        .filter(|(_, seen)| !seen)
        .map(|(e, _)| format!("- {} [{}] {}", e.id, e.ctrl_type, e.name))
        .collect();
    if (added.len() + changed.len() + removed.len()) * 100 > 45 * previous.len().max(current.len())
    {
        return full();
    }
    let mut out = vec![format!(
        "同窗元素变化（+{} 新增、~{} 变更、-{} 消失）：",
        added.len(),
        changed.len(),
        removed.len()
    )];
    out.extend(added);
    out.extend(changed);
    out.extend(removed);
    if !stable.is_empty() {
        out.push(format!(
            "未变控件旧→新编号：{}。仅新编号可用。",
            mappings(&stable)
        ));
    }
    out
}

use crate::store::V;
pub(super) fn parse_elements_clamped(
    handle: u64,
    snap: &V,
    bounds: Option<(i64, i64, i64, i64)>,
) -> Vec<CachedElement> {
    let mut out = Vec::new();
    let Some(items) = snap["items"].as_array() else {
        return out;
    };
    for item in items.iter().take(120) {
        let rect = item["r"].as_array().or_else(|| item["rect"].as_array());
        let (x, y, w, h) = match rect {
            Some(r) if r.len() >= 4 => (
                r[0].as_i64().unwrap_or(0),
                r[1].as_i64().unwrap_or(0),
                r[2].as_i64().unwrap_or(0),
                r[3].as_i64().unwrap_or(0),
            ),
            _ => continue,
        };
        if w <= 1 || h <= 1 {
            continue;
        }
        let (mut cx, mut cy) = (x + w / 2, y + h / 2);
        if let Some((vx, vy, vw, vh)) = bounds
            && vw > 4
            && vh > 4
        {
            if x + w <= vx || y + h <= vy || x >= vx + vw || y >= vy + vh {
                continue;
            }
            cx = cx.clamp(vx + 1, vx + vw - 2);
            cy = cy.clamp(vy + 1, vy + vh - 2);
        }
        let idx = item["i"]
            .as_u64()
            .filter(|&n| n > 0)
            .map(|n| n as usize)
            .unwrap_or_else(|| out.len() + 1);
        let ctrl_type = item["ct"]
            .as_str()
            .or_else(|| item["t"].as_str())
            .or_else(|| item["type"].as_str())
            .unwrap_or("")
            .to_owned();
        let is_pwd = item["pwd"].as_bool().unwrap_or(false);
        let near: String = item["near"]
            .as_str()
            .unwrap_or("")
            .trim()
            .chars()
            .take(32)
            .collect();
        let val: String = if is_pwd {
            String::new()
        } else {
            item["val"]
                .as_str()
                .unwrap_or("")
                .trim()
                .chars()
                .take(60)
                .collect()
        };
        out.push(CachedElement {
            id: format!("e{idx}"),
            name: item["n"]
                .as_str()
                .or_else(|| item["name"].as_str())
                .unwrap_or("")
                .trim()
                .chars()
                .take(60)
                .collect(),
            ctrl_type,
            automation_id: item["id"].as_str().unwrap_or("").to_owned(),
            near,
            val,
            is_pwd,
            enabled: item["en"] != false,
            handle,
            x,
            y,
            w,
            h,
            cx,
            cy,
        });
    }
    out
}
