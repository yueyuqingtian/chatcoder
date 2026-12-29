//! Optional source-only V65 reservation ledger. Nothing in the application
//! installs this layout, issues the witness, invokes a writer, or consumes a
//! reservation. A reserved slot is never evidence of model delivery.
use super::{Case, HostRecord, Layout, WriterOwner, conflicted, denied, timestamp, trusted_write, unavailable};
use crate::store::*;
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::Transaction;

const DDL: &str = include_str!("../sql/schedule_authorization_slots_v1.sql");
const TABLE: &str = "scheduled_task_slot_reservations";
const RESERVED: &str = "native.schedule.slot_reserved";

fn layout(c: &Connection) -> Result<Layout> {
    let sql = c.query_row(
        "SELECT sql FROM main.sqlite_schema WHERE name=? AND type='table'",
        [TABLE], |r| r.get::<_, String>(0),
    ).optional()?;
    Ok(match sql {
        None => Layout::Absent,
        Some(s) if s.replace("\r\n", "\n") == DDL.trim().trim_end_matches(';') => Layout::Match,
        Some(_) => Layout::Invalid,
    })
}

fn canonical(due: DateTime<Utc>) -> Result<String> {
    // Fixed precision, four-digit year and Z. Offset/no-fraction variants
    // cannot bypass this append-only composite key.
    let text = due.to_rfc3339_opts(SecondsFormat::Nanos, true);
    if text.len() != 30 || timestamp(&text) != Some(due) {
        return Err(conflicted());
    }
    Ok(text)
}

enum History { Unavailable, EmptyInLayout, Occupied }
fn history(c: &Connection, task: i64, due: &str) -> Result<History> {
    if !matches!(layout(c)?, Layout::Match) { return Ok(History::Unavailable); }
    let occupied = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.scheduled_task_slot_reservations WHERE task_id=? AND due_utc=?)",
        params![task,due], |r| r.get::<_,bool>(0)
    )?;
    // A row is a permanent veto here, irrespective of the recorded project,
    // grant status, restart, task incarnation, deletion or delivery outcome.
    Ok(if occupied { History::Occupied } else { History::EmptyInLayout })
}

struct VerifiedNeverSent<'a> {
    // No production constructor. It must come from a distinct private host
    // decision that the current physical ledger is complete for this exact
    // current grant and that no previous send is possible. Empty history,
    // copied rows, legacy metadata, and a consent receipt cannot mint it.
    approval: &'a HostRecord,
    writer: &'a super::WriterWitness,
}
impl VerifiedNeverSent<'_> {
    fn matches(&self, owner: &WriterOwner<'_>, approval: &HostRecord) -> bool {
        // The references must name those actual borrowed live objects, not a
        // stringified address or a long-lived reusable capability.
        std::ptr::eq(self.approval, approval) && std::ptr::eq(self.writer, &owner.writer)
    }
}
fn no_replay() -> Fault { fail(409,"定时槽位已占用；不重新领取") }

fn stage_reservation(
    tx: &mut Transaction<'_>, owner: &WriterOwner<'_>, approval: &HostRecord,
    no_prior_delivery: Option<&VerifiedNeverSent<'_>>,
) -> Result<()> {
    stage_with_clock(tx,owner,approval,no_prior_delivery,Utc::now)
}

fn stage_with_clock(
    tx: &mut Transaction<'_>, owner: &WriterOwner<'_>, approval: &HostRecord,
    no_prior_delivery: Option<&VerifiedNeverSent<'_>>, clock: impl FnOnce()->DateTime<Utc>,
) -> Result<()> {
    trusted_write(tx,&owner.writer)?;
    if !matches!(layout(tx)?,Layout::Match) { return Err(unavailable()); }
    owner.check_holder(&approval.launch,&approval.grant.current,&approval.root)?;
    if approval.receipt==[0;32] || !no_prior_delivery.is_some_and(|p|p.matches(owner,approval)) {
        return Err(denied());
    }
    let cur=owner.current;
    let target=owner.target(tx)?;
    let now_utc=clock();
    let timing=super::super::Timing::from_row(&target,now_utc);
    let Some(slot)=timing.slot().filter(|slot| *slot==approval.grant.exact) else { return Err(conflicted()); };
    let scenario=match slot.case {
        Case::Normal=>"normal", Case::CatchUp=>"catch_up", _=>return Err(conflicted()),
    };
    let due=canonical(slot.due)?;
    // V48 holds the exact UTC value in AutoSi spelling. Match its real
    // writer output, not a weak equality against another parsed alias.
    let approved_due=slot.due.to_rfc3339_opts(SecondsFormat::AutoSi,true);
    let consent=tx.query_row(
        "SELECT a.recorded_at FROM main.scheduled_task_authorizations a
         JOIN main.sessions s ON s.id=a.session_id AND s.project_id=a.project_id
         WHERE a.task_id=?1 AND a.project_id=?2 AND a.session_id=?3 AND a.due_utc=?4 COLLATE BINARY
           AND a.receipt_id=?5 AND a.revoked_at IS NULL AND s.status='active'",
        params![cur.task,cur.project,cur.session,approved_due,approval.receipt.as_slice()],
        |r|r.get::<_,String>(0),
    ).optional()?;
    if consent.as_deref().and_then(timestamp).is_none() { return Err(denied()); }

    let claim_history=match history(tx,cur.task,&due)? {
        History::Occupied=>return Err(no_replay()),
        History::Unavailable=>return Err(unavailable()),
        History::EmptyInLayout=>super::super::ClaimHistory::KnownEmpty,
    };
    // A physically verified layout and private source proof are both needed
    // before providing the pure planner with KnownEmpty. The preview never can.
    if super::super::admission(timing,Some(cur),Some(&approval.grant),claim_history)
        != super::super::Gate::NeedsDurableClaim
    { return Err(denied()); }

    let mut save=tx.savepoint()?;
    save.set_drop_behavior(rusqlite::DropBehavior::Rollback);
    let recorded=canonical(now_utc)?;
    if save.execute(
        "INSERT INTO main.scheduled_task_slot_reservations
           (task_id,due_utc,project_id,session_id,receipt_id,scenario,reserved_at,layout_version)
         VALUES (?,?,?,?,?,?,?,1) ON CONFLICT DO NOTHING",
        params![cur.task,due,cur.project,cur.session,approval.receipt.as_slice(),scenario,recorded],
    )?!=1 { return Err(no_replay()); }
    let receipt:String=approval.receipt.iter().map(|b|format!("{b:02x}")).collect();
    if save.execute("INSERT INTO main.audit_logs(session_id,action,detail) VALUES(?,?,?)",
        params![cur.session,RESERVED,json!({"task_id":cur.task,"project_id":cur.project,
            "due_utc":due,"scenario":scenario,"receipt_id":receipt})]
    )?!=1 { return Err(conflicted()); }
    save.commit()?;
    Ok(()) // Only staged. The outer managed COMMIT alone makes both records durable.
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::{HostRevoke, WriterWitness,stage_record,stage_revoke, tests::{sample,eligible,clock,grant,count}};
    use super::super::super::{Case, Current, Slot};
    use crate::session_life::{SessionBook,EntityKey};
    use chrono::TimeDelta;
    use rusqlite::TransactionBehavior::Immediate;
    use std::sync::Arc;

    fn db(install:bool)->Connection {
        let c=sample(true);
        c.execute("UPDATE sessions SET status='active' WHERE id=3",[]).unwrap();
        if install {c.execute_batch(DDL).unwrap();}
        c
    }
    fn owner<'a>(book:&'a SessionBook,launch:&'a Arc<()>,current:&'a Current)->WriterOwner<'a> {
        WriterOwner{writer:WriterWitness::Synthetic,book,launch,current,root:r"C:\scope"}
    }
    fn reserve(
        tx:&mut Transaction<'_>,owner:&WriterOwner<'_>,approval:&HostRecord,now:DateTime<Utc>,
    )->Result<()> {
        let original=VerifiedNeverSent{approval,writer:&owner.writer};
        stage_with_clock(tx,owner,approval,Some(&original),||now)
    }

    #[test]
    fn reservation_and_audit_are_durable_only_after_their_outer_commit() {
        let mut c=db(true);
        let book=SessionBook::with_test_entities([EntityKey::Session(3)]);
        let current=eligible(&book);
        let launch=Arc::new(());
        let owner=owner(&book,&launch,&current);
        let approval=grant(&current,&launch,1);
        {
            let mut tx=c.transaction_with_behavior(Immediate).unwrap();
            stage_record(&mut tx,&owner,&approval,clock()).unwrap();
            tx.commit().unwrap();
        }
        {
            let mut tx=c.transaction_with_behavior(Immediate).unwrap();
            reserve(&mut tx,&owner,&approval,clock()).unwrap();
            assert_eq!(count(&tx,TABLE),1);
            assert!(reserve(&mut tx,&owner,&approval,clock()).is_err());
            assert_eq!(count(&tx,"audit_logs"),2);
            // Outer rollback despite a successful inner savepoint.
        }
        assert_eq!(count(&c,TABLE),0);
        assert_eq!(count(&c,"audit_logs"),1);
        {
            let mut tx=c.transaction_with_behavior(Immediate).unwrap();
            reserve(&mut tx,&owner,&approval,clock()).unwrap();
            tx.commit().unwrap();
        }
        assert!(matches!(history(&c,5,&canonical(clock()).unwrap()).unwrap(),History::Occupied));
        assert_eq!(count(&c,TABLE),1);
        let audit=c.query_row("SELECT detail FROM audit_logs WHERE action=?",[RESERVED],|r|r.get::<_,String>(0)).unwrap();
        let payload:V=serde_json::from_str(&audit).unwrap();
        assert_eq!(payload.as_object().unwrap().len(),5);
        assert_eq!(payload["scenario"],"normal");
        assert!(!audit.contains("secret fixture body"));
        assert_eq!(c.query_row("SELECT next_run_at FROM scheduled_tasks WHERE id=5",[],|r|r.get::<_,String>(0)).unwrap(),
            "2026-12-18T05:00:00Z");
    }

    #[test]
    fn no_unknown_delivery_or_legacy_copy_mints_a_reservation() {
        let mut c=db(true);
        let book=SessionBook::with_test_entities([EntityKey::Session(3)]);
        let current=eligible(&book);
        let launch=Arc::new(());
        let owner=owner(&book,&launch,&current);
        let approved=grant(&current,&launch,1);
        let copy_like=grant(&current,&launch,1);
        let floor=VerifiedNeverSent{approval:&approved,writer:&owner.writer};
        let mut tx=c.transaction_with_behavior(Immediate).unwrap();
        assert!(reserve(&mut tx,&owner,&approved,clock()).is_err()); // enabled without consent.
        stage_record(&mut tx,&owner,&approved,clock()).unwrap();
        assert!(stage_with_clock(&mut tx,&owner,&approved,None,clock).is_err()); // unknown delivery.
        assert!(stage_with_clock(&mut tx,&owner,&copy_like,Some(&floor),clock).is_err());
        let wrong_epoch=grant(&Current{task_revision:Arc::new(()),..current.clone()},&launch,1);
        assert!(reserve(&mut tx,&owner,&wrong_epoch,clock()).is_err());
        let wrong_clock_case=clock()+TimeDelta::seconds(301);
        tx.execute("UPDATE scheduled_tasks SET missed_policy='run_once' WHERE id=5",[]).unwrap();
        assert!(reserve(&mut tx,&owner,&approved,wrong_clock_case).is_err());
        tx.execute("UPDATE sessions SET status='archived' WHERE id=3",[]).unwrap();
        assert!(reserve(&mut tx,&owner,&approved,clock()).is_err());
        tx.execute("UPDATE sessions SET status='active' WHERE id=3",[]).unwrap();
        stage_revoke(&mut tx,&owner,HostRevoke{launch:launch.clone(),owner:current.clone(),
            root:r"C:\scope".to_owned(),seen:[1;32]}).unwrap();
        assert!(reserve(&mut tx,&owner,&approved,clock()).is_err());
        tx.commit().unwrap();
        assert_eq!(count(&c,TABLE),0);
    }

    #[test]
    fn catch_up_slot_does_not_reopen_on_task_id_reuse_or_an_offset_alias() {
        let mut c=db(true);
        let book=SessionBook::with_test_entities([EntityKey::Session(3)]);
        let current=eligible(&book);
        let launch=Arc::new(());
        let first_owner=owner(&book,&launch,&current);
        let mut first=grant(&current,&launch,1);
        let late=clock()+TimeDelta::seconds(301);
        first.grant.exact=Slot{due:clock(),case:Case::CatchUp};
        {
            let mut tx=c.transaction_with_behavior(Immediate).unwrap();
            tx.execute("UPDATE scheduled_tasks SET missed_policy='run_once' WHERE id=5",[]).unwrap();
            stage_record(&mut tx,&first_owner,&first,late).unwrap();
            reserve(&mut tx,&first_owner,&first,late).unwrap();
            tx.commit().unwrap();
        }
        c.execute("DELETE FROM scheduled_tasks WHERE id=5",[]).unwrap();
        assert_eq!(count(&c,TABLE),1);
        c.execute("INSERT INTO scheduled_tasks(id,session_id,name,cron,prompt,enabled,next_run_at,missed_policy)
          VALUES(5,3,'replacement','* * * * *','synthetic',1,'2026-12-18T06:00:00+01:00','skip')",[]).unwrap();
        let replacement=Current{task_revision:Arc::new(()),..current.clone()};
        let next_launch=Arc::new(());
        let replacement_owner=owner(&book,&next_launch,&replacement);
        let second=grant(&replacement,&next_launch,2);
        let mut tx=c.transaction_with_behavior(Immediate).unwrap();
        stage_record(&mut tx,&replacement_owner,&second,clock()).unwrap();
        assert_eq!(reserve(&mut tx,&replacement_owner,&second,clock()).unwrap_err().0,409);
        tx.commit().unwrap();
        assert_eq!(count(&c,TABLE),1);
        assert_eq!(c.query_row("SELECT scenario FROM scheduled_task_slot_reservations",[],|r|r.get::<_,String>(0)).unwrap(),"catch_up");
    }

    #[test]
    fn missing_wrong_layout_and_rejected_audit_leave_no_slot() {
        let mut c=db(false);
        let book=SessionBook::with_test_entities([EntityKey::Session(3)]);
        let current=eligible(&book);
        let launch=Arc::new(());
        let owner=owner(&book,&launch,&current);
        let approval=grant(&current,&launch,1);
        {
            let mut tx=c.transaction_with_behavior(Immediate).unwrap();
            stage_record(&mut tx,&owner,&approval,clock()).unwrap();
            assert!(reserve(&mut tx,&owner,&approval,clock()).is_err());
            tx.commit().unwrap();
        }
        c.execute_batch("CREATE TABLE scheduled_task_slot_reservations(task_id INTEGER PRIMARY KEY,due_utc TEXT);").unwrap();
        {
            let mut tx=c.transaction_with_behavior(Immediate).unwrap();
            assert!(reserve(&mut tx,&owner,&approval,clock()).is_err());
            tx.commit().unwrap();
        }
        assert_eq!(count(&c,TABLE),0);
        c.execute_batch("DROP TABLE scheduled_task_slot_reservations; DROP TABLE audit_logs;
            CREATE TABLE audit_logs(session_id INTEGER,action TEXT,detail TEXT,unavailable TEXT NOT NULL);").unwrap();
        c.execute_batch(DDL).unwrap();
        let mut tx=c.transaction_with_behavior(Immediate).unwrap();
        assert!(reserve(&mut tx,&owner,&approval,clock()).is_err());
        tx.commit().unwrap();
        assert_eq!(count(&c,TABLE),0);
        assert_eq!(count(&c,"audit_logs"),0);
    }
}
