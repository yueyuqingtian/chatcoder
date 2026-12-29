// Verify the original waiting/opened event pair from the same SQL snapshot.
// The private node sequence is used by the writer's CAS, never projected.
fn terminal_gate_sequence(
    c: &Connection, scope: TerminalGateScope, fid: i64, nid: i64,
    flow_key: &str, node_key: &str, lane: TerminalGateLane,
) -> Result<Option<i64>> {
    let TerminalGateScope { pid, sid, root_seq } = scope;
    Ok(c.query_row(
        "SELECT n.updated_seq FROM workflow_nodes n
         JOIN workflow_runs f ON f.id=n.run_id
         JOIN workflow_runs p ON p.id=f.parent_run_id
         WHERE n.id=?1 AND f.id=?2 AND p.id=?3 AND p.session_id=?4 AND f.session_id=?4
           AND p.kind='program' AND p.parent_run_id IS NULL AND p.status='failed' AND p.last_seq=?5
           AND f.kind='flow' AND f.package_key=?6 AND f.status=?8
           AND n.node_key=?7 AND n.kind='gate' AND n.status='waiting_human'
           AND n.updated_seq>0 AND n.updated_seq<p.last_seq
           AND CASE WHEN json_valid(n.conflict_json) THEN
               json_extract(n.conflict_json,'$.kind')='gate'
               AND json_extract(n.conflict_json,'$.message')=n.question
               ELSE 0 END
           AND EXISTS(SELECT 1 FROM workflow_events e WHERE e.run_id=p.id AND e.seq=n.updated_seq
               AND e.type='workflow.node.updated' AND e.node_key=n.node_key
               AND CASE WHEN json_valid(e.payload_json) THEN
                   json_type(e.payload_json,'$.node_id')='integer'
                   AND json_extract(e.payload_json,'$.node_id')=n.id
                   AND json_extract(e.payload_json,'$.flow_key')=f.package_key
                   AND json_extract(e.payload_json,'$.status')='waiting_human'
                   ELSE 0 END)
           AND EXISTS(SELECT 1 FROM workflow_events e WHERE e.run_id=p.id AND e.seq=n.updated_seq+1
               AND e.type='workflow.gate.opened' AND e.node_key=n.node_key
               AND CASE WHEN json_valid(e.payload_json) THEN
                   json_type(e.payload_json,'$.node_id')='integer'
                   AND json_extract(e.payload_json,'$.node_id')=n.id
                   AND json_extract(e.payload_json,'$.flow_key')=f.package_key
                   AND json_extract(e.payload_json,'$.reason')=n.question
                   AND json_type(e.payload_json,'$.options')='array'
                   AND json_array_length(e.payload_json,'$.options')=2
                   AND json_extract(e.payload_json,'$.options[0]')='approve'
                   AND json_extract(e.payload_json,'$.options[1]')='abort'
                   ELSE 0 END)",
        params![nid,fid,pid,sid,root_seq,flow_key,node_key,lane.flow_status()],
        |r| r.get(0),
    ).optional()?)
}

// A still-open Gate cannot be carried across the same flow's terminal
// failure by its status alone. Confirm a distinct native sibling's actual
// ordinary user abort, strictly after the target's already-proven opening.
// The retained event range is normally indexed by its unique (run_id, seq).
fn same_flow_prior_abort(
    c: &Connection, scope: TerminalGateScope, fid: i64, flow_key: &str,
) -> Result<Option<(i64, i64)>> {
    Ok(c.query_row(
        "SELECT a.id,d.seq FROM workflow_events d
            JOIN workflow_nodes a ON a.id=CASE WHEN json_valid(d.payload_json) THEN
                CASE WHEN json_type(d.payload_json,'$.node_id')='integer'
                     THEN json_extract(d.payload_json,'$.node_id') END END
            JOIN workflow_events w ON w.run_id=d.run_id AND w.seq=d.seq+1
            JOIN workflow_events p ON p.run_id=d.run_id AND p.seq=d.seq+2
            JOIN workflow_events o ON o.run_id=d.run_id AND o.seq=a.updated_seq
            JOIN workflow_events g ON g.run_id=d.run_id AND g.seq=a.updated_seq+1
            WHERE d.run_id=?1 AND d.seq BETWEEN max(1,?3-999) AND ?3-2
              AND d.type='workflow.node.updated' AND d.node_key=a.node_key
              AND a.run_id=?2 AND a.id>0 AND a.kind='gate' AND a.status='failed'
              AND a.node_key!='' AND a.updated_seq>0 AND a.updated_seq+1<d.seq
              AND a.finished_at IS NOT NULL AND a.finished_at!=''
              AND a.reason='你中止了这一步' AND a.conflict_json IS NULL AND a.output_json IS NULL
              AND CASE WHEN json_valid(a.error_json) THEN json_extract(a.error_json,'$.message')='用户中止' ELSE 0 END
              AND CASE WHEN json_valid(d.payload_json) THEN
                  json_extract(d.payload_json,'$.flow_key')=?4 AND json_extract(d.payload_json,'$.status')='failed'
                  ELSE 0 END
              AND w.type='workflow.log.appended' AND w.node_key IS NULL
              AND CASE WHEN json_valid(w.payload_json) THEN
                  json_extract(w.payload_json,'$.level')='warn'
                  AND json_extract(w.payload_json,'$.text')=('闸门『'||a.node_key||'』已中止')
                  ELSE 0 END
              AND p.type='workflow.run.updated' AND p.node_key IS NULL
              AND CASE WHEN json_valid(p.payload_json) THEN
                  json_extract(p.payload_json,'$.status')='failed'
                  AND json_type(p.payload_json,'$.session_id')='integer'
                  AND json_extract(p.payload_json,'$.session_id')=?5
                  ELSE 0 END
              AND o.type='workflow.node.updated' AND o.node_key=a.node_key
              AND CASE WHEN json_valid(o.payload_json) THEN
                  json_type(o.payload_json,'$.node_id')='integer'
                  AND json_extract(o.payload_json,'$.node_id')=a.id
                  AND json_extract(o.payload_json,'$.flow_key')=?4
                  AND json_extract(o.payload_json,'$.status')='waiting_human'
                  ELSE 0 END
              AND g.type='workflow.gate.opened' AND g.node_key=a.node_key
              AND CASE WHEN json_valid(g.payload_json) THEN
                  json_type(g.payload_json,'$.node_id')='integer'
                  AND json_extract(g.payload_json,'$.node_id')=a.id
                  AND json_extract(g.payload_json,'$.flow_key')=?4
                  AND json_extract(g.payload_json,'$.reason')=a.question
                  AND json_type(g.payload_json,'$.options')='array'
                  AND json_array_length(g.payload_json,'$.options')=2
                  AND json_extract(g.payload_json,'$.options[0]')='approve'
                  AND json_extract(g.payload_json,'$.options[1]')='abort'
                  ELSE 0 END
            ORDER BY d.seq DESC LIMIT 1",
        params![scope.pid,fid,scope.root_seq,flow_key,scope.sid],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional()?)
}

#[derive(Default)]
struct FirstGateIdentity {
    ids: std::collections::HashMap<i64, i64>,
    routes: std::collections::HashMap<(String, String), (i64, i64)>,
}

impl FirstGateIdentity {
    fn is_first(&self, nid: i64, flow_key: &str, node_key: &str, opened: i64) -> bool {
        self.ids.get(&nid) == Some(&opened)
            && self.routes.get(&(flow_key.to_owned(), node_key.to_owned())) == Some(&(nid, opened))
    }
}

// An old POST contains only numeric program + route keys. A previous
// explicit retry can reopen the SAME node. Only an uninterrupted 1..last_seq
// transcript can prove this is the first issuance of both ID and route.
// Select only identity fields of native node/open events, never note bodies.
fn terminal_first_gate_identity(c: &Connection, scope: TerminalGateScope) -> Result<Option<FirstGateIdentity>> {
    if !(1..=1000).contains(&scope.root_seq) {
        return Ok(None);
    }
    let mut stmt = c.prepare_cached(
        "WITH identity AS (
            SELECT seq,type,
                CASE WHEN length(CAST(node_key AS BLOB)) BETWEEN 1 AND 160 THEN node_key END AS node_key,
                CASE WHEN type IN ('workflow.node.updated','workflow.gate.opened')
                    AND length(CAST(payload_json AS BLOB)) BETWEEN 1 AND 16384
                    AND json_valid(payload_json) THEN payload_json END AS body
            FROM workflow_events WHERE run_id=?1 AND seq BETWEEN 1 AND ?2
        )
        SELECT seq,type IN ('workflow.node.updated','workflow.gate.opened'),node_key,
            CASE WHEN json_type(body,'$.node_id')='integer' THEN json_extract(body,'$.node_id') END,
            CASE WHEN json_type(body,'$.flow_key')='text'
                AND length(CAST(json_extract(body,'$.flow_key') AS BLOB)) BETWEEN 1 AND 160
                THEN json_extract(body,'$.flow_key') END
        FROM identity ORDER BY seq"
    )?;
    let mut rows = stmt.query(params![scope.pid, scope.root_seq])?;
    let mut first = FirstGateIdentity::default();
    let mut expected = 1;
    while let Some(row) = rows.next()? {
        let seq: i64 = row.get(0)?;
        if seq != expected {
            return Ok(None);
        }
        expected += 1;
        if !row.get::<_, bool>(1)? {
            continue;
        }
        let (Some(node_key), Some(nid), Some(flow_key)) = (
            row.get::<_, Option<String>>(2)?, row.get::<_, Option<i64>>(3)?,
            row.get::<_, Option<String>>(4)?,
        ) else { return Ok(None) };
        if !workflow_gate::safe_ui_integer(nid) {
            return Ok(None);
        }
        first.ids.entry(nid).or_insert(seq);
        first.routes.entry((flow_key, node_key)).or_insert((nid, seq));
    }
    Ok((expected == scope.root_seq + 1).then_some(first))
}

fn same_flow_gate_proof(
    c: &Connection, s: &V, scope: TerminalGateScope, fid: i64, nid: i64,
    flow_key: &str, node_key: &str, first: &FirstGateIdentity, prior_abort: (i64,i64),
) -> Result<Option<i64>> {
    let opened = terminal_gate_sequence(c, scope, fid, nid, flow_key, node_key, TerminalGateLane::SameFlowFailed)?;
    let Some(opened) = opened else { return Ok(None) };
    if ![scope.pid, scope.sid, scope.root_seq, fid, nid].into_iter().all(workflow_gate::safe_ui_integer)
        || scope.root_seq > workflow_gate::TERMINAL_MAX_LAST_SEQ
        || !terminal_gate_revision(c, scope)?.is_some_and(|rev| s["run"]["plan_rev"] == rev)
        || !first.is_first(nid, flow_key, node_key, opened)
        || prior_abort.0 == nid || prior_abort.1 <= opened + 1
    {
        return Ok(None);
    }
    Ok(Some(opened))
}

// Use the stored revision, not the public snapshot's legacy NULL/zero -> 1 fallback.
fn terminal_gate_revision(c: &Connection, s: TerminalGateScope) -> Result<Option<i64>> {
    Ok(c.query_row(
        "SELECT plan_rev FROM workflow_runs WHERE id=?1 AND session_id=?2 AND last_seq=?3
         AND kind='program' AND parent_run_id IS NULL AND status='failed'
         AND typeof(plan_rev)='integer' AND plan_rev BETWEEN 1 AND ?4",
        params![s.pid,s.sid,s.root_seq,crate::sessions::MAX_UI_ID], |r| r.get(0),
    ).optional()?)
}

// This is a snapshot hint, not an admission, token or permission. The writer
// still repeats all proofs and owns the actual transition and delivery.
pub(crate) fn terminal_gate_actions(c: &Connection, s: &V, book: &SessionBook) -> Option<V> {
    let pid = s["run"]["id"].as_i64()?;
    let sid = s["run"]["session_id"].as_i64()?;
    let scope = terminal_gate_scope(s, pid, sid).ok()?;
    let ui_id = workflow_gate::safe_ui_integer;
    if ![pid, sid, scope.root_seq].into_iter().all(ui_id) {
        return None;
    }
    let life = terminal_gate_life(book, sid)?;
    // verify() bounds the graph to 32 flows and 128 nodes before probing any
    // targets. The proof reads this program and its own session only.
    terminal_gate_owner(c, s, scope).ok()?;
    let mut nodes = Vec::new();
    let mut first = None;
    for flow in list(&s["flows"]) {
        let Some(flow_key) = flow["run"]["package_key"].as_str().filter(|key| !key.is_empty()) else {
            continue;
        };
        let mut prior_abort = None;
        for node in list(&flow["nodes"]) {
            let Some(node_key) = node["key"].as_str().filter(|key| !key.is_empty()) else {
                continue;
            };
            if workflow_gate::Choice::Abort.require_terminal_abort(
                node["status"] == "waiting_human", actual_gate(node),
            ).is_err() {
                continue;
            }
            let Ok((fid, nid, lane)) = terminal_gate_target(s, flow_key, flow, node) else {
                continue;
            };
            if !ui_id(nid) {
                continue;
            }
            let opened = match lane {
                TerminalGateLane::OtherFlowFailed =>
                    terminal_gate_sequence(c, scope, fid, nid, flow_key, node_key, lane).ok()?,
                TerminalGateLane::SameFlowFailed => {
                    let Some(first) = first.get_or_insert_with(||
                        terminal_first_gate_identity(c, scope).ok().flatten()).as_ref() else { continue };
                    let Some(abort) = *prior_abort.get_or_insert_with(||
                        same_flow_prior_abort(c, scope, fid, flow_key).ok().flatten()) else { continue };
                    same_flow_gate_proof(c, s, scope, fid, nid, flow_key, node_key, first, abort).ok().flatten()
                }
            };
            if opened.is_some() {
                nodes.push(json!({"flow_key":flow_key,"node_key":node_key,"node_id":nid,"actions":["abort"]}));
            }
        }
    }
    if nodes.is_empty() || !terminal_gate_life(book, sid).is_some_and(|current| Arc::ptr_eq(&current, &life)) {
        return None;
    }
    let mut hint = json!({"program_id":pid,"session_id":sid,"last_seq":scope.root_seq,"nodes":nodes});
    if scope.root_seq <= workflow_gate::TERMINAL_MAX_LAST_SEQ
        && terminal_gate_revision(c, scope).ok().flatten().is_some_and(|rev| s["run"]["plan_rev"] == rev)
        && terminal_gate_life(book, sid).is_some_and(|current| Arc::ptr_eq(&current, &life)) {
        hint["abort_precondition"] = json!(workflow_gate::TERMINAL_IF_MATCH_V1);
    }
    Some(hint)
}

// A genuinely opened human gate may outlive the terminal program. The old
// cross-flow and the proven same-flow case allow abort, never advancement.
fn abort_failed_text_gate(
    c: &Connection, s: &V, request: &workflow_gate::Request, events: &mut Events,
    expected: Option<TerminalIfMatch>,
) -> Result<V> {
    let (flow_key, node_key) = request.target_keys();
    let (flow, node) = pair(s, flow_key, node_key)?;
    request.choice()?.require_terminal_abort(
        node["status"] == "waiting_human",
        actual_gate(node),
    )?;
    let (pid, sid) = (events.pid, events.sid);
    let scope = terminal_gate_scope(s, pid, sid)?;
    let (fid, nid, lane) = terminal_gate_target(s, flow_key, flow, node)?;
    if let Some(expected) = expected
        && !expected.matches(&s["run"], terminal_gate_revision(c, scope)?, nid)
    {
        return Err(snapshot_conflict());
    }
    terminal_gate_owner(c, s, scope)?;
    let original_seq = match lane {
        TerminalGateLane::OtherFlowFailed =>
            terminal_gate_sequence(c, scope, fid, nid, flow_key, node_key, lane)?,
        TerminalGateLane::SameFlowFailed => {
            let first = terminal_first_gate_identity(c, scope)?.ok_or_else(stale)?;
            let abort = same_flow_prior_abort(c, scope, fid, flow_key)?.ok_or_else(stale)?;
            same_flow_gate_proof(c, s, scope, fid, nid, flow_key, node_key, &first, abort)?
        }
    }.ok_or_else(stale)?;
    let now = now(c)?;
    let seq = events.node(c, flow, node, "failed")?;
    if c.execute(
        "UPDATE workflow_nodes SET status='failed',finished_at=?1,reason='你中止了这一步',
             conflict_json=NULL,error_json=?2,output_json=NULL,updated_seq=?3
         WHERE id=?4 AND run_id=?5 AND kind='gate' AND status='waiting_human' AND updated_seq=?6",
        params![now,json!({"message":"用户中止"}),seq,nid,fid,original_seq],
    )? != 1 {
        return Err(stale());
    }
    // Preserve the V80 cross-flow update. A same-flow failure is already
    // terminal and keeps both flow/root status and finish timestamps intact.
    if lane == TerminalGateLane::OtherFlowFailed
        && !list(&flow["nodes"]).iter().any(|n| id(n) != nid && n["status"] == "waiting_human")
        && c.execute(
            "UPDATE workflow_runs SET status='failed',finished_at=?1,updated_at=?1
             WHERE id=?2 AND parent_run_id=?3 AND session_id=?4 AND kind='flow' AND status='waiting_human'",
            params![now,fid,pid,sid],
        )? != 1
    {
        return Err(stale());
    }
    events.log(c, format!("闸门『{}』已中止", node_key), true)?;
    events.flush(c)?;
    workflows::snapshot(c, pid)
}
