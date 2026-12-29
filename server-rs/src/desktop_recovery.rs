//! plan-align23-1 仅在独占的桌面资料库启动时核对中断轮次，保留已有输出，不重试请求。
use crate::store::{Connection, Result, fail, now, params};
#[path="interrupted_tools.rs"]
mod interrupted_tools;

// The stamped profile includes ix_agents_session_turn. Keep this narrow index
// as the outer scan even on unanalysed profiles; starting with thread_id IS
// NULL instead would walk most historical messages on every launch.
// Match generation::create and its empty snapshot. Start with main agents;
// avoid decoding unrelated history. An unrecognised owner, another live turn,
// scheduled work or any evidence of other execution is outside this policy.
const ORPHANS: &str = r#"
SELECT s.id,t.id,a.id,EXISTS(
  SELECT 1 FROM audit_logs l WHERE l.session_id=s.id AND l.turn_id=t.id AND l.action='turn.cancel'
), EXISTS(
  SELECT 1 FROM audit_logs l WHERE l.session_id=s.id AND l.turn_id=t.id AND l.action='native.provider.send'
)
FROM agents a INDEXED BY ix_agents_session_turn
CROSS JOIN turns t ON t.id=a.turn_id AND t.session_id=a.session_id
CROSS JOIN sessions s ON s.id=t.session_id
CROSS JOIN projects p ON p.id=s.project_id
CROSS JOIN messages m ON m.id=t.user_message_id AND m.session_id=s.id AND m.turn_id=t.id
CROSS JOIN turn_snapshots b ON b.turn_id=t.id AND b.session_id=s.id AND b.user_message_id=m.id
WHERE a.status='running' AND a.kind='main' AND a.name='Main'
 AND a.parent_agent_id IS NULL AND a.workflow_node_id IS NULL AND a.checkpoint_json IS NULL
 AND t.status='running' AND t.inherited=0 AND t.plan_doc_path IS NULL AND t.plan_status IS NULL
 AND s.status='active' AND s.worktree_path IS NULL AND s.side_kind IS NULL AND s.side_parent_id IS NULL
 AND p.archived=0 AND p.is_worktree=0
 AND b.rolled_back=0 AND b.git_head IS NULL AND b.file_list='[]' AND b.new_files='[]'
 AND m.sender_type='user' AND m.sender_id IS NULL AND m.msg_type='text' AND m.deleted=0 AND m.thread_id IS NULL
 AND CASE WHEN json_valid(m.content) THEN
    json_type(m.content,'$.text')='text' AND json_type(m.content,'$.model_id')='integer'
    AND json_extract(m.content,'$.model_id')=a.model_id AND json_type(m.content,'$.scheduled_task_id') IS NULL
    ELSE 0 END
 AND NOT EXISTS(SELECT 1 FROM turns x WHERE x.session_id=s.id AND x.id>t.id)
 AND NOT EXISTS(SELECT 1 FROM turns x WHERE x.session_id=s.id AND x.status='running' AND x.id<>t.id)
 AND NOT EXISTS(SELECT 1 FROM agents x WHERE x.session_id=s.id AND x.turn_id=t.id AND x.id<>a.id)
 AND NOT EXISTS(SELECT 1 FROM tasks k WHERE k.session_id=s.id AND k.turn_id=t.id)
 AND NOT EXISTS(SELECT 1 FROM rollback_writes w WHERE w.session_id=s.id AND w.turn_id=t.id)
 AND NOT EXISTS(SELECT 1 FROM workflow_runs w WHERE w.session_id=s.id AND (w.origin_turn_id=t.id OR w.last_turn_id=t.id))
 AND NOT EXISTS(SELECT 1 FROM audit_logs l WHERE l.session_id=s.id AND l.turn_id=t.id
     AND l.action NOT IN ('turn.cancel','native.provider.send','native.provider.dispatch','native.usage.recorded','native.usage.pending'))
 AND NOT EXISTS(SELECT 1 FROM audit_logs l WHERE l.session_id=s.id AND l.turn_id=t.id
     AND l.action='native.provider.dispatch' AND NOT EXISTS(
       SELECT 1 FROM audit_logs m WHERE m.session_id=s.id AND m.turn_id=t.id AND m.action='native.provider.send'))
 AND NOT EXISTS(SELECT 1 FROM tool_calls tc WHERE tc.session_id=s.id AND (
   julianday(tc.created_at) IS NULL OR julianday(t.started_at) IS NULL OR julianday(tc.created_at)>=julianday(t.started_at)))
"#;

pub(super) fn settle(c: &Connection) -> Result<()> {
    if c.is_autocommit() {
        return Err(fail(500, "轮次清理须在事务内执行"));
    }
    crate::generation::meter::recover(c)?;
    interrupted_tools::settle(c)?;
    let rows = c
        .prepare(ORPHANS)?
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
    for (sid, tid, aid, cancelled, provider) in rows {
        let terminal = if cancelled {
            "cancelled"
        } else {
            "interrupted"
        };
        // plan-20261217-kernel：重启只核对本地收据，不连接供应商。取消优先，无法证明未发出时
        // 保留原用户消息并提示核对，不暗示可安全续跑。
        let summary = if !provider || cancelled {
            None
        } else if crate::provider_transport::before_dispatch(c, sid, tid)? {
            Some("供应商请求在发出前中断，未自动重发")
        } else {
            Some("供应商可能已收到请求，请先核对记录，未自动重发")
        };
        let n = c.execute(
            "UPDATE turns SET status=?,completed_at=?,summary=coalesce(?,summary)
            WHERE session_id=? AND id=? AND status='running'",
            params![terminal, now(c)?, summary, sid, tid],
        )?;
        let idle=c.execute("UPDATE agents SET status='idle' WHERE id=? AND session_id=? AND turn_id=? AND status='running'",[aid,sid,tid])?;
        let revision=c.execute("UPDATE sessions SET message_revision=message_revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?",[sid])?;
        if (n, idle, revision) != (1, 1, 1) {
            return Err(fail(409, "会话状态已变化，请重新启动"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;")
            .unwrap();
        for ddl in [crate::store::BASE, crate::store::INDEXES, crate::store::HOT] {
            c.execute_batch(ddl).unwrap();
        }
        c.execute_batch(r#"
         INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'synthetic','offline',0,0,0,0);
         INSERT INTO models(id,name,intelligence_level,source_type,is_active,is_multimodal,api_format)
            VALUES(1,'local',0,'offline',1,0,'offline');
         INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
            VALUES(2,1,'fixture','active',0,'read',0,'none',0);
         INSERT INTO turns(id,session_id,user_message_id,status,token_usage) VALUES(3,2,4,'running',0);
         INSERT INTO messages(id,session_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
            VALUES(4,2,3,'user','text','{"text":"fixture","model_id":1}',0,0);
         INSERT INTO agents(id,session_id,turn_id,kind,name,status,model_id) VALUES(5,2,3,'main','Main','running',1);
         INSERT INTO turn_snapshots(id,session_id,turn_id,user_message_id,file_list,new_files,rolled_back)
            VALUES(6,2,3,4,'[]','[]',0);
        "#).unwrap();
        c
    }

    fn start(c: &Connection) -> Result<()> {
        let t = c.unchecked_transaction()?;
        settle(&t)?;
        t.commit()?;
        Ok(())
    }

    #[test]
    fn stranded_tool_calls_and_known_writes_are_not_resubmitted(){
        for (cancel,reason) in [(false,"interrupted"),(true,"cancelled")]{
            let c=fixture();
            c.execute_batch(r#"INSERT INTO messages(id,session_id,turn_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
                VALUES(7,2,3,'agent',5,'tool_call','{"tool":"fs_write","call_key":"t3:s0:0:fs_write"}',0,0);
                INSERT INTO tool_calls(session_id,agent_id,call_key,tool_name,status)
                VALUES(2,5,'t3:s0:0:fs_write','fs_write','running'),(2,5,'unmatched','fs_write','running');
                INSERT INTO rollback_writes(session_id,turn_id,tool,path,binary,op,after_hash)
                VALUES(2,3,'fs_write','private.txt',0,'create','0123456789abcdef0123456789abcdef01234567');"#).unwrap();
            if cancel{c.execute("INSERT INTO audit_logs(session_id,turn_id,action) VALUES(2,3,'turn.cancel')",[]).unwrap();}
            start(&c).unwrap();
            let status=|s:&str|c.query_row(s,[],|r|r.get::<_,String>(0)).unwrap();
            assert_eq!(status("SELECT status FROM turns WHERE id=3"),reason);
            assert_eq!(status("SELECT status FROM agents WHERE id=5"),"idle");
            assert_eq!(status("SELECT status FROM tool_calls WHERE call_key='t3:s0:0:fs_write'"),reason);
            assert_eq!(status("SELECT status FROM tool_calls WHERE call_key='unmatched'"),"running");
            assert_eq!(status("SELECT path FROM rollback_writes"),"private.txt");
            assert_eq!(status("SELECT msg_type FROM messages WHERE id=7 AND NOT deleted"),"tool_call");
            let changes=c.total_changes();start(&c).unwrap();assert_eq!(changes,c.total_changes());
        }
    }
    #[test]
    fn other_owners_and_work_do_not_change() {
        let c = fixture();
        let skip=[
            "UPDATE projects SET archived=1",
            "UPDATE projects SET is_worktree=1",
            "UPDATE sessions SET status='archived'",
            "UPDATE sessions SET worktree_path='not-an-input'",
            "UPDATE sessions SET side_kind='bot'",
            "UPDATE messages SET content='not-json'",
            "UPDATE messages SET content=json_set(content,'$.model_id',9)",
            "UPDATE messages SET content=json_set(content,'$.scheduled_task_id',1)",
            "UPDATE messages SET thread_id=7",
            "UPDATE messages SET deleted=1",
            "UPDATE turns SET inherited=1",
            "UPDATE turns SET status='completed'",
            "UPDATE turns SET plan_doc_path='fixture.md'",
            "UPDATE turns SET plan_status='proposed'",
            "UPDATE agents SET name='Other'",
            "UPDATE agents SET kind='sub'",
            "UPDATE agents SET workflow_node_id=1",
            "UPDATE agents SET checkpoint_json='{}'",
            "UPDATE agents SET status='idle'",
            "UPDATE turn_snapshots SET rolled_back=1",
            "UPDATE turn_snapshots SET new_files='[1]'",
            "UPDATE turn_snapshots SET file_list='[1]'",
            "UPDATE turn_snapshots SET user_message_id=7",
            "INSERT INTO turns(id,session_id,status,token_usage) VALUES(1,2,'running',0)",
            "INSERT INTO turns(id,session_id,status,token_usage) VALUES(4,2,'completed',0)",
            "INSERT INTO agents(session_id,turn_id,kind,name,status) VALUES(2,3,'sub','another','running')",
            "INSERT INTO tasks(session_id,turn_id,kind,is_hidden,title,status,priority,token_usage)
                VALUES(2,3,'request',0,'plan','running',0,0)",
            "INSERT INTO rollback_writes(session_id,turn_id,tool,path,binary) VALUES(2,3,'test','fixture.txt',0)",
            "INSERT INTO tool_calls(session_id,call_key,tool_name,status) VALUES(2,'key','fixture','running')",
            "INSERT INTO audit_logs(session_id,turn_id,action) VALUES(2,3,'native.plan.start')",
            "INSERT INTO audit_logs(session_id,turn_id,action) VALUES(2,3,'native.provider.dispatch')",
            "INSERT INTO workflow_runs(session_id,kind,title,goal,rationale,status,resume_count,rework_total,
                token_used,token_budget,workspace,isolation,plan_rev,last_seq,origin_turn_id)
                VALUES(2,'program','title','goal','note','running',0,0,0,0,'offline','none',0,0,3)",
        ];
        for sql in skip {
            let tx = c.unchecked_transaction().unwrap();
            tx.execute_batch(sql).unwrap();
            let n = c.total_changes();
            settle(&tx).unwrap();
            assert_eq!(c.total_changes(), n, "{sql}");
        }
        assert!(settle(&c).is_err());
        let n = c.total_changes();
        start(&c).unwrap();
        assert_eq!(c.total_changes(), n + 3);
        start(&c).unwrap();
        assert_eq!(c.total_changes(), n + 3);
        println!("SKIPPED_SHAPES={}", skip.len());
    }

    #[test]
    fn cancellation_preserves_content_and_other_sessions() {
        let c = fixture();
        c.execute_batch(r#"
          INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
             VALUES(8,1,'another','active',0,'read',0,'none',0);
          INSERT INTO turns(id,session_id,status,token_usage) VALUES(9,8,'running',0);
          INSERT INTO audit_logs(session_id,turn_id,action) VALUES(2,3,'turn.cancel');
          INSERT INTO messages(id,session_id,turn_id,sender_type,sender_id,msg_type,content,token_usage,deleted)
            VALUES(7,2,3,'agent',5,'text','{"text":"部分输出"}',0,0);
        "#).unwrap();
        start(&c).unwrap();
        let text = |s: &str| c.query_row(s, [], |r| r.get::<_, String>(0)).unwrap();
        assert_eq!(text("SELECT status FROM turns WHERE id=3"), "cancelled");
        assert_eq!(text("SELECT status FROM turns WHERE id=9"), "running");
        assert_eq!(text("SELECT status FROM agents WHERE id=5"), "idle");
        assert_eq!(
            text("SELECT json_extract(content,'$.text') FROM messages WHERE id=7 AND deleted=0"),
            "部分输出"
        );
    }

    #[test]
    fn provider_recovery_never_replays_an_uncertain_delivery() {
        for (detail, event, safe) in [
            (r#"{"delivery":"admitted"}"#, "", true),
            (
                r#"{"delivery":"admitted"}"#,
                "native.provider.dispatch",
                false,
            ),
            (r#"{"delivery":"admitted"}"#, "turn.cancel", false),
            (r#"{"request":"legacy"}"#, "", false),
            ("{", "", false),
        ] {
            let c = fixture();
            c.execute(
                "INSERT INTO audit_logs(session_id,turn_id,action,detail)
                VALUES(2,3,'native.provider.send',?)",
                [detail],
            )
            .unwrap();
            if !event.is_empty() {
                c.execute(
                    "INSERT INTO audit_logs(session_id,turn_id,action) VALUES(2,3,?)",
                    [event],
                )
                .unwrap();
            }
            start(&c).unwrap();
            let (state, summary, agent, revision) = c
                .query_row(
                    "SELECT t.status, t.summary, a.status, s.message_revision FROM turns t
                JOIN agents a ON t.id=a.turn_id JOIN sessions s ON s.id=t.session_id WHERE t.id=3",
                    [],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    },
                )
                .unwrap();
            if event == "turn.cancel" {
                assert_eq!(state, "cancelled");
            } else {
                assert_eq!(state, "interrupted");
                assert!(summary.unwrap().contains(if safe {
                    "发出前"
                } else {
                    "可能已收到"
                }));
            }
            assert_eq!(agent, "idle");
            assert_eq!(revision, 1);
            assert_eq!(
                crate::provider_transport::before_dispatch(&c, 2, 3).unwrap(),
                safe
            );
            let n = c.total_changes();
            start(&c).unwrap();
            assert_eq!(c.total_changes(), n);
        }
    }

    #[test]
    fn failure_is_atomic() {
        let c = fixture();
        c.execute_batch(
            "CREATE TEMP TRIGGER test_fail BEFORE UPDATE ON sessions
           BEGIN SELECT RAISE(ABORT,'fixture failure'); END;",
        )
        .unwrap();
        assert!(start(&c).is_err());
        let unchanged = c
            .query_row(
                "SELECT t.status='running' AND a.status='running' AND s.message_revision=0
            FROM turns t JOIN agents a ON t.id=a.turn_id JOIN sessions s ON s.id=t.session_id",
                [],
                |r| r.get::<_, bool>(0),
            )
            .unwrap();
        assert!(unchanged);
    }

    #[test]
    fn ordinary_start_does_not_scan_history() {
        let c = fixture();
        c.execute_batch("UPDATE turns SET status='completed'; UPDATE agents SET status='idle';
          WITH RECURSIVE nums(n) AS (VALUES(11) UNION ALL SELECT n+1 FROM nums WHERE n<32778)
          INSERT INTO messages(id,session_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
          SELECT n,2,3,'user','text',json_object('text',hex(zeroblob(256)),'model_id',1),0,0 FROM nums;").unwrap();
        let plan = c
            .prepare(&format!("EXPLAIN QUERY PLAN {ORPHANS}"))
            .unwrap()
            .query_map([], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert!(
            plan.iter()
                .any(|s| s.contains("SEARCH m USING INTEGER PRIMARY KEY"))
        );
        let mut stmt = c.prepare(ORPHANS).unwrap();
        assert!(!stmt.exists([]).unwrap());
        let steps = stmt.get_status(rusqlite::StatementStatus::VmStep);
        assert!(steps < 200, "{steps} virtual instructions");
        println!(
            "RECOVERY_PLAN={} VM_STEPS={steps}",
            serde_json::to_string(&plan).unwrap()
        );
    }
}
