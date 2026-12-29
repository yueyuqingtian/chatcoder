//! Closed project incarnation proof. No production constructor or caller.
//! A project id or the identity of its physical directory is not a row birth.
use super::{Connection, Result, fail, params, writer_data_version};
use crate::room_relay_owner::WriterIdentity;
use rusqlite::{MAIN_DB, TransactionState, hooks::Action};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};

const MAX_SUMMARY_CANDIDATES: i64 = 2048;

#[derive(Clone)]
pub(super) struct ProjectGeneration(Arc<AtomicU64>);

impl ProjectGeneration {
    #[cfg(test)]
    fn new() -> Self {
        Self(Arc::new(AtomicU64::new(1)))
    }

    pub(super) fn changed(&self, action: Action, db: &str, table: &str) {
        if db == "main" && table == "projects"
            && matches!(action, Action::SQLITE_INSERT | Action::SQLITE_UPDATE | Action::SQLITE_DELETE)
        {
            // Whole-table invalidation captures the hidden REPLACE victim and
            // UPDATE of a rowid. A savepoint/rollback never restores a ticket.
            let _ = self.0.fetch_update(Ordering::AcqRel, Ordering::Acquire, |old| {
                (old != 0).then(|| old.checked_add(1).unwrap_or(0))
            });
        }
    }

    fn current(&self) -> u64 {
        self.0.load(Ordering::Acquire)
    }

    fn revoke(&self) {
        self.0.store(0, Ordering::Release);
    }
}

enum WriterWitness {
    // No production installer yet. A path, a read-only handle, or a flag
    // cannot construct this state.
    #[allow(dead_code)]
    Physical(WriterIdentity),
    #[cfg(test)]
    Synthetic,
}

#[derive(Clone)]
pub(crate) struct ArmedProjectObserver(Arc<ObservedWriter>);

struct ObservedWriter {
    witness: WriterWitness,
    sqlite_handle: usize,
    external_version: i64,
    generation: ProjectGeneration,
}

#[derive(Clone)]
pub(crate) struct BoundProject {
    owner: Arc<ObservedWriter>,
    generation: u64,
    id: i64,
    root_fingerprint: String,
}

impl BoundProject {
    pub(crate) fn matches(&self, id: i64, root_fingerprint: &str) -> bool {
        self.id == id && self.root_fingerprint == root_fingerprint
    }
}

fn sqlite_handle(c: &Connection) -> usize {
    // SAFETY: the borrowed connection is live. The handle is only compared,
    // not used as a pointer or offered outside the owning writer lane.
    unsafe { c.handle() as usize }
}

fn unavailable() -> super::Fault {
    fail(409, "项目绑定已失效，请重新选择")
}

impl ArmedProjectObserver {
    fn check(&self, c: &Connection, ticket: &BoundProject) -> Result<()> {
        if !Arc::ptr_eq(&self.0, &ticket.owner) || ticket.generation == 0
            || self.0.generation.current() != ticket.generation
        {
            return Err(unavailable());
        }
        let proof = || -> Result<bool> {
            if c.is_autocommit() || c.transaction_state(Some(MAIN_DB))? != TransactionState::Write
                || sqlite_handle(c) != self.0.sqlite_handle
            {
                return Ok(false);
            }
            let same_file = match &self.0.witness {
                WriterWitness::Physical(witness) => witness.matches_current(c),
                #[cfg(test)]
                WriterWitness::Synthetic => true,
            };
            Ok(same_file && writer_data_version(c)? == self.0.external_version)
        };
        if !matches!(proof(), Ok(true)) {
            // This external-writer diagnostic uses only this exact connection.
            // It is not protection against raw file interference or wraparound.
            self.0.generation.revoke();
            return Err(unavailable());
        }
        Ok(())
    }

    // The callback is deliberately not supplied by callers. This fixed SELECT
    // lane requires the original writer and an already bound physical project.
    pub(super) fn summary(
        &self, c: &Connection, ticket: &BoundProject, canonical: &str,
    ) -> Result<ProjectSessionSummary> {
        self.check(c, ticket)?;
        let result = project_session_summary(c, canonical, ticket.id);
        self.check(c, ticket)?;
        result
    }

    #[cfg(test)]
    fn synthetic(writer: &mut Connection) -> Result<Self> {
        use super::WorkflowStopWatches;
        use rusqlite::hooks::{AuthContext, Authorization};
        let generation = ProjectGeneration::new();
        let external_version = writer_data_version(writer)?;
        // Tests use the real combined hook and guarded authorizer. Production
        // never installs this authorizer or constructs an ArmedProjectObserver.
        writer.authorizer(Some(authorize_project_writer))?;
        if let Err(error) = WorkflowStopWatches::default().install_with_projects(writer, generation.clone()) {
            writer.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
            return Err(error.into());
        }
        Ok(Self(Arc::new(ObservedWriter {
            witness: WriterWitness::Synthetic,
            sqlite_handle: sqlite_handle(writer),
            external_version,
            generation,
        })))
    }

    #[cfg(test)]
    fn fixture_ticket(&self, id: i64, fingerprint: &str) -> BoundProject {
        BoundProject { owner: self.0.clone(), generation: self.0.generation.current(),
            id, root_fingerprint: fingerprint.to_owned() }
    }
}

#[cfg(test)]
fn authorize_project_writer(ctx: rusqlite::hooks::AuthContext<'_>) -> rusqlite::hooks::Authorization {
    use rusqlite::hooks::{AuthAction::*, Authorization::*};
    match ctx.action {
        Delete { table_name: "projects" } if ctx.database_name == Some("main") => Ignore,
        // SQLITE_IGNORE for DELETE disables truncate optimization but still
        // performs the statement row-by-row. Other domains are unchanged by
        // this test-only policy. Future activation must attest the catalog.
        Attach { .. } | Detach { .. } | AlterTable { .. }
        | CreateTable { .. } | DropTable { .. } | CreateTempTable { .. } | DropTempTable { .. }
        | CreateTrigger { .. } | DropTrigger { .. } | CreateTempTrigger { .. } | DropTempTrigger { .. }
        | CreateView { .. } | DropView { .. } | CreateTempView { .. } | DropTempView { .. }
        | CreateVtable { .. } | DropVtable { .. } | Unknown { .. }
        | Pragma { pragma_value: Some(_), .. } => Deny,
        _ => Allow,
    }
}

pub(crate) fn project(c:&Connection,root:&str)->Result<Option<i64>> {
    let mut q=c.prepare_cached("SELECT id FROM main.projects WHERE path=?1 COLLATE BINARY
        AND archived=0 AND is_worktree=0 AND parent_project_id IS NULL LIMIT 2")?;
    let mut rows=q.query([root])?;
    let first=rows.next()?.map(|r|r.get::<_,i64>(0)).transpose()?;
    let id=first.filter(|&n| (1..=crate::sessions::MAX_UI_ID).contains(&n));
    Ok(if rows.next()?.is_none(){id}else{None})
}

pub(crate) enum ProjectSessionSummary {
    Matched { project_id: i64, active: i64, archived: i64 },
    NotMatched,
    OverBudget,
}

fn count_project_main_sessions(c: &Connection, project_id: i64, status: &'static str) -> Result<Option<i64>> {
    // Cap indexed *candidates*, not only matches; otherwise a long run of
    // excluded forks/overrides could still scan an unbounded project history.
    // The row projection has a single synthetic boolean, no titles or bodies.
    let (candidates, count) = c.query_row(
        "SELECT count(*),coalesce(sum(is_main),0) FROM (
           SELECT CASE WHEN id BETWEEN 1 AND ?3 AND side_kind IS NULL
             AND fork_parent_id IS NULL AND fork_info IS NULL
             AND fork_snapshot IS NULL AND fork_request_id IS NULL
             AND coalesce(worktree_path,'')='' AND coalesce(workspace_root,'')=''
             THEN 1 ELSE 0 END AS is_main
           FROM main.sessions INDEXED BY ix_sessions_project_status
           WHERE project_id=?1 AND status=?2 AND side_parent_id IS NULL
           LIMIT ?4
         )",
        params![project_id,status,crate::sessions::MAX_UI_ID,MAX_SUMMARY_CANDIDATES+1],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
    )?;
    Ok((candidates <= MAX_SUMMARY_CANDIDATES).then_some(count))
}

fn project_session_summary(c: &Connection, canonical: &str, expected_project_id: i64) -> Result<ProjectSessionSummary> {
    let Some(project_id) = project(c, canonical)?.filter(|id| *id == expected_project_id) else {
        return Ok(ProjectSessionSummary::NotMatched);
    };
    let Some(active) = count_project_main_sessions(c,project_id,"active")? else {
        return Ok(ProjectSessionSummary::OverBudget);
    };
    let Some(archived) = count_project_main_sessions(c,project_id,"archived")? else {
        return Ok(ProjectSessionSummary::OverBudget);
    };
    Ok(ProjectSessionSummary::Matched {project_id,active,archived})
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::TransactionBehavior;

    fn fixture(c: &Connection) {
        c.execute_batch(r#"
            CREATE TABLE projects(id INTEGER PRIMARY KEY,path TEXT UNIQUE,archived INTEGER NOT NULL,
                is_worktree INTEGER NOT NULL,parent_project_id INTEGER);
            CREATE TABLE workflow_runs(id INTEGER PRIMARY KEY);
            CREATE TABLE sessions(id INTEGER PRIMARY KEY,project_id INTEGER,status TEXT,side_parent_id INTEGER,
                side_kind TEXT,fork_parent_id INTEGER,fork_info TEXT,fork_snapshot TEXT,fork_request_id TEXT,
                worktree_path TEXT,workspace_root TEXT);
            CREATE INDEX ix_sessions_project_status ON sessions(project_id,status);
            INSERT INTO projects VALUES(7,'root-a',0,0,NULL),(8,'root-b',0,0,NULL);
        "#).unwrap();
    }

    #[test]
    fn same_id_replacement_and_cross_id_replace_revoke_all_old_tickets() {
        let mut c = Connection::open_in_memory().unwrap();
        fixture(&c);
        let observer = ArmedProjectObserver::synthetic(&mut c).unwrap();
        let a = observer.fixture_ticket(7, "root-fingerprint-a");
        assert!(a.matches(7,"root-fingerprint-a"));
        assert!(!a.matches(7,"different"));
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
        assert!(matches!(observer.summary(&tx,&a,"root-a").unwrap(),
            ProjectSessionSummary::Matched {project_id:7,active:0,archived:0}));
        tx.commit().unwrap();
        c.execute_batch("DELETE FROM projects WHERE id=7;
            INSERT INTO projects VALUES(7,'root-a',0,0,NULL)").unwrap();
        let fresh = observer.fixture_ticket(7, "root-fingerprint-a");
        let other = observer.fixture_ticket(8, "root-fingerprint-b");
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
        assert!(observer.summary(&tx,&a,"root-a").is_err());
        assert!(matches!(observer.summary(&tx,&fresh,"root-a").unwrap(),
            ProjectSessionSummary::Matched {project_id:7,..}));
        tx.commit().unwrap();
        // REPLACE deletes two conflicting rows but the unreported victim 8
        // is covered because the visible INSERT revokes the whole generation.
        c.execute("INSERT OR REPLACE INTO projects VALUES(7,'root-b',0,0,NULL)", []).unwrap();
        assert_ne!(observer.0.generation.current(), other.generation);
    }

    #[test]
    fn fast_clear_and_rollback_revoke_without_resurrecting_an_old_stamp() {
        let mut c = Connection::open_in_memory().unwrap();
        fixture(&c);
        let observer = ArmedProjectObserver::synthetic(&mut c).unwrap();
        let old = observer.fixture_ticket(7, "root-fingerprint-a");
        c.execute_batch("SAVEPOINT s; UPDATE projects SET archived=1; ROLLBACK TO s; RELEASE s;").unwrap();
        assert_ne!(old.generation, observer.0.generation.current());
        let before = observer.0.generation.current();
        assert_eq!(c.execute("DELETE FROM projects", []).unwrap(), 2);
        assert_ne!(before, observer.0.generation.current());
        assert!(c.execute("CREATE TEMP TABLE projects(id INTEGER)", []).is_err());
        assert!(c.execute("DROP TABLE projects", []).is_err());
        observer.0.generation.0.store(u64::MAX, Ordering::Release);
        c.execute("INSERT INTO projects VALUES(7,'root-a',0,0,NULL)", []).unwrap();
        assert_eq!(observer.0.generation.current(),0);
        c.execute("UPDATE projects SET archived=1", []).unwrap();
        assert_eq!(observer.0.generation.current(),0);
    }

    #[test]
    fn ordinary_external_commit_destroys_even_a_still_physical_matching_ticket() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("fixture.sqlite3");
        let mut writer = Connection::open(&path).unwrap();
        fixture(&writer);
        let observer = ArmedProjectObserver::synthetic(&mut writer).unwrap();
        let old = observer.fixture_ticket(7, "root-fingerprint-a");
        let other = Connection::open(&path).unwrap();
        other.execute("UPDATE projects SET archived=1 WHERE id=8", []).unwrap();
        assert_eq!(observer.0.generation.current(),old.generation);
        let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
        assert!(observer.summary(&tx,&old,"root-a").is_err());
        assert_eq!(observer.0.generation.current(),0);
    }
}
