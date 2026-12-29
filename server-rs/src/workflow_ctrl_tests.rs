#[cfg(test)]
mod session_stop_tests {
    use super::*;

    #[test]
    fn explicit_local_409_continues_but_real_sqlite_409_halts() {
        use rusqlite::{Error, ffi};
        let mut t = SessionStopTally::default();
        t.record(Ok(StopItem::Local(program_changed())));
        assert!(!t.halted());
        t.record(Ok(StopItem::Done(true)));
        let sql = Fault::from(Error::SqliteFailure(ffi::Error::new(ffi::SQLITE_CONSTRAINT), None));
        assert_eq!(sql.0.as_u16(), 409);
        t.record(Err(sql));
        assert!(t.halted() && !t.snapshot_invalid());
        t.not_attempted(2);
        assert_eq!(t.neutral(), [3, 1, 0, 2, 2, 0, 0]);
        assert_eq!(t.first.unwrap().1["message"], "工作流状态已变化，请刷新后再试");
    }

    #[test]
    fn external_version_loss_stalls_remaining_snapshot_not_just_current_object() {
        let mut t = SessionStopTally::default();
        t.record(Ok(StopItem::SnapshotInvalid(program_changed())));
        assert!(t.halted() && t.snapshot_invalid());
        t.not_attempted(4);
        assert_eq!(t.neutral(), [1, 0, 0, 1, 4, 0, 0]);
        let mut unsupported = SessionStopTally::default();
        unsupported.record(Ok(StopItem::ProgramUnsupported(program_changed())));
        assert!(unsupported.halted() && !unsupported.snapshot_invalid());
    }
}

#[cfg(test)]
mod soft_archive_scope_tests {
    use super::*;

    fn fixture() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE sessions(id INTEGER PRIMARY KEY, status TEXT, project_id INTEGER, updated_at TEXT);
             CREATE TABLE projects(id INTEGER PRIMARY KEY, path TEXT);
             CREATE TABLE workflow_runs(
                 id INTEGER PRIMARY KEY, session_id INTEGER, kind TEXT, status TEXT, created_at TEXT,
                 started_at TEXT, resume_count INTEGER, plan_rev INTEGER, workspace TEXT, last_seq INTEGER,
                 parent_run_id INTEGER);
             CREATE TABLE agents(id INTEGER, session_id INTEGER, status TEXT, workflow_node_id INTEGER);
             CREATE TABLE workflow_nodes(id INTEGER, run_id INTEGER);
             INSERT INTO projects VALUES(4,'synthetic path, never read');
             INSERT INTO sessions VALUES(1,'active',4,NULL),(2,'active',4,NULL);
             INSERT INTO workflow_runs VALUES(10,1,'program','running','created','started',0,1,'',7,NULL);"
        ).unwrap();
        c
    }

    #[test]
    fn archive_reads_latest_same_generation_only_then_checks_scope_cursor() {
        let c = fixture();
        let watches = WorkflowStopWatches::default();
        let tx = c.unchecked_transaction().unwrap();
        let mut batch = mark_archived(&tx, 1, Some(watches.clone())).unwrap().unwrap().unwrap();
        tx.commit().unwrap();
        let target = batch.selected.pop().unwrap().unwrap().into_result().unwrap();
        let version = batch.writer_version;
        c.execute("UPDATE workflow_runs SET last_seq=8 WHERE id=10", []).unwrap();
        assert!(matches!(target.check(&c, 1, version, CapturedPause::SoftArchive, None).unwrap(), StopItem::Done(())));
        assert!(matches!(target.check(&c, 1, version, CapturedPause::SessionStop, None).unwrap(), StopItem::Local(_)));
        assert!(matches!(target.check(&c, 1, version, CapturedPause::SoftArchive, Some(7)).unwrap(), StopItem::Local(_)));
        assert!(matches!(target.check(&c, 1, version, CapturedPause::SoftArchive, Some(8)).unwrap(), StopItem::Done(())));
        c.execute("UPDATE sessions SET status='active' WHERE id=1", []).unwrap();
        assert!(matches!(target.check(&c, 1, version, CapturedPause::SoftArchive, None).unwrap(), StopItem::Local(_)));
        c.execute("UPDATE sessions SET status='archived' WHERE id=1", []).unwrap();
        c.execute("UPDATE workflow_runs SET resume_count=1 WHERE id=10", []).unwrap();
        assert!(matches!(target.check(&c, 1, version, CapturedPause::SoftArchive, None).unwrap(), StopItem::Local(_)));
        c.execute("UPDATE workflow_runs SET session_id=2 WHERE id=10", []).unwrap();
        let fault = target.check(&c, 1, version, CapturedPause::SoftArchive, None).unwrap().into_result().unwrap_err();
        assert_eq!(fault.0.as_u16(), 404);
    }

    #[test]
    fn a_new_capture_fault_can_leave_the_original_archive_commit_intact() {
        let c = fixture();
        let tx = c.unchecked_transaction().unwrap();
        let deferred = mark_archived(&tx, 1, None).unwrap();
        assert!(deferred.is_err());
        tx.commit().unwrap();
        let status: String = c.query_row("SELECT status FROM sessions WHERE id=1", [], |r| r.get(0)).unwrap();
        assert_eq!(status, "archived");
        let program: String = c.query_row("SELECT status FROM workflow_runs WHERE id=10", [], |r| r.get(0)).unwrap();
        assert_eq!(program, "running");
    }

    #[test]
    fn an_original_enumeration_error_does_not_commit_archive() {
        let c = fixture();
        c.execute("DROP TABLE workflow_runs", []).unwrap();
        {
            let tx = c.unchecked_transaction().unwrap();
            assert!(mark_archived(&tx, 1, None).is_err());
        }
        let status: String = c.query_row("SELECT status FROM sessions WHERE id=1", [], |r| r.get(0)).unwrap();
        assert_eq!(status, "active");
    }
}
