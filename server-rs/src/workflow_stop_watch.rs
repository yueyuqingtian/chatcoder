//! Process-local workflow row incarnation evidence for the temporary session-stop snapshot.
use super::{Connection, Result, fail};
use rusqlite::hooks::Action;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak, atomic::{AtomicBool, Ordering}},
};

type RowKey=(&'static str,i64);
type Pending = HashMap<RowKey, Vec<Weak<AtomicBool>>>;

#[derive(Clone, Default)]
pub(crate) struct WorkflowStopWatches(Arc<Mutex<Pending>>);

pub(crate) struct WorkflowStopWatch {
    keys: Vec<RowKey>,
    invalid: Arc<AtomicBool>,
    pending: Weak<Mutex<Pending>>,
}

impl WorkflowStopWatches {
    pub(super) fn install(&self, writer: &mut Connection) -> rusqlite::Result<()> {
        let watches = self.clone();
        writer.update_hook(Some(move |action, database: &str, table: &str, id| {
            watches.observe_row(action, database, table, id);
        }))
    }

    // The future combined registration must not replace this watch with a
    // second update_hook. The default registration above is unmodified.
    #[cfg(test)]
    pub(super) fn install_with_projects(
        &self, writer: &mut Connection, projects: super::project_incarnation::ProjectGeneration,
    ) -> rusqlite::Result<()> {
        let watches = self.clone();
        writer.update_hook(Some(move |action, database: &str, table: &str, id| {
            projects.changed(action, database, table);
            watches.observe_row(action, database, table, id);
        }))
    }

    fn observe_row(&self, action: Action, database: &str, table: &str, id: i64) {
        if database == "main" && matches!(action, Action::SQLITE_INSERT | Action::SQLITE_DELETE) {
            let tracked=match table {
                "workflow_runs"=>"workflow_runs","workflow_nodes"=>"workflow_nodes",
                "sessions"=>"sessions","projects"=>"projects",_=>return,
            };
            // No hook SQL. A rolled-back replacement may conservatively
            // revoke; it can never reinstate a retired ticket.
            if let Ok(mut pending) = self.0.lock()
                && let Some(matches) = pending.remove(&(tracked,id))
            {
                for weak in matches {
                    if let Some(flag) = weak.upgrade() {
                        flag.store(true, Ordering::Release);
                    }
                }
            }
        }
    }
    pub(crate) fn attach(&self, id: i64) -> Result<WorkflowStopWatch> {
        self.watch(vec![("workflow_runs",id)])
    }
    // 在同一受管 writer 上为刚核到的关联行登记 incarnation。普通 metadata 更新不作废；
    // 删除或重新插入同一个 rowid 状态不可复活。外部 writer 另由 data_version 拒绝。
    pub(crate) fn attach_publication(&self,project:i64,session:i64,program:i64,flow:i64,source:i64,target:i64)
        -> Result<WorkflowStopWatch> {
        self.watch(vec![("projects",project),("sessions",session),("workflow_runs",program),
            ("workflow_runs",flow),("workflow_nodes",source),("workflow_nodes",target)])
    }
    fn watch(&self,mut keys:Vec<RowKey>)->Result<WorkflowStopWatch> {
        keys.sort_unstable();keys.dedup();
        let flag=Arc::new(AtomicBool::new(false));
        let mut marks=self.0.lock().map_err(|_| fail(500,"无法登记工作流记录代次"))?;
        for key in &keys {marks.entry(*key).or_default().push(Arc::downgrade(&flag));}
        Ok(WorkflowStopWatch{keys,invalid:flag,pending:Arc::downgrade(&self.0)})
    }
}

impl WorkflowStopWatch {
    pub(crate) fn current(&self) -> bool {
        self.pending.upgrade().is_some_and(|p| !p.is_poisoned())
            && !self.invalid.load(Ordering::Acquire)
    }
}

impl Drop for WorkflowStopWatch {
    fn drop(&mut self) {
        if let Some(refs) = self.pending.upgrade()
            && let Ok(mut pending) = refs.lock()
        {
            for key in &self.keys {
                if let Some(matches)=pending.get_mut(key) {
                    matches.retain(|weak| weak.as_ptr()!=Arc::as_ptr(&self.invalid));
                    if matches.is_empty(){pending.remove(key);}
                }
            }
        }
    }
}

// Require an affirmative id=rowid proof for legacy --writable shapes. For
// example INTEGER PRIMARY KEY DESC has its own pk index, unlike a rowid alias.
pub(crate) fn workflow_id_is_writer_rowid(c: &Connection) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_list('workflow_runs')
                        WHERE [schema]='main' AND name='workflow_runs' AND type='table' AND wr=0)
         AND (SELECT count(*) FROM pragma_table_xinfo('workflow_runs','main') WHERE pk>0)=1
         AND EXISTS(SELECT 1 FROM pragma_table_xinfo('workflow_runs','main')
                    WHERE name='id' AND pk=1 AND upper(trim(type))='INTEGER')
         AND NOT EXISTS(SELECT 1 FROM pragma_index_list('workflow_runs','main')
                        WHERE origin='pk')",
        [], |r| r.get(0),
    )?)
}

// Compare this value only between leases of the one App writer Connection.
// Externally committed concurrent writes invalidate the entire snapshot.
pub(crate) fn writer_data_version(c: &Connection) -> Result<i64> {
    Ok(c.query_row("PRAGMA main.data_version", [], |r| r.get(0))?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_recycle_revokes_old_watches_and_only_that_row() {
        let mut c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE workflow_runs(id INTEGER NOT NULL, PRIMARY KEY(id));
                         CREATE TABLE other(id INTEGER PRIMARY KEY);
                         INSERT INTO workflow_runs VALUES(1),(2)").unwrap();
        assert!(workflow_id_is_writer_rowid(&c).unwrap());
        let watches = WorkflowStopWatches::default();
        watches.install(&mut c).unwrap();
        let (one, other_one, two) = (watches.attach(1).unwrap(), watches.attach(1).unwrap(), watches.attach(2).unwrap());
        c.execute("INSERT INTO other VALUES(1)", []).unwrap();
        assert!(one.current() && other_one.current() && two.current());
        c.execute_batch("BEGIN; DELETE FROM workflow_runs WHERE id=1;
                         INSERT INTO workflow_runs VALUES(1); COMMIT").unwrap();
        assert!(!one.current() && !other_one.current() && two.current());
        let next = watches.attach(1).unwrap();
        drop(one);
        drop(other_one);
        assert!(next.current());
        drop(next);
        drop(two);
        assert!(watches.0.lock().unwrap().is_empty());
    }

    #[test]
    fn rowid_shape_and_external_version_are_distinct_evidence() {
        for shape in [
            "CREATE TABLE workflow_runs(id BIGINT PRIMARY KEY)",
            "CREATE TABLE workflow_runs(id INTEGER PRIMARY KEY DESC)",
            "CREATE TABLE workflow_runs(id INTEGER PRIMARY KEY) WITHOUT ROWID",
        ] {
            let c = Connection::open_in_memory().unwrap();
            c.execute(shape, []).unwrap();
            assert!(!workflow_id_is_writer_rowid(&c).unwrap());
        }
        let temp = tempfile::NamedTempFile::new().unwrap();
        let writer = Connection::open(temp.path()).unwrap();
        let foreign = Connection::open(temp.path()).unwrap();
        writer.execute("CREATE TABLE workflow_runs(id INTEGER PRIMARY KEY)", []).unwrap();
        let before = writer_data_version(&writer).unwrap();
        writer.execute("INSERT INTO workflow_runs VALUES(1)", []).unwrap();
        assert_eq!(writer_data_version(&writer).unwrap(), before);
        foreign.execute("INSERT INTO workflow_runs VALUES(2)", []).unwrap();
        assert_ne!(writer_data_version(&writer).unwrap(), before);
    }
}
