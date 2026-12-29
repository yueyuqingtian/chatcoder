//! plan-align23-2 / plan-fix24-11：工作流模型管理工具（start_workflow / workflow_status /
//! resume_workflow / cancel_workflow / amend_workflow / decide_workflow / request_write_scope）。
//! 启动/续跑/取消/裁决均直接走真实工作流状态机（workflow_entry / workflow_ctrl），节点查询限定子流程表。
use crate::{App, agent_tools_fs::ToolOutcome, store::*, workflows};
use std::path::Path;

pub(crate) fn is_workflow_tool(name: &str) -> bool {
    matches!(
        name,
        "start_workflow"
            | "workflow_status"
            | "resume_workflow"
            | "cancel_workflow"
            | "amend_workflow"
            | "decide_workflow"
            | "request_write_scope"
    )
}

pub(crate) fn is_workflow_readonly(name: &str) -> bool {
    name == "workflow_status"
}

pub(crate) fn schemas() -> Vec<V> {
    vec![
        json!({"type":"function","function":{
            "name":"workflow_status","description":"查询当前会话的工作流及节点运行状态、失败原因与待人工决策项。",
            "parameters":{"type":"object","properties":{"run_id":{"type":"integer"},"program_id":{"type":"integer"}}}
        }}),
        json!({"type":"function","function":{
            "name":"start_workflow","description":"从草稿状态启动工作流并推进就绪步骤执行（是否需要弹窗审批由会话操作授权与设置决定）。",
            "parameters":{"type":"object","required":["run_id"],"properties":{"run_id":{"type":"integer"},"program_id":{"type":"integer"}}}
        }}),
        json!({"type":"function","function":{
            "name":"resume_workflow","description":"继续已暂停的工作流（资料迁移暂停项须先由用户确认）。",
            "parameters":{"type":"object","required":["run_id"],"properties":{
                "run_id":{"type":"integer"},"program_id":{"type":"integer"},
                "note":{"type":"string"},"accept_drift":{"type":"boolean"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"cancel_workflow","description":"取消仍在运行、草稿或暂停的工作流并收敛全部未完成子流程与节点。",
            "parameters":{"type":"object","required":["run_id"],"properties":{"run_id":{"type":"integer"},"program_id":{"type":"integer"},"reason":{"type":"string"}}}
        }}),
        json!({"type":"function","function":{
            "name":"amend_workflow","description":"修改草稿或暂停工作流中尚未执行的节点标题、任务说明或写入范围。",
            "parameters":{"type":"object","required":["run_id","node_key"],"properties":{
                "run_id":{"type":"integer"},"program_id":{"type":"integer"},
                "flow_key":{"type":"string"},"node_key":{"type":"string"},
                "title":{"type":"string"},"task":{"type":"string"},
                "write_scope":{"type":"array","items":{"type":"string"}}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"decide_workflow","description":"查看人工确认闸门详情，或在用户明确指示后转达裁决（approve / rework / abort）。",
            "parameters":{"type":"object","required":["run_id","node_key"],"properties":{
                "run_id":{"type":"integer"},"program_id":{"type":"integer"},
                "flow_key":{"type":"string"},"node_key":{"type":"string"},
                "decision":{"type":"string","enum":["approve","rework","abort"]},
                "feedback":{"type":"string"}
            }}
        }}),
        json!({"type":"function","function":{
            "name":"request_write_scope","description":"为指定工作流节点申请扩大相对路径写入范围，等待用户确认。",
            "parameters":{"type":"object","required":["run_id","node_key","paths"],"properties":{
                "run_id":{"type":"integer"},"program_id":{"type":"integer"},
                "flow_key":{"type":"string"},"node_key":{"type":"string"},
                "paths":{"type":"array","minItems":1,"items":{"type":"string"}},
                "reason":{"type":"string"}
            }}
        }}),
    ]
}

fn extract_run_id(args: &V) -> Option<i64> {
    args["run_id"]
        .as_i64()
        .or_else(|| args["program_id"].as_i64())
        .filter(|&n| n > 0)
}

fn valid_rel_scope(raw: &str) -> Option<String> {
    let clean = raw.trim().replace('\\', "/");
    if clean.is_empty() || clean.starts_with('/') || clean.contains('\0') || clean.contains(':') {
        return None;
    }
    if clean.split('/').any(|seg| seg.is_empty() || seg == ".." || seg == "." || seg.eq_ignore_ascii_case(".git")) {
        return None;
    }
    Some(clean)
}

fn record_event(c: &Connection, run_id: i64, kind: &str, node_key: Option<&str>, payload: &V) -> Result<i64> {
    let seq: i64 = c.query_row(
        "SELECT coalesce(max(seq),0)+1 FROM workflow_events WHERE run_id=?",
        [run_id],
        |r| r.get(0),
    )?;
    c.execute(
        "INSERT INTO workflow_events(run_id,seq,type,node_key,payload_json) VALUES(?1,?2,?3,?4,?5)",
        params![run_id, seq, kind, node_key, payload],
    )?;
    c.execute(
        "UPDATE workflow_runs SET last_seq=?1,updated_at=CURRENT_TIMESTAMP WHERE id=?2",
        params![seq, run_id],
    )?;
    Ok(seq)
}

fn verify_run(c: &Connection, sid: i64, run_id: i64) -> Result<(String, Option<String>)> {
    c.query_row(
        "SELECT status,pause_kind FROM workflow_runs WHERE id=?1 AND session_id=?2 AND kind='program' AND parent_run_id IS NULL",
        params![run_id, sid],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
    )
    .optional()?
    .ok_or_else(|| fail(404, "未找到属于当前会话的工作流"))
}

fn latest_program_id(c: &Connection, sid: i64) -> Result<i64> {
    // plan-fix24-10：必须限定 kind='program' AND parent_run_id IS NULL，否则会选中 id 更大的子 flow 行导致快照报「工作流不存在」。
    c.query_row(
        "SELECT id FROM workflow_runs WHERE session_id=?1 AND kind='program' AND parent_run_id IS NULL ORDER BY id DESC LIMIT 1",
        [sid],
        |r| r.get::<_, i64>(0),
    )
    .optional()?
    .ok_or_else(|| fail(404, "当前会话尚无工作流"))
}

// plan-fix24-11：workflow_nodes.run_id 归属子 flow 行而非根 program 行；统一经子流程表定位唯一节点。
fn locate_child_node(
    c: &Connection,
    sid: i64,
    program_id: i64,
    flow_key: Option<&str>,
    node_key: &str,
) -> Result<(i64, String, String)> {
    let mut stmt = c.prepare_cached(
        "SELECT n.id, coalesce(f.package_key,''), n.status
         FROM workflow_nodes n
         JOIN workflow_runs f ON f.id=n.run_id
         WHERE f.parent_run_id=?1 AND f.session_id=?2 AND f.kind='flow'
           AND n.node_key=?3 AND (?4 IS NULL OR f.package_key=?4)
         ORDER BY n.id LIMIT 2",
    )?;
    let mut found = stmt
        .query_map(params![program_id, sid, node_key, flow_key], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if found.is_empty() {
        return Err(fail(404, "未找到该工作流节点"));
    }
    if found.len() > 1 {
        return Err(fail(409, "多个子工作流包含同名节点，请同时传入 flow_key 指定"));
    }
    Ok(found.remove(0))
}

pub(crate) async fn execute(app: &App, sid: i64, name: &str, args: &V, _workspace: &Path) -> ToolOutcome {
    let limits = crate::global::limits();
    if name != "workflow_status" && !limits.workflows {
        return ToolOutcome::err("工作流功能已在设置中关闭");
    }
    match name {
        "workflow_status" => {
            let requested = extract_run_id(args);
            let res = app
                .db
                .run(false, move |c| {
                    let target = match requested {
                        Some(id) => {
                            let _ = verify_run(c, sid, id)?;
                            id
                        }
                        None => latest_program_id(c, sid)?,
                    };
                    workflows::snapshot(c, target)
                })
                .await;
            match res {
                Ok(mut snap) => {
                    snap["policy"] = json!({
                        "confirm_before_start": limits.workflow_confirm_before_start,
                        "require_checks": limits.workflow_require_checks,
                        "auto_merge": limits.workflow_auto_merge,
                        "rework_confirm": limits.workflow_rework_confirm,
                    });
                    ToolOutcome::ok(snap.to_string(), snap)
                }
                Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("读取工作流状态失败")),
            }
        }
        "start_workflow" => {
            let Some(run_id) = extract_run_id(args) else {
                return ToolOutcome::err("缺少 run_id 参数");
            };
            match crate::workflow_entry::start_program(app, sid, run_id).await {
                Ok(snap) => {
                    let st = snap["run"]["status"].as_str().unwrap_or("running");
                    ToolOutcome::ok(
                        format!("工作流 #{run_id} 已开始执行（当前状态：{st}），可用 workflow_status(run_id={run_id}) 跟踪进度。"),
                        json!({"run_id": run_id, "status": st, "run": snap["run"]}),
                    )
                }
                Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("启动工作流失败")),
            }
        }
        "resume_workflow" => {
            let Some(run_id) = extract_run_id(args) else {
                return ToolOutcome::err("缺少 run_id 参数");
            };
            let note = args["note"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
            let accept_drift = args["accept_drift"].as_bool().unwrap_or(false);
            match crate::workflow_entry::resume_program(app, sid, run_id, note, accept_drift).await {
                Ok(snap) => {
                    let st = snap["run"]["status"].as_str().unwrap_or("running");
                    ToolOutcome::ok(
                        format!("工作流 #{run_id} 已从断点继续执行（当前状态：{st}），已完成步骤不会重做。"),
                        json!({"run_id": run_id, "status": st, "run": snap["run"]}),
                    )
                }
                Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("恢复工作流失败")),
            }
        }
        "cancel_workflow" => {
            let Some(run_id) = extract_run_id(args) else {
                return ToolOutcome::err("缺少 run_id 参数");
            };
            match crate::workflow_ctrl::cancel_program(app, sid, run_id).await {
                Ok(snap) => ToolOutcome::ok(
                    format!("已取消工作流 #{run_id}"),
                    json!({"run_id": run_id, "status": "cancelled", "run": snap["run"]}),
                ),
                Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("取消工作流失败")),
            }
        }
        "amend_workflow" => {
            let Some(run_id) = extract_run_id(args) else {
                return ToolOutcome::err("缺少 run_id 参数");
            };
            let Some(node_key) = args["node_key"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                return ToolOutcome::err("缺少 node_key 参数");
            };
            let flow_key = args["flow_key"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
            let title = args["title"].as_str().map(|s| s.trim().chars().take(80).collect::<String>()).filter(|s| !s.is_empty());
            let task = args["task"].as_str().map(|s| s.trim().chars().take(4000).collect::<String>()).filter(|s| !s.is_empty());
            let scope = if let Some(arr) = args["write_scope"].as_array() {
                let mut clean = Vec::new();
                for item in arr {
                    let Some(p) = item.as_str().and_then(valid_rel_scope) else {
                        return ToolOutcome::err("write_scope 包含非法路径（只允许工作区内相对路径）");
                    };
                    clean.push(p);
                }
                Some(clean)
            } else {
                None
            };
            let nk = node_key.to_owned();
            let res = app
                .db
                .run(true, move |c| {
                    let (status, _) = verify_run(c, sid, run_id)?;
                    if !matches!(status.as_str(), "draft" | "paused") {
                        return Err(fail(409, "仅草稿或暂停状态的工作流允许修订未执行步骤"));
                    }
                    let (nid, _, node_status) = locate_child_node(c, sid, run_id, flow_key.as_deref(), &nk)?;
                    if node_status != "pending" {
                        return Err(fail(409, "仅尚未执行的 pending 节点允许修改"));
                    }
                    let scope_json = scope.as_ref().map(|v| json!(v));
                    c.execute(
                        "UPDATE workflow_nodes SET title=coalesce(?2,title),task=coalesce(?3,task),
                         write_scope_json=coalesce(?4,write_scope_json)
                         WHERE id=?1 AND status='pending'",
                        params![nid, title, task, scope_json],
                    )?;
                    c.execute("UPDATE workflow_runs SET plan_rev=plan_rev+1,updated_at=CURRENT_TIMESTAMP WHERE id=?1", [run_id])?;
                    let seq = record_event(c, run_id, "node.amended", Some(&nk), &json!({"title":title,"has_task":task.is_some(),"has_scope":scope.is_some()}))?;
                    Ok(seq)
                })
                .await;
            match res {
                Ok(seq) => {
                    app.hub.publish(sid, "workflow.run.updated", json!({"session_id":sid,"run_id":run_id,"run_seq":seq,"node_key":node_key,"status":"amended"}));
                    ToolOutcome::ok(format!("已更新工作流 #{run_id} 节点 {node_key}"), json!({"run_id":run_id,"node_key":node_key,"seq":seq}))
                }
                Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("修订节点失败")),
            }
        }
        "decide_workflow" => {
            let Some(run_id) = extract_run_id(args) else {
                return ToolOutcome::err("缺少 run_id 参数");
            };
            let Some(node_key) = args["node_key"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                return ToolOutcome::err("缺少 node_key 参数");
            };
            let flow_key = args["flow_key"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
            let decision = args["decision"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
            let feedback = args["feedback"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
            let nk = node_key.to_owned();
            let fk_lookup = flow_key.clone();
            let lookup = app
                .db
                .run(false, move |c| {
                    let _ = verify_run(c, sid, run_id)?;
                    let (nid, resolved_fk, _) = locate_child_node(c, sid, run_id, fk_lookup.as_deref(), &nk)?;
                    let info = c.query_row(
                        "SELECT status,question,conflict_json FROM workflow_nodes WHERE id=?1",
                        [nid],
                        |r| Ok(json!({"run_id":run_id,"flow_key":resolved_fk,"node_key":nk,"status":r.get::<_,String>(0)?,"question":r.get::<_,Option<String>>(1)?,"conflict":r.get::<_,Option<String>>(2)?})),
                    )?;
                    Ok((resolved_fk, info))
                })
                .await;
            let (resolved_fk, info) = match lookup {
                Ok(v) => v,
                Err(e) => return ToolOutcome::err(e.1["message"].as_str().unwrap_or("读取闸门信息失败")),
            };
            if let Some(dec) = decision {
                match crate::workflow_entry::decide_program_gate(
                    app, sid, run_id, resolved_fk, node_key.to_owned(), dec.clone(), feedback,
                ).await {
                    Ok(snap) => ToolOutcome::ok(
                        format!("已向工作流 #{run_id} 节点 {node_key} 提交裁决（{dec}）。"),
                        json!({"run_id": run_id, "node_key": node_key, "decision": dec, "run": snap["run"]}),
                    ),
                    Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("提交闸门裁决失败")),
                }
            } else {
                ToolOutcome::ok(
                    format!("人工确认闸门详情（如需执行裁决请向用户确认后传入 decision）：{info}"),
                    json!({"requires_human_action": true, "gate": info}),
                )
            }
        }
        "request_write_scope" => {
            let Some(run_id) = extract_run_id(args) else {
                return ToolOutcome::err("缺少 run_id 参数");
            };
            let Some(node_key) = args["node_key"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                return ToolOutcome::err("缺少 node_key 参数");
            };
            let flow_key = args["flow_key"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
            let Some(raw_paths) = args["paths"].as_array().filter(|a| !a.is_empty() && a.len() <= 32) else {
                return ToolOutcome::err("paths 须为 1–32 项相对路径数组");
            };
            let mut clean = Vec::with_capacity(raw_paths.len());
            for item in raw_paths {
                let Some(p) = item.as_str().and_then(valid_rel_scope) else {
                    return ToolOutcome::err("申请的写入路径非法（只允许工作区内相对路径）");
                };
                clean.push(p);
            }
            let reason = args["reason"].as_str().unwrap_or("").chars().take(300).collect::<String>();
            let nk = node_key.to_owned();
            let req_body = json!({"write_scope_request": clean, "reason": reason, "status": "awaiting_approval"});
            let payload_copy = req_body.clone();
            let res = app
                .db
                .run(true, move |c| {
                    let _ = verify_run(c, sid, run_id)?;
                    let (nid, _, _) = locate_child_node(c, sid, run_id, flow_key.as_deref(), &nk)?;
                    let changed = c.execute(
                        "UPDATE workflow_nodes SET pending_json=?2,status='waiting_human',reason='等待用户确认扩大写入范围' WHERE id=?1",
                        params![nid, req_body],
                    )?;
                    if changed != 1 {
                        return Err(fail(404, "未找到该工作流节点"));
                    }
                    let seq = record_event(c, run_id, "node.write_scope_requested", Some(&nk), &req_body)?;
                    Ok(seq)
                })
                .await;
            match res {
                Ok(seq) => {
                    app.hub.publish(sid, "workflow.run.updated", json!({"session_id":sid,"run_id":run_id,"run_seq":seq,"node_key":node_key,"status":"waiting_human"}));
                    ToolOutcome::ok(format!("已为节点 {node_key} 提交写入范围申请，等待用户确认"), json!({"run_id":run_id,"node_key":node_key,"request":payload_copy,"seq":seq}))
                }
                Err(e) => ToolOutcome::err(e.1["message"].as_str().unwrap_or("提交写入范围申请失败")),
            }
        }
        _ => ToolOutcome::err("未知工作流工具"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_relative_write_scopes_strictly() {
        assert_eq!(valid_rel_scope("src/main.rs").as_deref(), Some("src/main.rs"));
        assert!(valid_rel_scope("../escape.rs").is_none());
        assert!(valid_rel_scope("/abs/file.rs").is_none());
        assert!(valid_rel_scope("C:/win.rs").is_none());
        assert!(valid_rel_scope(".git/config").is_none());
    }

    #[test]
    fn latest_program_skips_child_flow_rows_and_locates_child_nodes() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE workflow_runs(id INTEGER PRIMARY KEY, session_id INTEGER, kind TEXT, parent_run_id INTEGER, package_key TEXT, status TEXT, pause_kind TEXT);
             CREATE TABLE workflow_nodes(id INTEGER PRIMARY KEY, run_id INTEGER, node_key TEXT, status TEXT);
             INSERT INTO workflow_runs VALUES(10, 7, 'program', NULL, NULL, 'draft', NULL);
             INSERT INTO workflow_runs VALUES(11, 7, 'flow', 10, 'main', 'draft', NULL);
             INSERT INTO workflow_runs VALUES(12, 8, 'program', NULL, NULL, 'draft', NULL);
             INSERT INTO workflow_nodes VALUES(100, 11, 'step1', 'pending');",
        )
        .unwrap();
        assert_eq!(latest_program_id(&c, 7).unwrap(), 10);
        assert_eq!(verify_run(&c, 7, 10).unwrap().0, "draft");
        assert_eq!(verify_run(&c, 7, 11).unwrap_err().0, 404);
        assert_eq!(verify_run(&c, 7, 12).unwrap_err().0, 404);
        assert_eq!(latest_program_id(&c, 99).unwrap_err().0, 404);
        let (nid, fk, st) = locate_child_node(&c, 7, 10, None, "step1").unwrap();
        assert_eq!((nid, fk.as_str(), st.as_str()), (100, "main", "pending"));
        assert_eq!(locate_child_node(&c, 7, 10, Some("other"), "step1").unwrap_err().0, 404);
        assert_eq!(extract_run_id(&json!({"program_id": 66})), Some(66));
        assert_eq!(extract_run_id(&json!({"run_id": 66})), Some(66));
    }
}
