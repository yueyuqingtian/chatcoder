#[cfg(test)]
mod exact_cancel_tests {
    use super::*;
    use tokio::sync::oneshot::error::TryRecvError;

    fn setup() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE turns(id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, status TEXT NOT NULL, inherited INTEGER NOT NULL);
             CREATE TABLE audit_logs(session_id INTEGER, turn_id INTEGER, action TEXT, detail);
             INSERT INTO turns VALUES(1,10,'running',0),(2,10,'completed',0),(3,10,'running',1);",
        ).unwrap();
        c
    }

    fn audit_count(c: &Connection) -> i64 {
        c.query_row("SELECT count(*) FROM audit_logs", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn exact_cancel_does_not_record_missing_inactive_wrong_or_stale() {
        let mut c = setup();
        let jobs = crate::ws::Jobs::default();
        let _original = jobs.begin(10, 1);
        let stale = jobs.ticket(None, 1);
        jobs.finish(10, 1);
        let mut replacement = jobs.begin(10, 1);
        let _inactive = jobs.begin(10, 2);
        let mut inherited = jobs.begin(10, 3);
        let tx = c.transaction().unwrap();
        let missing = reserve_exact_cancel(&tx, &jobs, None, 9, "test", None, false).err().unwrap();
        assert_eq!(missing.0.as_u16(), 404);
        assert!(reserve_exact_cancel(&tx, &jobs, None, 2, "test", jobs.ticket(None, 2), false).unwrap().is_none());
        assert!(reserve_exact_cancel(&tx, &jobs, None, 3, "test", jobs.ticket(None, 3), false).unwrap().is_none());
        assert!(reserve_exact_cancel(&tx, &jobs, Some(10), 3, "ws", jobs.ticket(Some(10), 3), false).unwrap().is_none());
        assert!(reserve_exact_cancel(&tx, &jobs, Some(11), 1, "ws", jobs.ticket(None, 1), false).unwrap().is_none());
        assert!(reserve_exact_cancel(&tx, &jobs, None, 1, "test", None, false).unwrap().is_none());
        assert!(reserve_exact_cancel(&tx, &jobs, None, 1, "test", stale, false).unwrap().is_none());
        assert_eq!(audit_count(&tx), 0);
        tx.commit().unwrap();
        assert_eq!(replacement.try_recv(), Err(TryRecvError::Empty));
        assert_eq!(inherited.try_recv(), Err(TryRecvError::Empty));
    }

    #[test]
    fn http_unregistered_running_turn_records_only_legacy_intent() {
        let mut c = setup();
        let jobs = crate::ws::Jobs::default();
        let (ticket, absent) = jobs.capture_stop(None, 1);
        assert!(ticket.is_none() && absent);
        let tx = c.transaction().unwrap();
        assert!(reserve_exact_cancel(&tx, &jobs, Some(10), 1, "ws", None, absent).unwrap().is_none());
        assert!(reserve_exact_cancel(&tx, &jobs, None, 2, "test", None, absent).unwrap().is_none());
        assert!(reserve_exact_cancel(&tx, &jobs, None, 3, "test", None, absent).unwrap().is_none());
        assert_eq!(audit_count(&tx), 0);
        assert!(reserve_exact_cancel(&tx, &jobs, None, 1, "test", ticket, absent).unwrap().is_none());
        assert!(reserve_exact_cancel(&tx, &jobs, None, 1, "again", None, absent).unwrap().is_none());
        assert!(!crate::live_inputs::has_exact_cancel(&tx, 10, 1).unwrap());
        assert_eq!(audit_count(&tx), 1);
        let detail: String = tx.query_row("SELECT detail FROM audit_logs WHERE session_id=10 AND turn_id=1", [], |r| r.get(0)).unwrap();
        assert_eq!(serde_json::from_str::<V>(&detail).unwrap(), json!({"source":"test"}));
        tx.commit().unwrap();
    }

    #[test]
    fn http_legacy_fence_is_refused_for_any_registration_or_closed_initial_sender() {
        let mut c = setup();
        let jobs = crate::ws::Jobs::default();
        let (ticket, absent) = jobs.capture_stop(None, 1);
        assert!(ticket.is_none() && absent);
        drop(jobs.begin(10, 1)); // registration exists even after the receiver closes.
        let tx = c.transaction().unwrap();
        assert!(reserve_exact_cancel(&tx, &jobs, None, 1, "test", ticket, absent).unwrap().is_none());
        let (closed, initially_absent) = jobs.capture_stop(None, 1);
        assert!(closed.is_none() && !initially_absent);
        jobs.finish(10, 1);
        assert!(reserve_exact_cancel(&tx, &jobs, None, 1, "test", closed, initially_absent).unwrap().is_none());
        assert_eq!(audit_count(&tx), 0);
        tx.commit().unwrap();
    }

    #[test]
    fn exact_cancel_reuses_only_its_own_marker_and_signals_only_after_commit() {
        let mut c = setup();
        let jobs = crate::ws::Jobs::default();
        let mut rx = jobs.begin(10, 1);
        let tx = c.transaction().unwrap();
        tx.execute("INSERT INTO audit_logs VALUES(10,1,'turn.cancel',?1)", [r#"{"source":"pet"}"#]).unwrap();
        tx.execute("INSERT INTO audit_logs VALUES(10,1,'turn.cancel','{')", []).unwrap();
        let first = reserve_exact_cancel(&tx, &jobs, Some(10), 1, "ws", jobs.ticket(Some(10), 1), false)
            .unwrap().unwrap();
        let duplicate = reserve_exact_cancel(&tx, &jobs, None, 1, "test", jobs.ticket(None, 1), false)
            .unwrap().unwrap();
        assert!(crate::live_inputs::has_exact_cancel(&tx, 10, 1).unwrap());
        assert!(!crate::live_inputs::has_exact_cancel(&tx, 11, 1).unwrap());
        assert_eq!(audit_count(&tx), 3);
        assert_eq!(rx.try_recv(), Err(TryRecvError::Empty));
        tx.commit().unwrap();
        assert!(jobs.stop_exact(first));
        assert!(!jobs.stop_exact(duplicate));
        assert_eq!(rx.try_recv(), Ok(()));
    }

    fn one_pet_turn() -> Connection {
        let c = setup();
        c.execute("UPDATE turns SET status='completed' WHERE id=3", []).unwrap();
        c
    }

    #[test]
    fn pet_must_not_reacquire_a_numeric_key_after_ingress() {
        let mut c = one_pet_turn();
        let jobs = crate::ws::Jobs::default();
        let (absent, _) = jobs.capture_stop(Some(10), 1);
        let _first = jobs.begin(10, 1);
        let (first, _) = jobs.capture_stop(Some(10), 1);
        jobs.finish(10, 1);
        let mut newer = jobs.begin(10, 1);
        for ticket in [absent, first] {
            let tx = c.transaction().unwrap();
            let fault = reserve_pet_stop_exact(&tx, &jobs, 10, 1, ticket).err().unwrap();
            assert_eq!(fault.0.as_u16(), 409);
            assert_eq!(fault.1["message"], "该轮次已停止或不属于当前会话");
        }
        assert_eq!(audit_count(&c), 0);
        assert_eq!(newer.try_recv(), Err(TryRecvError::Empty));
    }

    #[test]
    fn pet_counts_inherited_running_rows_as_ambiguity_but_never_targets_one() {
        let mut c = setup();
        let jobs = crate::ws::Jobs::default();
        let _normal = jobs.begin(10, 1);
        let _inherited = jobs.begin(10, 3);
        {
            let tx = c.transaction().unwrap();
            let result = reserve_pet_stop_exact(&tx, &jobs, 10, 1, jobs.ticket(Some(10), 1));
            assert_eq!(result.err().unwrap().0.as_u16(), 409);
        }
        c.execute("UPDATE turns SET status='completed' WHERE id=1", []).unwrap();
        {
            let tx = c.transaction().unwrap();
            let result = reserve_pet_stop_exact(&tx, &jobs, 10, 3, jobs.ticket(Some(10), 3));
            assert_eq!(result.err().unwrap().0.as_u16(), 409);
        }
        assert_eq!(audit_count(&c), 0);
    }

    #[test]
    fn pet_receipt_retains_old_source_and_dedup_and_signal_follows_commit() {
        let mut c = one_pet_turn();
        let jobs = crate::ws::Jobs::default();
        let mut selected = jobs.begin(10, 1);
        let tx = c.transaction().unwrap();
        let ticket = reserve_pet_stop_exact(&tx, &jobs, 10, 1, jobs.ticket(Some(10), 1)).unwrap();
        let duplicate = reserve_pet_stop_exact(&tx, &jobs, 10, 1, jobs.ticket(Some(10), 1));
        assert_eq!(duplicate.err().unwrap().1["message"], "当前轮次已变化，请刷新后再停止");
        assert_eq!(selected.try_recv(), Err(TryRecvError::Empty));
        tx.commit().unwrap();
        let detail: String = c.query_row("SELECT detail FROM audit_logs WHERE turn_id=1 AND session_id=10 AND action='turn.cancel'", [], |r| r.get(0)).unwrap();
        assert_eq!(serde_json::from_str::<V>(&detail).unwrap(), json!({"source":"pet"}));
        assert!(!crate::live_inputs::has_exact_cancel(&c, 10, 1).unwrap());
        assert_eq!(audit_count(&c), 1);
        assert!(jobs.stop_exact(ticket));
        assert_eq!(selected.try_recv(), Ok(()));
    }

    #[test]
    fn pet_withdraws_the_audit_if_its_ticket_is_lost_during_the_writer() {
        use rusqlite::hooks::Action;
        let mut c = one_pet_turn();
        let jobs = crate::ws::Jobs::default();
        let _selected = jobs.begin(10, 1);
        let replacement = jobs.clone();
        c.update_hook(Some(move |action, db: &str, table: &str, _| {
            if action == Action::SQLITE_INSERT && db == "main" && table == "audit_logs" {
                replacement.finish(10, 1);
            }
        })).unwrap();
        let tx = c.transaction().unwrap();
        let result = reserve_pet_stop_exact(&tx, &jobs, 10, 1, jobs.ticket(Some(10), 1));
        assert_eq!(result.err().unwrap().0.as_u16(), 409);
        assert_eq!(audit_count(&tx), 1);
        tx.rollback().unwrap();
        assert_eq!(audit_count(&c), 0);
    }

    #[test]
    fn pet_committed_audit_is_not_delivery_to_a_postcommit_replacement() {
        let mut c = one_pet_turn();
        let jobs = crate::ws::Jobs::default();
        let _selected = jobs.begin(10, 1);
        let tx = c.transaction().unwrap();
        let ticket = reserve_pet_stop_exact(&tx, &jobs, 10, 1, jobs.ticket(Some(10), 1)).unwrap();
        tx.commit().unwrap();
        jobs.finish(10, 1);
        let mut newer = jobs.begin(10, 1);
        assert!(!jobs.stop_exact(ticket));
        assert_eq!(audit_count(&c), 1);
        assert_eq!(newer.try_recv(), Err(TryRecvError::Empty));
    }

}

