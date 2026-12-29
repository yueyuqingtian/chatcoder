#[cfg(test)]
mod cold_program_scope_tests {
    use super::*;

    #[test]
    fn same_flow_gate_requires_a_prior_ordinary_sibling_abort() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(r#"
            CREATE TABLE workflow_nodes(id INTEGER PRIMARY KEY,run_id INTEGER,node_key TEXT,kind TEXT,
                status TEXT,updated_seq INTEGER,finished_at TEXT,reason TEXT,
                conflict_json TEXT,output_json TEXT,error_json TEXT,question TEXT);
            CREATE TABLE workflow_events(run_id INTEGER,seq INTEGER,type TEXT,node_key TEXT,
                payload_json TEXT,PRIMARY KEY(run_id,seq));
            INSERT INTO workflow_nodes VALUES(10,3,'A','gate','failed',5,'settled','你中止了这一步',
                NULL,NULL,'{"message":"用户中止"}','old question');
            INSERT INTO workflow_events VALUES
              (1,5,'workflow.node.updated','A','{"node_id":10,"flow_key":"flow","status":"waiting_human"}'),
              (1,6,'workflow.gate.opened','A','{"node_id":10,"flow_key":"flow","reason":"old question","options":["approve","abort"]}'),
              (1,11,'workflow.node.updated','A','{"node_id":10,"flow_key":"flow","status":"failed"}'),
              (1,12,'workflow.log.appended',NULL,'{"text":"闸门『A』已中止","level":"warn"}'),
              (1,13,'workflow.run.updated',NULL,'{"status":"failed","session_id":2}');
        "#).unwrap();
        let scope = TerminalGateScope { pid: 1, sid: 2, root_seq: 13 };
        assert_eq!(same_flow_prior_abort(&c, scope, 3, "flow").unwrap(), Some((10,11)));
        assert_eq!(same_flow_prior_abort(&c, scope, 4, "flow").unwrap(), None);
        assert_eq!(same_flow_prior_abort(&c, TerminalGateScope{ sid: 99, ..scope }, 3, "flow").unwrap(), None);
        c.execute("UPDATE workflow_events SET payload_json='invalid' WHERE seq=12", []).unwrap();
        assert_eq!(same_flow_prior_abort(&c, scope, 3, "flow").unwrap(), None);
    }

    #[test]
    fn terminal_same_flow_rejects_absent_or_reopened_legacy_identity() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(r#"
            CREATE TABLE workflow_events(run_id INTEGER,seq INTEGER,type TEXT,node_key TEXT,
                payload_json TEXT,PRIMARY KEY(run_id,seq));
            INSERT INTO workflow_events VALUES
              (1,1,'workflow.log.appended',NULL,'freeform is irrelevant'),
              (1,2,'workflow.node.updated','B','{"node_id":20,"flow_key":"flow","status":"waiting_human"}'),
              (1,3,'workflow.gate.opened','B','{"node_id":20,"flow_key":"flow","options":["approve","abort"]}'),
              (1,4,'workflow.node.updated','B','{"node_id":20,"flow_key":"flow","status":"failed"}'),
              (1,5,'workflow.node.updated','B','{"node_id":20,"flow_key":"flow","status":"waiting_human"}'),
              (1,6,'workflow.gate.opened','B','{"node_id":20,"flow_key":"flow","options":["approve","abort"]}');
        "#).unwrap();
        let scope = TerminalGateScope { pid: 1, sid: 2, root_seq: 6 };
        let first = terminal_first_gate_identity(&c, scope).unwrap().unwrap();
        assert!(first.is_first(20,"flow","B",2));
        assert!(!first.is_first(20,"flow","B",5));
        assert!(!first.is_first(21,"flow","B",5));
        assert!(!first.is_first(20,"other","B",5));
        assert!(terminal_first_gate_identity(&c, TerminalGateScope{ root_seq: 1001, ..scope }).unwrap().is_none());
        c.execute("DELETE FROM workflow_events WHERE seq=3", []).unwrap();
        assert!(terminal_first_gate_identity(&c, scope).unwrap().is_none());
    }

    #[test]
    fn root_receipt_never_carries_across_another_session() {
        let mut c = Connection::open_in_memory().unwrap();
        c.execute_batch("PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;").unwrap();
        for schema in [BASE, INDEXES, HOT] {
            c.execute_batch(schema).unwrap();
        }
        c.execute_batch(r#"
            INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
                VALUES(1,'active',0,'default',0,'none',0),(2,'active',0,'default',0,'none',0);
            INSERT INTO workflow_runs(id,session_id,parent_run_id,kind,title,goal,rationale,status,resume_count,rework_total,
                token_used,token_budget,workspace,isolation,plan_rev,last_seq,started_at) VALUES
            (11,1,NULL,'program','clean','','','running',0,0,0,0,'','shared',1,1,'fixture-start'),
            (12,1,NULL,'program','foreign-flow','','','running',0,0,0,0,'','shared',1,1,'fixture-start'),
            (13,1,NULL,'program','foreign-agent','','','running',0,0,0,0,'','shared',1,1,'fixture-start'),
            (21,1,11,'flow','clean','','','running',0,0,0,0,'','shared',1,0,NULL),
            (22,2,12,'flow','foreign-flow','','','running',0,0,0,0,'','shared',1,0,NULL),
            (23,1,13,'flow','foreign-agent','','','running',0,0,0,0,'','shared',1,0,NULL);
            INSERT INTO audit_logs(session_id,action,detail)
                SELECT session_id,'native.workflow.start',json_object('run_id',id,'started_at',started_at)
                FROM workflow_runs WHERE id IN (11,12,13);
            INSERT INTO workflow_nodes(id,run_id,node_key,title,kind,task,status,attempt_no,rework_round,token_used,updated_seq) VALUES
            (31,21,'ok','ok','explore','','queued',0,0,0,0),
            (32,22,'foreign','foreign','explore','','running',1,0,0,0),
            (33,23,'foreign-agent','foreign-agent','explore','','running',1,0,0,0),
            (34,21,'completed','completed','explore','','done',1,0,0,0);
            INSERT INTO agents(id,session_id,kind,name,status,workflow_node_id) VALUES
            (40,2,'sub','wrong scope','running',33),
            (41,2,'sub','historical','done',34);
        "#).unwrap();
        for _ in 0..2 {
            let tx = c.transaction().unwrap();
            recover_local(&tx).unwrap();
            tx.commit().unwrap();
        }
        let statuses = |sql: &str| -> Vec<String> {
            c.prepare(sql).unwrap().query_map([], |row| row.get(0)).unwrap()
                .collect::<rusqlite::Result<_>>().unwrap()
        };
        assert_eq!(statuses("SELECT status FROM workflow_runs ORDER BY id"),
                   ["paused","running","running","paused","running","running"]);
        assert_eq!(statuses("SELECT status FROM workflow_nodes ORDER BY id"),
                   ["interrupted","running","running","done"]);
        assert_eq!(statuses("SELECT status FROM agents ORDER BY id"),["running","done"]);
        assert_eq!(statuses("SELECT type FROM workflow_events ORDER BY id"), ["workflow.log.appended"]);
    }
}
