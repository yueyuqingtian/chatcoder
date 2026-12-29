//! 纯文本 DAG 推进。在一笔写事务里判断依赖、保留 attempt 序号、写入事件日志。
//! 无法局部处理的写入、命令、隔离和返工节点不得被标记为成功。
use crate::{App, store::*, workflow_pool::Key, workflows};
use std::collections::HashSet;

pub fn list(v: &V) -> &[V] {
    v.as_array().map_or(&[], Vec::as_slice)
}
pub fn id(v: &V) -> i64 {
    v["id"].as_i64().unwrap_or_default()
}
pub fn text(v: &V) -> &str {
    v.as_str().unwrap_or_default()
}
pub fn stale() -> Fault {
    fail(409, "工作流状态已变化，请刷新后再试")
}
pub fn unsupported() -> Fault {
    fail(
        409,
        "仅支持本机共享工作区内无工具的文本步骤和人工确认；未执行",
    )
}
pub fn pair<'a>(snap: &'a V, flow: &str, key: &str) -> Result<(&'a V, &'a V)> {
    let f = list(&snap["flows"])
        .iter()
        .find(|f| f["run"]["package_key"] == flow);
    f.and_then(|f| {
        list(&f["nodes"])
            .iter()
            .find(|n| n["key"] == key)
            .map(|n| (f, n))
    })
    .ok_or_else(|| fail(409, "节点不存在"))
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Unsupported {
    Size,
    Isolation,
    WritesOrCommands,
    Rework,
    NodeKind,
    Shape,
}
impl Unsupported {
    fn for_start(self) -> Fault {
        let reason = match self {
            Self::Size => "计划规模不在本机工作流支持范围内",
            Self::Isolation => "本机只读工作流不支持工作树或其他隔离方式",
            Self::WritesOrCommands => "命令或可写范围无效，请为执行节点指定项目内的相对路径",
            Self::Rework => "本机只读工作流不支持自动返工",
            Self::NodeKind => "节点类型不受支持，或人工确认节点缺少问题",
            Self::Shape => "工作流的归属或配置无法确认",
        };
        fail(409, format!("{reason}；未执行，已保留草稿"))
    }
}

fn optional_list(v: &V) -> bool {
    v.is_null() || v.as_array().is_some_and(|xs| xs.iter().all(V::is_string))
}
fn valid_string_list(v: &V, max: usize) -> bool {
    v.is_null()
        || v.as_array()
            .is_some_and(|xs| xs.len() <= max && xs.iter().all(V::is_string))
}
fn classify(snap: &V) -> std::result::Result<bool, Unsupported> {
    let root = &snap["run"];
    let Some(pid) = root["id"].as_i64() else { return Err(Unsupported::Shape) };
    let Some(sid) = root["session_id"].as_i64() else { return Err(Unsupported::Shape) };
    if root["kind"] != "program" || !root["parent_run_id"].is_null() {
        return Err(Unsupported::Shape);
    }
    let flows = snap["flows"].as_array().ok_or(Unsupported::Shape)?;
    let mut total = 0;
    let mut model = false;
    if flows.is_empty() || flows.len() > 32 {
        return Err(Unsupported::Size);
    }
    for f in flows {
        let run = &f["run"];
        let Some(fid) = run["id"].as_i64() else { return Err(Unsupported::Shape) };
        if run["kind"] != "flow" || run["parent_run_id"] != pid
            || run["session_id"] != sid || !optional_list(&run["depends_on"])
        {
            return Err(Unsupported::Shape);
        }
        let nodes = f["nodes"].as_array().ok_or(Unsupported::Shape)?;
        total += nodes.len();
        if nodes.is_empty() || total > 128 {
            return Err(Unsupported::Size);
        }
        if !matches!(run["isolation"].as_str(), Some("shared" | "worktree")) {
            return Err(Unsupported::Isolation);
        }
        let keys: HashSet<&str> = nodes.iter().filter_map(|n| n["key"].as_str()).collect();
        for n in nodes {
            if n["run_id"] != fid || !n["id"].is_i64() || !optional_list(&n["inputs"])
                || !optional_list(&n["acceptance"])
            {
                return Err(Unsupported::Shape);
            }
            if !valid_string_list(&n["commands"], 12) || !valid_string_list(&n["write_scope"], 32) {
                return Err(Unsupported::WritesOrCommands);
            }
            // plan-fix21-1 恢复历史草稿同样核验授权，避免无可写范围的执行节点退化成文本成功。
            let scopes = list(&n["write_scope"]);
            let writes = matches!(text(&n["kind"]), "execute" | "implement");
            if (!writes && !scopes.is_empty()) || scopes.iter().any(|v| {
                let path = text(v).trim();
                path.is_empty() || path.contains([':', '\0']) || path.starts_with(['/', '\\'])
                    || path.split(['/', '\\']).any(|part| part == "..")
            }) {
                return Err(Unsupported::WritesOrCommands);
            }
            if !n["rework_to"].is_null() {
                let Some(target) = n["rework_to"].as_str() else {
                    return Err(Unsupported::Rework);
                };
                if target.is_empty() || Some(target) == n["key"].as_str() || !keys.contains(target) {
                    return Err(Unsupported::Rework);
                }
            }
            match text(&n["kind"]) {
                "explore" | "review" | "execute" | "implement" => model = true,
                // plan-fix24-11：内置预设使用 kind="check"，与 "verify" 统一视作确定性命令检查节点。
                "verify" | "check" => {}
                "gate" if !text(&n["question"]).is_empty() => {}
                _ => return Err(Unsupported::NodeKind),
            }
        }
    }
    Ok(model)
}

pub(super) fn verify(snap: &V, start: bool) -> Result<bool> {
    let needs_model = classify(snap).map_err(|why| if start { why.for_start() } else { unsupported() })?;
    // plan-fix21-1 已运行过的旧版纯文本返工没有写权限，保留原语义。新启动的执行节点必须声明范围。
    if start && list(&snap["flows"]).iter().flat_map(|f| list(&f["nodes"])).any(|n| {
        matches!(text(&n["kind"]), "execute" | "implement") && list(&n["write_scope"]).is_empty()
    }) {
        return Err(Unsupported::WritesOrCommands.for_start());
    }
    Ok(needs_model)
}

pub struct Events {
    pub pid: i64,
    pub sid: i64,
    cursor: i64,
    pub jobs: Vec<Key>,
    items: Vec<(&'static str, V)>,
    pub stop: bool,
}
impl Events {
    pub fn new(snap: &V) -> Self {
        Self {
            pid: id(&snap["run"]),
            sid: snap["run"]["session_id"].as_i64().unwrap(),
            cursor: snap["run"]["last_seq"].as_i64().unwrap(),
            jobs: vec![],
            items: vec![],
            stop: false,
        }
    }
    pub(crate) fn send(
        &mut self,
        c: &Connection,
        kind: &'static str,
        key: Option<&str>,
        mut body: V,
    ) -> Result<i64> {
        self.cursor += 1;
        c.execute(
            "INSERT INTO workflow_events(run_id,seq,type,node_key,payload_json) VALUES(?,?,?,?,?)",
            params![self.pid, self.cursor, kind, key, body],
        )?;
        body["run_seq"] = json!(self.cursor);
        body["run_id"] = json!(self.pid);
        body["node_key"] = json!(key);
        self.items.push((kind, body));
        Ok(self.cursor)
    }
    pub fn log(&mut self, c: &Connection, message: impl AsRef<str>, warn: bool) -> Result<()> {
        self.send(
            c,
            "workflow.log.appended",
            None,
            json!({"text":message.as_ref(),"level":if warn{"warn"}else{"info"}}),
        )?;
        Ok(())
    }
    pub fn node(&mut self, c: &Connection, f: &V, n: &V, status: &str) -> Result<i64> {
        self.send(
            c,
            "workflow.node.updated",
            n["key"].as_str(),
            json!({"flow_key":f["run"]["package_key"],"node_id":n["id"],"status":status}),
        )
    }
    pub(crate) fn open_gate(&mut self, c: &Connection, f: &V, n: &V, reason: &str) -> Result<()> {
        let seq = self.node(c, f, n, "waiting_human")?;
        let opts = if n["rework_to"].as_str().is_some_and(|s| !s.is_empty()) {
            json!(["approve", "rework", "abort"])
        } else {
            json!(["approve", "abort"])
        };
        c.execute("UPDATE workflow_nodes SET status='waiting_human',finished_at=NULL,reason=?,conflict_json=?,pending_json=NULL,updated_seq=? WHERE id=?",
            params![reason,json!({"kind":"gate","message":reason}),seq,id(n)])?;
        self.send(c,"workflow.gate.opened",n["key"].as_str(),json!({"flow_key":f["run"]["package_key"],"node_id":n["id"],"reason":reason,"options":opts}))?;
        self.log(
            c,
            format!(
                "需要你的决定：{}/{}（{reason}）",
                text(&f["run"]["package_key"]),
                text(&n["key"])
            ),
            true,
        )
    }
    fn gate(&mut self, c: &Connection, f: &V, n: &V) -> Result<()> {
        self.open_gate(c, f, n, text(&n["question"]))
    }
    pub fn advance(&mut self, c: &Connection) -> Result {
        self.advance_inner(c, false)
    }
    pub(super) fn advance_resume(&mut self, c: &Connection) -> Result {
        self.advance_inner(c, true)
    }
    fn advance_inner(&mut self, c: &Connection, checked_checkpoint: bool) -> Result {
        let snap = workflows::snapshot(c, self.pid)?;
        verify(&snap, false)?;
        if snap["run"]["session_id"] != self.sid || !same_program_children(c, self.pid, self.sid)? {
            return Err(stale());
        }
        let flows = list(&snap["flows"]);
        let done = |n: &V| matches!(text(&n["status"]), "done" | "skipped");
        let finished: HashSet<_> = flows
            .iter()
            .filter(|f| list(&f["nodes"]).iter().all(done))
            .map(|f| text(&f["run"]["package_key"]))
            .collect();
        let failed = flows
            .iter()
            .any(|f| list(&f["nodes"]).iter().any(|n| n["status"] == "failed"));
        let mut running = false;
        let mut waiting = false;
        let mut total = 0;
        let mut count = 0;
        let now = now(c)?;
        for f in flows {
            let fid = id(&f["run"]);
            let nodes = list(&f["nodes"]);
            let complete: HashSet<_> = nodes
                .iter()
                .filter(|n| done(n))
                .map(|n| text(&n["key"]))
                .collect();
            let available = list(&f["run"]["depends_on"])
                .iter()
                .all(|d| finished.contains(text(d)));
            let mut busy = false;
            let mut gate = false;
            let mut error = false;
            total += nodes.len();
            count += complete.len();
            for n in nodes {
                match text(&n["status"]) {
                    "running" | "queued" => busy = true,
                    "waiting_human" => gate = true,
                    "failed" => error = true,
                    "pending"
                        if !failed
                            && available
                            && list(&n["inputs"])
                                .iter()
                                .all(|v| complete.contains(text(v))) =>
                    {
                        if n["kind"] == "gate" {
                            self.gate(c, f, n)?;
                            gate = true;
                        } else {
                            if checked_checkpoint && n["pending"]["mode"] == "checkpoint" {
                                // Only guard the leaf this Resume/Retry is
                                // genuinely queueing, not an unrelated branch
                                // still behind dependencies or a human gate.
                                crate::workflow_model::checkpoint_source(c, self.sid, id(n))?;
                            }
                            let seq = self.node(c, f, n, "queued")?;
                            c.execute("UPDATE workflow_nodes SET status='queued',updated_seq=?,reason=NULL WHERE id=?",params![seq,id(n)])?;
                            self.jobs.push(Key {
                                sid: self.sid,
                                pid: self.pid,
                                fid,
                                nid: id(n),
                                seq,
                            });
                            busy = true;
                        }
                    }
                    _ => {}
                }
            }
            running |= busy;
            waiting |= gate;
            let status = if error {
                "failed"
            } else if complete.len() == nodes.len() {
                "done"
            } else if gate && !busy {
                "waiting_human"
            } else {
                "running"
            };
            c.execute("UPDATE workflow_runs SET status=?1,updated_at=?2,finished_at=CASE WHEN ?1 IN ('done','failed') THEN coalesce(finished_at,?2) END WHERE id=?3",params![status,now,fid])?;
        }
        let status = if failed {
            "failed"
        } else if total == count {
            "done"
        } else if running {
            "running"
        } else if waiting {
            "waiting_human"
        } else {
            return Err(fail(409, "工作流依赖未能满足，未开始新步骤"));
        };
        if failed {
            cut(c, self.pid, "interrupted")?;
            c.execute("UPDATE workflow_runs SET status='paused' WHERE parent_run_id=? AND status='running'",[self.pid])?;
            self.stop = true;
        }
        c.execute("UPDATE workflow_runs SET status=?1,updated_at=?2,finished_at=CASE WHEN ?1 IN ('done','failed') THEN ?2 END WHERE id=?3",params![status,now,self.pid])?;
        self.send(c,"workflow.run.updated",None,json!({"status":status,"pause_kind":null,"progress":{"done":count,"total":total},"session_id":self.sid}))?;
        self.flush(c)?;
        workflows::snapshot(c, self.pid)
    }
    pub fn flush(&self, c: &Connection) -> Result<()> {
        c.execute(
            "UPDATE workflow_runs SET last_seq=? WHERE id=?",
            params![self.cursor, self.pid],
        )?;
        if self.cursor > 1000 {
            c.execute(
                "DELETE FROM workflow_events WHERE run_id=? AND seq<=?",
                params![self.pid, self.cursor - 1000],
            )?;
        }
        Ok(())
    }
    pub fn deliver(self, app: &App) {
        self.deliver_checked(app,None)
    }
    pub(super) fn deliver_checked(self,app:&App,claim:Option<crate::workflow_model::WorkbenchClaim>) {
        if self.stop {
            app.workflow.stop(self.pid);
        }
        for (kind, data) in self.items {
            app.hub.publish(self.sid, kind, data)
        }
        for key in self.jobs {
            if let Some(proof)=&claim {
                crate::workflow_model::launch_checked(app,key,Some(proof.clone()));
            }else{
                crate::workflow_model::launch(app,key);
            }
        }
    }
}

// 仅收敛本实现标记过的工作流。暂停/取消后旧任务的 updated_seq 不得发布新结果。
pub fn native(c: &Connection, pid: i64) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflow_runs r JOIN audit_logs a ON a.session_id=r.session_id
    WHERE r.id=? AND a.action='native.workflow.start' AND json_extract(a.detail,'$.run_id')=r.id
    AND json_extract(a.detail,'$.started_at')=r.started_at)",
        [pid],
        |r| r.get::<_, bool>(0),
    )?)
}
pub fn cut(c: &Connection, pid: i64, status: &str) -> Result<()> {
    if !native(c, pid)? {
        return Ok(());
    }
    let sid: i64 = c.query_row("SELECT session_id FROM workflow_runs WHERE id=?", [pid], |r| r.get(0))?;
    if !same_program_children(c, pid, sid)? {
        return Err(stale());
    }
    cut_children(c, pid, status)
}

// The root's authority does not carry across a corrupt parent_run_id or
// workflow_node_id relationship. Use the same scope proof in hot stop and
// cold reconciliation before either can write the descendant records.
pub(crate) fn same_program_children(c: &Connection, pid: i64, sid: i64) -> Result<bool> {
    Ok(c.query_row(
        "SELECT NOT EXISTS(
             SELECT 1 FROM workflow_runs f WHERE f.parent_run_id=?1
               AND (f.session_id IS NOT ?2 OR f.kind IS NOT 'flow')
         ) AND NOT EXISTS(
             SELECT 1 FROM agents a JOIN workflow_nodes n ON n.id=a.workflow_node_id
             JOIN workflow_runs f ON f.id=n.run_id
             WHERE f.parent_run_id=?1 AND a.status='running' AND a.session_id IS NOT ?2
         )",
        [pid, sid], |r| r.get::<_, bool>(0),
    )?)
}

/// Startup recovery only: broken audit evidence is ineligible, not a SQL error.
pub(super) fn cut_cold(c: &Connection, pid: i64) -> Result<bool> {
    let sid = c.query_row(
        "SELECT r.session_id FROM workflow_runs r WHERE r.id=? AND EXISTS(
     SELECT 1 FROM audit_logs a WHERE a.session_id=r.session_id AND a.action='native.workflow.start'
    AND CASE WHEN json_valid(a.detail,10) THEN
        json_extract(a.detail,'$.run_id')=r.id AND json_extract(a.detail,'$.started_at')=r.started_at
    ELSE 0 END)",
        [pid],
        |r| r.get::<_, i64>(0),
    ).optional()?;
    let Some(sid) = sid else { return Ok(false) };
    if !same_program_children(c, pid, sid)? {
        return Ok(false);
    }
    cut_children(c, pid, "interrupted")?;
    Ok(true)
}

fn cut_children(c: &Connection, pid: i64, status: &str) -> Result<()> {
    let now = now(c)?;
    c.execute("UPDATE agents SET status='terminated' WHERE status='running' AND workflow_node_id IN (SELECT n.id FROM workflow_nodes n JOIN workflow_runs f ON n.run_id=f.id WHERE f.parent_run_id=?)",[pid])?;
    c.execute("UPDATE workflow_attempts SET status=?,ended_at=? WHERE status='running' AND node_id IN (SELECT n.id FROM workflow_nodes n JOIN workflow_runs f ON n.run_id=f.id WHERE f.parent_run_id=?)",params![status,now,pid])?;
    c.execute("UPDATE workflow_nodes SET status=?1,finished_at=?2,pending_json=?3 WHERE status IN ('running','queued','recovering') AND run_id IN (SELECT id FROM workflow_runs WHERE parent_run_id=?4)",params![status,now,json!({"mode":"checkpoint","feedback":""}),pid])?;
    Ok(())
}

#[cfg(test)]
mod capability_boundaries {
    use super::*;
    fn sample() -> V {
        json!({"run":{"id":11,"session_id":22,"kind":"program","parent_run_id":null},
            "flows":[{"run":{"id":12,"session_id":22,"kind":"flow","parent_run_id":11,
                             "isolation":"shared","depends_on":null},
                      "nodes":[{"id":13,"run_id":12,"kind":"explore","commands":[],"write_scope":null,
                                "rework_to":null,"inputs":[],"acceptance":["one criterion"]}]}]})
    }
    #[test]
    fn restored_execution_requires_project_relative_paths() {
        let mut data = sample();
        data["flows"][0]["nodes"][0]["kind"] = json!("execute");
        for invalid in [json!(null), json!([]), json!([""]), json!(["../bad"]), json!(["C:/bad"])] {
            data["flows"][0]["nodes"][0]["write_scope"] = invalid;
            assert_eq!(verify(&data, true).unwrap_err().0.as_u16(), 409);
        }
        data["flows"][0]["nodes"][0]["write_scope"] = json!(["src/page.vue"]);
        assert!(verify(&data,true).unwrap());
    }
    #[test]
    fn invalid_capabilities_are_not_the_same_as_absent_ones() {
        let good = sample();
        assert!(verify(&good, true).unwrap());
        for (field, value) in [("commands",json!({})),("commands",json!("[]")),("write_scope",json!(0)),
            ("rework_to",json!("missing")),("inputs",json!([1])),
            ("acceptance",json!("opaque")),("kind",json!("bogus")),("run_id",json!(777))] {
            let mut invalid = good.clone();
            invalid["flows"][0]["nodes"][0][field] = value;
            assert_eq!(verify(&invalid, true).unwrap_err().0.as_u16(), 409);
            assert_eq!(verify(&invalid, false).unwrap_err().1, unsupported().1);
        }
        let mut foreign = good.clone();
        foreign["flows"][0]["run"]["session_id"] = json!(23);
        assert_eq!(classify(&foreign).unwrap_err(), Unsupported::Shape);
        let mut worktree = good;
        worktree["flows"][0]["run"]["isolation"] = json!("worktree");
        assert!(verify(&worktree, true).unwrap());
        let mut check_node = sample();
        check_node["flows"][0]["nodes"][0]["kind"] = json!("check");
        check_node["flows"][0]["nodes"][0]["commands"] = json!(["pytest -q"]);
        assert!(!verify(&check_node, true).unwrap());
    }
}
