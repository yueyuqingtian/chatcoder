//! 工作流历史只读投影：列表一次聚合；事件、尝试仅验证父程序，无须搬运整张节点图。
use crate::{input::Input, store::*};
use std::collections::{BTreeMap, HashMap};
#[path = "workflow_review_observation.rs"]
pub(crate) mod review;
const RUN: &str = r#"r.id,r.session_id,r.parent_run_id,r.kind,r.package_key,r.title,r.goal,r.rationale,r.based_on,r.status,r.pause_kind,
    r.pause_reason,r.closed_reason,r.paused_at,r.resume_count,r.rework_total,r.token_used,
    CASE WHEN r.parent_run_id IS NULL THEN ?2 ELSE 0 END AS token_budget,
    r.workspace,coalesce(nullif(r.isolation,''),'shared') AS isolation,
    coalesce(nullif(r.depends_on_json,'null'),'[]') AS "depends_on#json",r.graph_json AS "graph#json",
    coalesce(nullif(r.plan_rev,0),1) AS plan_rev,r.origin_turn_id,r.last_turn_id,r.last_seq,r.started_at,r.updated_at,
    r.finished_at,r.error_json AS "error#json""#;
const NODES: &str = r#"SELECT id,run_id,node_key AS key,coalesce(nullif(title,''),node_key) AS title,kind,role,task,
   coalesce(nullif(inputs_json,'null'),'[]') AS "inputs#json",coalesce(nullif(acceptance_json,'null'),'[]') AS "acceptance#json",
   coalesce(nullif(write_scope_json,'null'),'[]') AS "write_scope#json",coalesce(nullif(commands_json,'null'),'[]') AS "commands#json",
   rework_to,max_rework,question,status,reason,attempt_no,rework_round,output_json AS "output#json",verdict_json AS "verdict#json",
   checks_json AS "checks#json",agent_id,next_retry_at,started_at,finished_at,error_json AS "error#json",pending_json AS "pending#json",
   conflict_json AS "conflict#json",last_heartbeat_at,token_used FROM workflow_nodes
   WHERE run_id IN (SELECT id FROM workflow_runs WHERE parent_run_id=?) ORDER BY run_id,id"#;
// JOIN 中放游标，合法空页仍有根行。节点尝试同理，不把缺程序和缺节点混作一种 404。
const EVENTS: &str = r#"SELECT e.seq,e.type,e.node_key,
    coalesce(nullif(e.payload_json,'null'),'{}') AS "payload#json",e.created_at
    FROM workflow_runs p LEFT JOIN workflow_events e ON e.run_id=p.id AND e.seq>?2
    WHERE p.id=?1 AND p.kind='program' ORDER BY e.seq LIMIT 200"#;
const NODE_LOOKUP: &str = "SELECT n.id FROM workflow_runs p
    LEFT JOIN workflow_runs f ON f.parent_run_id=p.id AND f.session_id=p.session_id
       AND f.kind='flow' AND f.package_key=?2
    LEFT JOIN workflow_nodes n ON n.run_id=f.id AND n.node_key=?3
    WHERE p.id=?1 AND p.kind='program' AND p.parent_run_id IS NULL LIMIT 2";
fn budget() -> i64 {
    crate::global::limits().budget
}
fn list(c: &Connection, sid: i64) -> Result {
    let sql = format!(
        r#"SELECT {RUN},
       json_object('done',count(CASE WHEN n.status IN ('done','skipped') THEN 1 END),'total',count(n.id)) AS "progress#json"
       FROM workflow_runs r LEFT JOIN workflow_runs f ON f.parent_run_id=r.id
       AND f.session_id=r.session_id AND f.kind='flow'
       LEFT JOIN workflow_nodes n ON n.run_id=f.id
       WHERE r.session_id=?1 AND r.kind='program' AND r.parent_run_id IS NULL GROUP BY r.id ORDER BY r.id DESC"#
    );
    Ok(V::Array(rows(c, &sql, params![sid, budget()])?))
}
fn scoped_program(c: &Connection, id: i64) -> Result<i64> {
    let (session, parent): (i64, Option<i64>) = c.query_row(
        "SELECT session_id,parent_run_id FROM workflow_runs WHERE id=? AND kind='program'",
        [id], |r| Ok((r.get(0)?,r.get(1)?)),
    ).optional()?.ok_or_else(|| fail(404, "工作流不存在"))?;
    if parent.is_some() || !crate::workflow_dag::same_program_children(c, id, session)? {
        return Err(crate::workflow_dag::stale());
    }
    Ok(session)
}

pub(crate) fn snapshot(c: &Connection, id: i64) -> Result {
    let session = scoped_program(c, id)?;
    let sql = format!(
        "SELECT {RUN} FROM workflow_runs r
         WHERE r.session_id=?3 AND ((r.id=?1 AND r.kind='program' AND r.parent_run_id IS NULL)
             OR (r.parent_run_id=?1 AND r.kind='flow')) ORDER BY r.id"
    );
    let mut all = rows(c, &sql, params![id, budget(),session])?;
    let pos = all
        .iter()
        .position(|r| r["id"] == id && r["kind"] == "program")
        .ok_or_else(|| fail(404, "工作流不存在"))?;
    let root = all.remove(pos);
    let mut by_run = BTreeMap::<i64, Vec<V>>::new();
    if !all.is_empty() {
        // 先按 run_id, id 经原索引读取，再按计划稳定排序；无计划节点保留各流程内的主键顺序。
        for node in rows(c, NODES, [id])? {
            let rid = node["run_id"]
                .as_i64()
                .ok_or_else(|| fail(500, "工作流节点归属异常"))?;
            by_run.entry(rid).or_default().push(node)
        }
    }
    let mut flows = Vec::with_capacity(all.len());
    for item in all {
        let rid = item["id"]
            .as_i64()
            .ok_or_else(|| fail(500, "工作流标识异常"))?;
        let mut nodes = by_run.remove(&rid).unwrap_or_default();
        let plan = root["graph"]["flows"]
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .find(|f| f["key"] == item["package_key"]);
        if let Some(flow) = plan {
            let order = flow["nodes"]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
                .filter_map(|(j, n)| n["key"].as_str().map(|k| (k, j)))
                .collect::<HashMap<_, _>>();
            nodes.sort_by_key(|n| {
                order
                    .get(n["key"].as_str().unwrap_or(""))
                    .copied()
                    .unwrap_or(usize::MAX)
            });
        }
        flows.push(with_run(item, "nodes", nodes))
    }
    Ok(with_run(root, "flows", flows))
}

// 不用 json! 再序列化整个已解析节点树；直接移动现有值，保留响应键顺序。
fn with_run(run: V, name: &str, items: Vec<V>) -> V {
    let mut object = serde_json::Map::with_capacity(2);
    object.insert("run".into(), run);
    object.insert(name.into(), V::Array(items));
    V::Object(object)
}

fn page(c: &Connection, id: i64, after: i64) -> Result {
    let mut result = rows(c, EVENTS, [id, after])?;
    if result.is_empty() {
        return Err(fail(404, "工作流不存在"));
    }
    if result[0]["seq"].is_null() {
        result.clear();
    }
    Ok(V::Array(result))
}

fn node_id(c: &Connection, id: i64, flow: &str, node: &str) -> Result<i64> {
    scoped_program(c, id)?;
    let mut stmt = c.prepare_cached(NODE_LOOKUP)?;
    let mut result = stmt.query(params![id, flow, node])?;
    let first: Option<i64> = result
        .next()?
        .ok_or_else(|| fail(404, "工作流不存在"))?
        .get(0)?;
    // 与原 one_or_none 一样拒绝重复流程键，不能把任一其他同名流程的尝试误当成当前节点。
    if result.next()?.is_some() {
        return Err(fail(409, "流程标识重复，无法唯一定位节点"));
    }
    first.ok_or_else(|| fail(404, "节点不存在"))
}

pub(crate) const TERMINAL_GATE_ACTIONS_OPT_IN: &str = "include_terminal_gate_actions";
pub(crate) const PROGRAM_ROUTE: &str = "/api/workflows/{program_id}";

pub(crate) fn handle_with_actions(c: &Connection, i: &Input, book: &crate::session_life::SessionBook) -> Result {
    let mut snap = handle(c, i)?;
    if let Some(actions) = crate::workflow_entry::terminal_gate_actions(c, &snap, book) {
        snap["terminal_gate_actions"] = actions;
    }
    Ok(snap)
}

pub fn handle(c: &Connection, i: &Input) -> Result {
    if i.ids.contains_key("session_id") {
        return list(c, i.id("session_id")?);
    }
    if i.route.ends_with("/limits") {
        let v = crate::global::limits();
        return Ok(json!({
            "global":v.global,"per_session":v.per_session,"per_flow":v.per_flow,
            "enabled":v.workflows,"confirm_before_start":v.workflow_confirm_before_start,
            "require_checks":v.workflow_require_checks,"auto_merge":v.workflow_auto_merge,
            "rework_confirm":v.workflow_rework_confirm
        }));
    }
    let id = i.id("program_id")?;
    if i.route.ends_with("/{program_id}") {
        let mut snap=snapshot(c,id)?;
        let sid=snap["run"]["session_id"].as_i64().ok_or_else(crate::workflow_dag::stale)?;
        let mut targets=Vec::new();
        for flow in snap["flows"].as_array_mut().into_iter().flatten() {
            for n in flow["nodes"].as_array_mut().into_iter().flatten() {
                if n["kind"]=="review" && n["status"]=="done"
                    && let (Some(nid),Some(aid),Some(num))=(n["id"].as_i64(),n["agent_id"].as_i64(),n["attempt_no"].as_i64()) {
                    targets.push(([id,nid,aid,num],n));
                }
            }
        }
        let found=review::load(c,sid,&targets.iter().map(|(k,_)|*k).collect::<Vec<_>>())?;
        for (key,node) in targets {
            if let Some(mark)=found.get(&key) {node["review_observation"]=mark.clone();}
        }
        return Ok(snap);
    }
    if i.route.ends_with("/events") {
        return page(c, id, i.int("after_seq")?.unwrap_or_default());
    }
    let flow = i
        .ids
        .get("flow_key")
        .ok_or_else(|| fail(400, "缺少流程标识"))?;
    let key = i
        .ids
        .get("node_key")
        .ok_or_else(|| fail(400, "缺少节点标识"))?;
    let node = node_id(c, id, flow, key)?;
    Ok(V::Array(rows(
        c,
        "SELECT attempt_no,mode,status,reason,started_at,ended_at FROM workflow_attempts
        WHERE node_id=? ORDER BY id",
        [node],
    )?))
}

#[cfg(test)]
#[path = "workflow_card_tests.rs"]
mod card_tests;
