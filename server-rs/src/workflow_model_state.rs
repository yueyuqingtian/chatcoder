//! plan-polish23：从 workflow_model.rs 拆出的节点运行归属、快照校验与断点检查模块，保持原行为不变。
use super::*;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct AttemptOwner {
    pub(super) aid: i64,
    pub(super) attempt: i64,
    pub(super) number: i64,
    pub(super) turn: Option<i64>,
}

pub(super) struct Task {
    pub(super) m: Option<Model>,
    pub(super) owner: AttemptOwner,
    pub(super) kind: String,
    pub(super) isolation: String,
    pub(super) flow_key: String,
    pub(super) project_root: Option<std::path::PathBuf>,
    pub(super) project_id: Option<i64>,
    pub(super) write_scope: Vec<String>,
    pub(super) commands: Vec<String>,
    pub(super) rework_to: Option<String>,
    pub(super) rework_round: i64,
    pub(super) max_rework: i64,
    pub(super) messages: Vec<V>,
    pub(super) last: i64,
    pub(super) calls: usize,
}

pub(super) fn one(changed: usize) -> Result<()> {
    if changed != 1 {
        return Err(stale());
    }
    Ok(())
}

pub(super) fn running_owner(c: &Connection, sid: i64, nid: i64) -> Result<AttemptOwner> {
    let mut stmt = c.prepare_cached(
        "SELECT a.id,x.id,x.attempt_no,a.turn_id
        FROM workflow_nodes n JOIN workflow_attempts x ON x.node_id=n.id
        JOIN agents a ON a.id=x.agent_id AND a.id=n.agent_id
        WHERE n.id=?1 AND n.status='running' AND n.kind IN ('explore','review','execute','implement','verify','check')
          AND x.status='running' AND x.attempt_no=n.attempt_no
          AND a.session_id=?2 AND a.workflow_node_id=n.id AND a.kind='sub'
          AND a.status='running'
          AND NOT EXISTS(SELECT 1 FROM workflow_attempts y
                         WHERE y.node_id=n.id AND y.status='running' AND y.id<>x.id)
          AND NOT EXISTS(SELECT 1 FROM agents z
                         WHERE z.workflow_node_id=n.id AND z.status='running' AND z.id<>a.id)
          AND (a.turn_id IS NULL OR EXISTS(SELECT 1 FROM turns t WHERE t.id=a.turn_id AND t.session_id=?2))
        LIMIT 2",
    )?;
    let mut rows = stmt.query(params![nid, sid])?;
    let row = rows.next()?.ok_or_else(stale)?;
    let result = AttemptOwner {
        aid: row.get(0)?,
        attempt: row.get(1)?,
        number: row.get(2)?,
        turn: row.get(3)?,
    };
    if rows.next()?.is_some() {
        return Err(stale());
    }
    Ok(result)
}

pub(super) fn require_owner(c: &Connection, key: Key, owner: AttemptOwner) -> Result<()> {
    if running_owner(c, key.sid, key.nid)? != owner {
        return Err(stale());
    }
    Ok(())
}

pub(crate) fn note_attempt(c: &Connection, sid: i64, nid: i64) -> Result<i64> {
    Ok(running_owner(c, sid, nid)?.attempt)
}

pub(super) fn check_no_running_actor(c: &Connection, nid: i64) -> Result<()> {
    if c.query_row(
        "SELECT EXISTS(SELECT 1 FROM workflow_attempts WHERE node_id=? AND status='running')
        OR EXISTS(SELECT 1 FROM agents WHERE workflow_node_id=? AND status='running')",
        [nid, nid],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(stale());
    }
    Ok(())
}

pub(super) fn verify_now(c: &Connection, snap: &V, key: Key, status: &str) -> Result<()> {
    verify(snap, false)?;
    if snap["run"]["id"] != key.pid
        || snap["run"]["status"] != "running"
        || snap["run"]["session_id"] != key.sid
        || !same_program_children(c, key.pid, key.sid)?
    {
        return Err(stale());
    }
    let (f, n) = current(snap, key)?;
    let seq = c.query_row(
        "SELECT updated_seq FROM workflow_nodes WHERE id=?",
        [key.nid],
        |r| r.get::<_, i64>(0),
    )?;
    if seq != key.seq
        || n["status"] != status
        || id(&f["run"]) != key.fid
        || !matches!(
            text(&n["kind"]),
            "explore" | "review" | "execute" | "implement" | "verify" | "check"
        )
    {
        return Err(stale());
    }
    Ok(())
}

pub(super) fn current(snap: &V, key: Key) -> Result<(&V, &V)> {
    let f = list(&snap["flows"])
        .iter()
        .find(|f| id(&f["run"]) == key.fid)
        .ok_or_else(stale)?;
    let n = list(&f["nodes"])
        .iter()
        .find(|n| id(n) == key.nid)
        .ok_or_else(stale)?;
    Ok((f, n))
}

pub(super) fn unknown_checkpoint() -> Fault {
    fail(
        409,
        "无法核实该步骤断点的会话归属或只读文本格式，未继续，也未自动从头执行",
    )
}

pub(crate) fn checkpoint_source(c: &Connection, sid: i64, nid: i64) -> Result<Option<i64>> {
    let prior = c
        .query_row(
            "SELECT x.id, x.status IN ('done','interrupted','failed','cancelled') AND
        EXISTS(SELECT 1 FROM agents a WHERE a.id=x.agent_id AND a.session_id=?2
           AND a.workflow_node_id=?1 AND a.kind='sub' AND a.subagent_mode IN ('readonly','workspace-write')
           AND (a.turn_id IS NULL OR EXISTS(SELECT 1 FROM turns t WHERE t.id=a.turn_id AND t.session_id=?2)))
        FROM workflow_attempts x WHERE x.node_id=?1 ORDER BY x.id DESC LIMIT 1",
            params![nid, sid],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()?;
    let Some((attempt, owned)) = prior else {
        return Ok(None);
    };
    // plan-fix24-11：begin() 会写入 seq=0 的 prompt 行，checkpoint 校验需放行 prompt/answer/note 文本记录。
    if !owned
        || c.query_row(
            "SELECT EXISTS(SELECT 1 FROM workflow_messages m WHERE m.attempt_id=?
        AND (m.kind IS NULL OR m.kind NOT IN ('prompt','answer','note') OR
             CASE WHEN json_valid(m.payload_json) THEN json_type(m.payload_json,'$.content') IS NOT 'text'
                  ELSE 1 END))",
            [attempt],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(unknown_checkpoint());
    }
    Ok(Some(attempt))
}
