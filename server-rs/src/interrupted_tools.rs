//! plan-align23-1 启动时仅收敛能核对主轮、快照和工具归属的遗留记录。不打开工作区或重放调用。
use super::*;

pub(super) fn settle(c: &Connection) -> Result<()> {
    let mut statement=c.prepare(r#"SELECT t.session_id,t.id,a.id,
        EXISTS(SELECT 1 FROM audit_logs l WHERE l.session_id=t.session_id AND l.turn_id=t.id AND l.action='turn.cancel'),
        EXISTS(SELECT 1 FROM rollback_writes w WHERE w.session_id=t.session_id AND w.turn_id=t.id)
      FROM agents a INDEXED BY ix_agents_session_turn
      JOIN turns t ON t.id=a.turn_id AND t.session_id=a.session_id
      JOIN sessions s ON s.id=t.session_id JOIN projects p ON p.id=s.project_id
      JOIN messages m ON m.id=t.user_message_id AND m.turn_id=t.id AND m.session_id=s.id
      JOIN turn_snapshots b ON b.turn_id=t.id AND b.session_id=s.id AND b.user_message_id=m.id
      WHERE a.kind='main' AND a.name='Main' AND a.status='running' AND a.parent_agent_id IS NULL
        AND a.workflow_node_id IS NULL AND a.checkpoint_json IS NULL AND NOT b.rolled_back
        AND t.status='running' AND NOT t.inherited AND t.plan_status IS NULL AND t.plan_doc_path IS NULL
        AND s.status='active' AND NOT p.archived AND s.side_parent_id IS NULL AND s.side_kind IS NULL
        AND m.sender_type='user' AND m.msg_type='text' AND NOT m.deleted AND m.thread_id IS NULL
        AND CASE WHEN json_valid(m.content) THEN m.content->>'$.model_id'=a.model_id
           AND json_type(m.content,'$.scheduled_task_id') IS NULL ELSE 0 END
        AND NOT EXISTS(SELECT 1 FROM turns x WHERE x.session_id=s.id AND (x.id>t.id OR (x.status='running' AND x.id!=t.id)))
        AND NOT EXISTS(SELECT 1 FROM agents x WHERE x.session_id=s.id AND x.turn_id=t.id AND x.id!=a.id)
        AND NOT EXISTS(SELECT 1 FROM tasks k WHERE k.session_id=s.id AND k.turn_id=t.id AND k.kind NOT IN ('group','step'))
        AND NOT EXISTS(SELECT 1 FROM workflow_runs w WHERE w.session_id=s.id AND (w.origin_turn_id=t.id OR w.last_turn_id=t.id))
        AND NOT EXISTS(SELECT 1 FROM audit_logs l WHERE l.session_id=s.id AND l.turn_id=t.id AND l.action LIKE 'native.plan.%')
        AND (EXISTS(SELECT 1 FROM messages v WHERE v.session_id=s.id AND v.turn_id=t.id AND v.sender_type='agent'
            AND v.sender_id=a.id AND v.thread_id IS NULL AND NOT v.deleted AND v.msg_type='tool_call'
            AND CASE WHEN json_valid(v.content) THEN length(v.content->>'$.call_key')>0 AND length(v.content->>'$.tool')>0 ELSE 0 END)
         OR EXISTS(SELECT 1 FROM rollback_writes w WHERE w.session_id=s.id AND w.turn_id=t.id
             AND w.workflow_run_id IS NULL AND length(w.path)>0 AND w.op IN ('modify','create','delete')
             AND (length(w.before_hash)=40 OR length(w.after_hash)=40))
         OR EXISTS(SELECT 1 FROM tasks g WHERE g.session_id=s.id AND g.turn_id=t.id AND g.kind='group' AND g.title='任务清单'))
    "#)?;
    let known = statement
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, bool>(3)?,
                r.get::<_, bool>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(statement);
    for (sid, tid, aid, cancelled, writes) in known {
        let state = if cancelled {
            "cancelled"
        } else {
            "interrupted"
        };
        let summary = if writes {
            "上次退出时存在文件写入记录。请先核对改动，未重发模型请求或执行工具。"
        } else {
            "上次运行已中断，模型请求或工具可能已执行。请核对记录，未自动重试。"
        };
        let n = c.execute(
            "UPDATE turns SET status=?1,completed_at=?2,summary=coalesce(summary,?3)
            WHERE session_id=?4 AND id=?5 AND status='running'",
            params![state, now(c)?, summary, sid, tid],
        )?;
        let idle=c.execute("UPDATE agents SET status='idle' WHERE session_id=? AND id=? AND turn_id=? AND status='running'",[sid,aid,tid])?;
        c.execute("UPDATE tool_calls AS tc SET status=?1 WHERE tc.session_id=?2 AND tc.agent_id=?3 AND tc.status='running'
            AND EXISTS(SELECT 1 FROM messages m WHERE m.session_id=?2 AND m.turn_id=?4 AND m.sender_id=?3
              AND m.sender_type='agent' AND NOT m.deleted AND m.thread_id IS NULL AND m.msg_type='tool_call'
              AND CASE WHEN json_valid(m.content) THEN m.content->>'$.call_key'=tc.call_key AND m.content->>'$.tool'=tc.tool_name ELSE 0 END)",
            params![state,sid,aid,tid])?;
        let revision=c.execute("UPDATE sessions SET message_revision=message_revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?",[sid])?;
        if (n, idle, revision) != (1, 1, 1) {
            return Err(fail(409, "中断记录已变化，未收敛该轮次"));
        }
        c.execute("INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'native.recovery.interrupted',?)",
            params![sid,tid,serde_json::json!({"status":state,"requires_file_review":writes,"replayed":false})])?;
    }
    Ok(())
}
