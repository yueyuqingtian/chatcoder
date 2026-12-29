//! V48 isolated consent bookkeeping. No route, startup, schema-copy, issuer, or scheduler calls this.
//! A persisted row is inert evidence. It cannot become a memory grant, start a task, or prove delivery.
#![allow(dead_code,reason="V48 has no production layout enablement or trusted issuer")]
use super::{Case,Current,Grant,Slot,Timing,timestamp};
use crate::{room_relay_owner::WriterIdentity,session_life::SessionBook,store::*};
use chrono::{DateTime,SecondsFormat,Utc};
use rusqlite::{MAIN_DB,Transaction,TransactionState};
use std::sync::Arc;

// This file is intentionally independent of BASE and of the accepted desktop catalog.
// The only code here that executes its DDL is the isolated test fixture.
const DDL:&str=include_str!("../sql/schedule_authorization_v1.sql");

#[path = "schedule_authorization_slot.rs"]
mod slot_reservation;
const TABLE:&str="scheduled_task_authorizations";
const RECORD:&str="native.schedule.consent.recorded";
const REVOKE:&str="native.schedule.consent.revoked";
const DESKTOP_APP_ID:i64=0x43435231;

#[derive(Copy,Clone,Debug,PartialEq,Eq)]
enum Evidence { Unavailable, Absent, HistoricalOnly, Revoked, Malformed }
enum Layout { Absent, Match, Invalid }
fn layout(c:&Connection)->Result<Layout> {
    let sql=c.query_row("SELECT sql FROM main.sqlite_schema WHERE name=? AND type='table'",
        [TABLE],|r|r.get::<_,String>(0)).optional()?;
    let Some(sql)=sql else {return Ok(Layout::Absent);};
    // PRAGMA fields alone do not authenticate CHECK or foreign-key actions.
    Ok(if sql.replace("\r\n","\n")==DDL.trim().trim_end_matches(';') {Layout::Match} else {Layout::Invalid})
}
fn unavailable()->Fault {fail(409,"定时授权旁证存储不可用")}
fn denied()->Fault {fail(403,"未获得当前定时任务的可信宿主操作授权")}
fn conflicted()->Fault {fail(409,"定时授权旁证已变化；未修改")}
enum WriterWitness {
    Physical(WriterIdentity),
    #[cfg(test)]
    Synthetic,
}
impl WriterWitness {
    fn matches(&self,c:&Connection)->bool {
        match self {
            Self::Physical(identity)=>identity.matches_current(c),
            #[cfg(test)]
            Self::Synthetic=>true,
        }
    }
}
fn trusted_write(c:&Connection,witness:&WriterWitness)->Result<()> {
    if c.is_autocommit() || c.transaction_state(Some(MAIN_DB))?!=TransactionState::Write
        || c.query_row("PRAGMA main.application_id",[],|r|r.get::<_,i64>(0))?!=DESKTOP_APP_ID
        || !witness.matches(c)
        || !c.query_row("PRAGMA foreign_keys",[],|r|r.get::<_,bool>(0))?
        || c.query_row("SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type IN ('trigger','view') OR upper(ltrim(sql)) LIKE 'CREATE VIRTUAL TABLE%')",[],
            |r|r.get::<_,bool>(0))?
    {return Err(denied());}
    if !matches!(layout(c)?,Layout::Match) {return Err(unavailable());}
    Ok(())
}

struct WriterOwner<'a> {
    // These witnesses have no production construction surface. When this layout is
    // explicitly adopted they must come from the verified app-owned writer/host only.
    writer:WriterWitness,
    book:&'a SessionBook,
    launch:&'a Arc<()>,
    current:&'a Current,
    root:&'a str,
}
struct HostRecord {
    launch:Arc<()>,
    grant:Grant,
    root:String,
    receipt:[u8;32],
}
struct HostRevoke {
    launch:Arc<()>,
    owner:Current,
    root:String,
    seen:[u8;32],
}
impl WriterOwner<'_> {
    fn check_holder(&self,host_launch:&Arc<()>,host_scope:&Current,host_root:&str)->Result<()> {
        if !Arc::ptr_eq(self.launch,host_launch)||!self.current.matches(host_scope)||
            self.root!=host_root||self.root.is_empty()||!self.book.tracked()
            || !self.book.get(crate::session_life::EntityKey::Session(self.current.session))
                .is_some_and(|found|Arc::ptr_eq(&found,&self.current.managed_life))
        {return Err(denied());}
        // Only a short phase admission. The owning writer lease serializes
        // retirement with this staging; never keep the Life mutex over SQL/COMMIT.
        self.current.managed_life.with_live(||()).ok_or_else(denied)
    }
    fn target(&self,c:&Connection)->Result<V> {
        let found=rows(c,"SELECT t.enabled,t.next_run_at,t.missed_policy
          FROM main.scheduled_tasks t JOIN main.sessions s ON s.id=t.session_id
          JOIN main.projects p ON p.id=s.project_id
          WHERE t.id=?1 AND s.id=?2 AND p.id=?3 AND p.path=?4 COLLATE BINARY
            AND p.archived=0 AND p.is_worktree=0 AND p.parent_project_id IS NULL
            AND s.status!='archived' AND s.side_parent_id IS NULL AND s.side_kind IS NULL
            AND s.fork_parent_id IS NULL AND coalesce(s.worktree_path,'')=''",
            params![self.current.task,self.current.session,self.current.project,self.root])?;
        found.into_iter().next().ok_or_else(denied)
    }
}
fn audit(c:&Connection,owner:&WriterOwner<'_>,action:&str,receipt:[u8;32])->Result<()> {
    let receipt:String=receipt.iter().map(|b|format!("{b:02x}")).collect();
    let cur=owner.current;
    if c.execute("INSERT INTO main.audit_logs(session_id,action,detail) VALUES(?,?,?)",
        params![cur.session,action,json!({"task_id":cur.task,"project_id":cur.project,"receipt_id":receipt})])?!=1
    {return Err(conflicted());}
    Ok(())
}

fn stage_record(tx:&mut Transaction<'_>,owner:&WriterOwner<'_>,approval:&HostRecord,now_utc:DateTime<Utc>)->Result<()> {
    trusted_write(tx,&owner.writer)?;
    owner.check_holder(&approval.launch,&approval.grant.current,&approval.root)?;
    if approval.receipt==[0;32] {return Err(denied());}
    let row=owner.target(tx)?;
    let slot=Timing::from_row(&row,now_utc).slot().filter(|actual| *actual==approval.grant.exact && actual.case!=Case::Skip).ok_or_else(conflicted)?;
    let Slot{due,..}=slot;
    let due_utc=due.to_rfc3339_opts(SecondsFormat::AutoSi,true);
    let cur=owner.current;
    let mut save=tx.savepoint()?;
    save.set_drop_behavior(rusqlite::DropBehavior::Rollback);
    let now=now(&save)?;
    if save.execute("INSERT INTO main.scheduled_task_authorizations(task_id,project_id,session_id,due_utc,receipt_id,recorded_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET
            due_utc=excluded.due_utc,receipt_id=excluded.receipt_id,recorded_at=excluded.recorded_at,revoked_at=NULL
        WHERE scheduled_task_authorizations.session_id IS excluded.session_id
          AND scheduled_task_authorizations.project_id IS excluded.project_id
          AND scheduled_task_authorizations.receipt_id IS NOT excluded.receipt_id
          AND scheduled_task_authorizations.revoked_at IS NOT NULL",
        params![cur.task,cur.project,cur.session,due_utc,approval.receipt.as_slice(),now])?!=1
    {return Err(conflicted());}
    audit(&save,owner,RECORD,approval.receipt)?;
    save.commit()?;
    Ok(()) // staged in the caller's outer transaction; not a persisted receipt unless that commits.
}

fn stage_revoke(tx:&mut Transaction<'_>,owner:&WriterOwner<'_>,revoke:HostRevoke)->Result<()> {
    trusted_write(tx,&owner.writer)?;
    owner.check_holder(&revoke.launch,&revoke.owner,&revoke.root)?;
    owner.target(tx)?;
    let cur=owner.current;
    let mut save=tx.savepoint()?;
    save.set_drop_behavior(rusqlite::DropBehavior::Rollback);
    if save.execute("UPDATE main.scheduled_task_authorizations SET revoked_at=? WHERE task_id=? AND project_id=?
        AND session_id=? AND receipt_id=? AND revoked_at IS NULL",
        params![now(&save)?,cur.task,cur.project,cur.session,revoke.seen.as_slice()])?!=1
    {return Err(conflicted());}
    audit(&save,owner,REVOKE,revoke.seen)?;
    save.commit()?;
    Ok(())
}

fn history(c:&Connection,task:i64,session:i64,project:i64)->Result<Evidence> {
    if !matches!(layout(c)?,Layout::Match) {return Ok(Evidence::Unavailable);}
    // No proof object can be serialized or recovered here. A copied active-looking
    // row is historical-only; no reopening/restart/preview path reinterprets it.
    let row=c.query_row("SELECT session_id,project_id,due_utc,receipt_id,recorded_at,revoked_at FROM main.scheduled_task_authorizations WHERE task_id=?",
        [task],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,
                      r.get::<_,Vec<u8>>(3)?,r.get::<_,String>(4)?,r.get::<_,Option<String>>(5)?))).optional();
    match row {
        Ok(None)=>Ok(Evidence::Absent),
        Ok(Some((sid,pid,due,receipt,recorded,revoked)))=>{
            if sid!=session||pid!=project||receipt.len()!=32||receipt.iter().all(|n|*n==0)
                || timestamp(&due).is_none()||timestamp(&recorded).is_none()||
                revoked.as_deref().is_some_and(|v|timestamp(v).is_none())
            {return Ok(Evidence::Malformed);}
            Ok(if revoked.is_some(){Evidence::Revoked}else{Evidence::HistoricalOnly})
        }
        Err(rusqlite::Error::InvalidColumnType(..))=>Ok(Evidence::Malformed),
        Err(e)=>Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_life::EntityKey;
    use rusqlite::TransactionBehavior::Immediate;

    pub(super) fn sample(with_layout:bool)->Connection {
        let c=Connection::open_in_memory().unwrap();
        c.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        c.pragma_update(None,"application_id",DESKTOP_APP_ID).unwrap();
        c.execute_batch(crate::store::BASE).unwrap();
        if with_layout {c.execute_batch(DDL).unwrap();}
        c.execute_batch(r#"INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
          VALUES(4,'main','C:\scope',0,0,0,0),(5,'else','C:\other',0,0,0,0);
          INSERT INTO sessions(id,project_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
          VALUES(3,4,'idle',0,'default',0,'none',0);
          INSERT INTO scheduled_tasks(id,session_id,name,cron,prompt,enabled,next_run_at,missed_policy)
          VALUES(5,3,'fixture','* * * * *','secret fixture body',1,'2026-12-18T05:00:00Z','skip');"#).unwrap();
        c
    }
    pub(super) fn eligible(book:&SessionBook)->Current {
        Current {task:5,project:4,session:3,managed_life:book.get(EntityKey::Session(3)).unwrap(),
            task_revision:Arc::new(()),active_main_scope:true}
    }
    pub(super) fn clock()->DateTime<Utc> {timestamp("2026-12-18T05:00:00Z").unwrap()}
    pub(super) fn grant(current:&Current,launch:&Arc<()>,n:u8)->HostRecord {
        HostRecord {launch:launch.clone(),receipt:[n;32],root:r"C:\scope".into(),
            grant:Grant {current:current.clone(),exact:Slot {due:clock(),case:super::super::Case::Normal}}}
    }
    pub(super) fn count(c:&Connection,table:&str)->i64 {
        c.query_row(&format!("SELECT count(*) FROM {table}"),[],|r|r.get(0)).unwrap()
    }
    #[test]
    fn stored_receipt_atomic_and_revoke_never_resumes_after_restart() {
        let mut c=sample(true);
        let book=SessionBook::with_test_entities([EntityKey::Session(3)]);
        let scope=eligible(&book);
        let launch=Arc::new(());
        let owner=WriterOwner {writer:WriterWitness::Synthetic,book:&book,launch:&launch,current:&scope,root:r"C:\scope"};
        {
            let mut tx=c.transaction_with_behavior(Immediate).unwrap();
            stage_record(&mut tx,&owner,&grant(&scope,&launch,1),clock()).unwrap();
            assert_eq!(history(&tx,5,3,4).unwrap(),Evidence::HistoricalOnly);
            // Deliberate rollback: neither bookkeeping row survives.
        }
        assert_eq!(history(&c,5,3,4).unwrap(),Evidence::Absent);
        assert_eq!(count(&c,"audit_logs"),0);
        {
            let mut tx=c.transaction_with_behavior(Immediate).unwrap();
            stage_record(&mut tx,&owner,&grant(&scope,&launch,1),clock()).unwrap();
            assert!(stage_record(&mut tx,&owner,&grant(&scope,&launch,2),clock()).is_err());
            tx.commit().unwrap();
        }
        // On reopen/copy the row's status is still only inert history.
        assert_eq!(history(&c,5,3,4).unwrap(),Evidence::HistoricalOnly);
        {
            let mut tx=c.transaction_with_behavior(Immediate).unwrap();
            let revoke=|seen|HostRevoke {launch:launch.clone(),owner:scope.clone(),root:r"C:\scope".into(),seen:[seen;32]};
            assert!(stage_revoke(&mut tx,&owner,revoke(2)).is_err());
            stage_revoke(&mut tx,&owner,revoke(1)).unwrap();
            tx.commit().unwrap();
        }
        assert_eq!(history(&c,5,3,4).unwrap(),Evidence::Revoked);
        assert_eq!(count(&c,"audit_logs"),2);
        c.execute("DELETE FROM scheduled_tasks WHERE id=5",[]).unwrap();
        assert_eq!(history(&c,5,3,4).unwrap(),Evidence::Absent);
        assert_eq!(count(&c,"audit_logs"),2); // separate minimal historical audit, not a grant.
    }

    #[test]
    fn no_layout_or_exact_live_scope_cannot_create_an_authorization_record() {
        let sid=EntityKey::Session(3);
        let book=SessionBook::with_test_entities([sid]);
        let other_book=SessionBook::with_test_entities([sid]);
        let scope=eligible(&book);
        let launch=Arc::new(());
        let owner=WriterOwner {writer:WriterWitness::Synthetic,book:&book,launch:&launch,current:&scope,root:r"C:\scope"};
        {
            let mut c=sample(false);
            let mut tx=c.transaction_with_behavior(Immediate).unwrap();
            assert_eq!(stage_record(&mut tx,&owner,&grant(&scope,&launch,1),clock()).unwrap_err().0,409);
            tx.commit().unwrap();
            assert_eq!(history(&c,5,3,4).unwrap(),Evidence::Unavailable);
            assert_eq!(count(&c,"audit_logs"),0);
        }
        let mut c=sample(true);
        let mut tx=c.transaction_with_behavior(Immediate).unwrap();
        let old_edit=Current {task_revision:Arc::new(()),..scope.clone()};
        let recycled=Current {managed_life:other_book.get(sid).unwrap(),..scope.clone()};
        assert!(stage_record(&mut tx,&owner,&grant(&old_edit,&launch,1),clock()).is_err());
        assert!(stage_record(&mut tx,&owner,&grant(&recycled,&launch,1),clock()).is_err());
        assert!(stage_record(&mut tx,&owner,&grant(&scope,&Arc::new(()),1),clock()).is_err());
        tx.execute("UPDATE sessions SET status='archived' WHERE id=3",[]).unwrap();
        assert!(stage_record(&mut tx,&owner,&grant(&scope,&launch,1),clock()).is_err());
        tx.commit().unwrap();
        assert_eq!(history(&c,5,3,4).unwrap(),Evidence::Absent);
        assert_eq!(count(&c,"audit_logs"),0);
    }

    #[test]
    fn failed_audit_rolls_back_the_savepoint_even_if_caller_commits_outer_write() {
        let mut c=sample(true);
        c.execute_batch("DROP TABLE audit_logs; CREATE TABLE audit_logs(session_id INTEGER,action TEXT,detail TEXT,unavailable TEXT NOT NULL);").unwrap();
        let sid=EntityKey::Session(3);
        let book=SessionBook::with_test_entities([sid]);
        let scope=eligible(&book);
        let launch=Arc::new(());
        let owner=WriterOwner {writer:WriterWitness::Synthetic,book:&book,launch:&launch,current:&scope,root:r"C:\scope"};
        let mut tx=c.transaction_with_behavior(Immediate).unwrap();
        assert!(stage_record(&mut tx,&owner,&grant(&scope,&launch,1),clock()).is_err());
        tx.commit().unwrap();
        assert_eq!(history(&c,5,3,4).unwrap(),Evidence::Absent);
        assert_eq!(count(&c,"audit_logs"),0);
    }
}
