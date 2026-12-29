//! plan-ui08-1 工作流执行/写入/评审/隔离辅助逻辑，保持 workflow_model.rs 专注调度与状态机。
use crate::{
    store::*,
    workflow_dag::*,
    workflow_isolation::Worktree,
    workflow_pool::Key,
};
use std::path::{Path, PathBuf};

pub(super) fn string_vec(v: &V) -> Vec<String> {
    list(v)
        .iter()
        .filter_map(V::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

pub(super) fn project_root_of(c: &Connection, sid: i64) -> Option<PathBuf> {
    c.query_row(
        "SELECT p.path FROM sessions s JOIN projects p ON p.id=s.project_id WHERE s.id=?1 AND p.archived=0",
        [sid],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .map(PathBuf::from)
    .filter(|p| p.is_dir())
}

pub(super) fn parse_write_changes(text: &str) -> (String, Vec<(String, String)>) {
    for (idx, _) in text.match_indices('{') {
        if let Some(Ok(val)) = serde_json::Deserializer::from_str(&text[idx..]).into_iter::<V>().next()
            && val["files"].is_array()
        {
            let summary = val["summary"].as_str().unwrap_or("").to_owned();
            let changes = list(&val["files"])
                .iter()
                .filter_map(|item| {
                    let path = item["path"].as_str()?.to_owned();
                    let content = item["content"].as_str()?.to_owned();
                    Some((path, content))
                })
                .collect();
            return (
                if summary.is_empty() {
                    text.to_owned()
                } else {
                    summary
                },
                changes,
            );
        }
    }
    (text.to_owned(), vec![])
}

pub(super) async fn integrate_reviewed_worktree(
    root: &Path,
    wt: &Worktree,
    review_text: &str,
    checks_ok: bool,
    rework_round: i64,
    max_rework: i64,
) -> Option<String> {
    let verdict = crate::workflow_verdict::parse_verdict(review_text);
    let dec = crate::workflow_verdict::decide_review(verdict.as_ref(), checks_ok, rework_round, max_rework);
    if dec.action != "pass" {
        return None;
    }
    let integ = crate::workflow_isolation::integrate(root, wt).await;
    if integ.status == "merged" {
        crate::workflow_isolation::remove(root, wt, integ.committed).await;
        None
    } else {
        Some(format!("{}（涉及文件：{}）", integ.message, integ.files.join(", ")))
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn finish_review_transition(
    c: &Connection,
    events: &mut Events,
    f: &V,
    n: &V,
    key: Key,
    aid: i64,
    attempt: i64,
    now: &str,
    flow_key: &str,
    answer_text: &str,
    checks_ok: bool,
    rework_to: Option<&str>,
    rework_round: i64,
    max_rework: i64,
    output: &mut V,
) -> Result<bool> {
    let verdict = crate::workflow_verdict::parse_verdict(answer_text);
    if let Some(ref v) = verdict {
        output["verdict"] = v.clone();
    }
    let decision = crate::workflow_verdict::decide_review(verdict.as_ref(), checks_ok, rework_round, max_rework);
    if decision.action == "rework"
        && let Some(target_key) = rework_to
        && let Some(target_node) = list(&f["nodes"]).iter().find(|x| x["key"] == target_key)
    {
        let feedback = crate::workflow_verdict::issues_as_feedback(verdict.as_ref());
        let ch1 = c.execute(
            "UPDATE workflow_attempts SET status='done',ended_at=? WHERE id=? AND node_id=? AND status='running'",
            params![now, attempt, key.nid],
        )?;
        let ch2 = c.execute(
            "UPDATE agents SET status='done' WHERE id=? AND session_id=? AND status='running'",
            params![aid, key.sid],
        )?;
        let ch3 = c.execute(
            "UPDATE workflow_nodes SET status='pending',output_json=?,pending_json=?,reason=?,finished_at=NULL WHERE id=?",
            params![&*output, json!({"mode":"rework","feedback":feedback}), decision.reason, id(target_node)],
        )?;
        let ch4 = c.execute(
            "UPDATE workflow_nodes SET status='pending',pending_json=NULL,reason=?,finished_at=NULL WHERE id=?",
            params![format!("已触发自动返工：{}", decision.reason), key.nid],
        )?;
        if ch1 != 1 || ch2 != 1 || ch3 != 1 || ch4 != 1 {
            return Err(stale());
        }
        events.log(
            c,
            format!("自动返工：{flow_key}/{} → {target_key}（{}）", text(&n["key"]), decision.reason),
            true,
        )?;
        events.advance(c)?;
        return Ok(true);
    }
    if decision.action == "gate" {
        let ch1 = c.execute(
            "UPDATE workflow_attempts SET status='done',ended_at=? WHERE id=? AND node_id=? AND status='running'",
            params![now, attempt, key.nid],
        )?;
        let ch2 = c.execute(
            "UPDATE agents SET status='done' WHERE id=? AND session_id=? AND status='running'",
            params![aid, key.sid],
        )?;
        let ch3 = c.execute("UPDATE workflow_nodes SET output_json=? WHERE id=?", params![&*output, key.nid])?;
        if ch1 != 1 || ch2 != 1 || ch3 != 1 {
            return Err(stale());
        }
        events.open_gate(c, f, n, &decision.reason)?;
        events.flush(c)?;
        return Ok(true);
    }
    Ok(false)
}
