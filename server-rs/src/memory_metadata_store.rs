//! SQLite adapter for manual memory. The host supplies its existing transaction.
use crate::{
    input::Input,
    kernel::{Group, SqlDomain},
    memory_metadata::{self as meta, Destination, Edit, Filter, Kind, Reader, Writer},
    store::*,
};

pub(crate) const PLUGIN: SqlDomain = SqlDomain {
    id: meta::ID,
    routes: meta::ROUTES,
    read: Some(read),
    write: Some(write),
    group: Group::Interactive,
    read_timeout_ms: None,
};

fn read(c: &Connection, i: &Input) -> Result {
    meta::read(&Sql(c), i)
}
fn write(c: &Connection, i: &Input) -> Result {
    meta::write(&Sql(c), i)
}

struct Sql<'a>(&'a Connection);

const LIST: &str = r#"SELECT id,session_id,turn_id,text,kind,usage_count,last_usage_at,generated_at,scope,project_id,candidate AS "candidate#bool",expires_at,superseded_by
 FROM memory_entries WHERE (?1 OR candidate IS 0)
 AND (?2 IS NULL OR session_id=?2) AND (?3 IS NULL OR scope=?3)
 AND (?4 IS NULL OR project_id=?4) AND (?5 IS NULL OR text LIKE '%'||?5||'%')
 ORDER BY usage_count DESC,generated_at DESC LIMIT 500"#;
// 条件写成 (?4 IS NULL OR project_id=?4) 会把小项目也变成整库热度顺序扫描。
// 只在原有索引可用时以覆盖索引作有界判定；全库列表、超大项目仍走原有热度索引。
// 同名旧索引可能只包含项目列，或顺序、排序规则不同；按当前事务的实际结构选择。
const PROJECT_INDEX: &str = r#"SELECT count(*) FROM pragma_index_list('memory_entries') AS idx
    JOIN pragma_index_xinfo(idx.name) AS x ON x."key"=1 AND x.seqno IN (0,1)
    WHERE idx.name='ix_memory_entries_project' AND idx.partial=0 AND x.coll='BINARY'
      AND ((x.seqno=0 AND x.name='project_id') OR (x.seqno=1 AND x.name='session_id'))
    HAVING count(*)=2"#;
const PROJECT_SIZE: &str = "SELECT 1 FROM memory_entries INDEXED BY ix_memory_entries_project
    WHERE project_id=?1 LIMIT 1 OFFSET 1023";
const PROJECT_SESSION_SIZE: &str =
    "SELECT 1 FROM memory_entries INDEXED BY ix_memory_entries_project
    WHERE project_id=?1 AND session_id=?2 LIMIT 1 OFFSET 1023";
const PROJECT_LIST: &str = r#"SELECT id,session_id,turn_id,text,kind,usage_count,last_usage_at,generated_at,scope,project_id,candidate AS "candidate#bool",expires_at,superseded_by
 FROM memory_entries WHERE (?1 OR candidate IS 0)
 AND (?2 IS NULL OR session_id=?2) AND (?3 IS NULL OR scope=?3)
 AND project_id=?4 AND (?5 IS NULL OR text LIKE '%'||?5||'%')
 ORDER BY usage_count DESC,generated_at DESC,id LIMIT 500"#;
const PROJECT_SESSION_LIST: &str = r#"SELECT id,session_id,turn_id,text,kind,usage_count,last_usage_at,generated_at,scope,project_id,candidate AS "candidate#bool",expires_at,superseded_by
 FROM memory_entries WHERE (?1 OR candidate IS 0)
 AND session_id=?2 AND (?3 IS NULL OR scope=?3)
 AND project_id=?4 AND (?5 IS NULL OR text LIKE '%'||?5||'%')
 ORDER BY usage_count DESC,generated_at DESC,id LIMIT 500"#;
fn plan(c: &Connection, project: Option<i64>, session: Option<i64>) -> Result<&'static str> {
    let Some(project) = project else {
        return Ok(LIST);
    };
    let probe_sql = if session.is_some() {
        PROJECT_SESSION_SIZE
    } else {
        PROJECT_SIZE
    };
    if !c.prepare_cached(PROJECT_INDEX)?.exists([])? {
        return Ok(LIST);
    }
    let mut probe = c.prepare_cached(probe_sql)?;
    let many = match session {
        Some(value) => probe.exists([project, value])?,
        None => probe.exists([project])?,
    };
    if many {
        return Ok(LIST);
    }
    Ok(if session.is_some() {
        PROJECT_SESSION_LIST
    } else {
        PROJECT_LIST
    })
}


impl Reader for Sql<'_> {
    fn list(&self, filter: Filter<'_>) -> Result {
        let Filter { include_candidate, session_id, scope, project_id, query } = filter;
        let c = self.0;
        Ok(V::Array(rows(
            c,
            plan(c, project_id, session_id)?,
            params![include_candidate, session_id, scope, project_id, query],
        )?))
    }
    fn counts(&self, include_candidate: bool) -> Result {
        // The legacy classifier counts every scope other than global/project as session, including NULL.
        single(
            rows(
                self.0,
                "SELECT count(*) AS [all],count(*) FILTER(WHERE scope='global') AS global,count(*) FILTER(WHERE scope='project') AS project,count(*) FILTER(WHERE scope IS NULL OR scope NOT IN ('project','global')) AS session FROM memory_entries WHERE ?1 OR candidate IS 0",
                [include_candidate],
            )?,
            "记忆不存在",
        )
    }
}

impl Writer for Sql<'_> {
    fn project_of_origin(&self, id: i64) -> Result<Option<i64>> {
        Ok(self.0.query_row(
            "SELECT s.project_id FROM memory_entries m JOIN sessions s ON m.session_id=s.id WHERE m.id=?",
            [id], |r| r.get::<_, Option<i64>>(0),
        ).optional()?.flatten())
    }

    fn edit(&self, id: i64, edit: Edit) -> Result<bool> {
        Ok(self.0.execute(
            "UPDATE memory_entries SET text=COALESCE(?1,text),kind=COALESCE(?2,kind),candidate=CASE WHEN ?1 IS NULL THEN candidate ELSE 0 END WHERE id=?3",
            params![edit.text, edit.kind.map(Kind::label), id],
        )? != 0)
    }

    fn move_to(&self, id: i64, destination: Destination) -> Result<bool> {
        let (scope, project) = match destination {
            Destination::Session => ("session", None),
            Destination::Global => ("global", None),
            Destination::Project(id) => ("project", Some(id)),
        };
        Ok(self.0.execute(
            "UPDATE memory_entries SET scope=?1,project_id=?2,candidate=0,expires_at=CASE WHEN ?1='session' THEN strftime('%Y-%m-%dT%H:%M:%f','now','+30 days')||'+00:00' ELSE NULL END WHERE id=?3",
            params![scope, project, id],
        )? != 0)
    }

    fn delete(&self, id: i64) -> Result<bool> {
        Ok(self.0.execute("DELETE FROM memory_entries WHERE id=?", [id])? != 0)
    }
}

// Keep the existing SQL-plan and behavior fixtures against the registered read adapter.
#[cfg(test)]
fn memory(c: &Connection, i: &Input) -> Result {
    read(c, i)
}

#[cfg(test)]
#[path = "memory_card_tests.rs"]
mod card_tests;

#[cfg(test)]
#[test]
fn historical_null_scope_counts_as_session_with_the_existing_candidate_filter() {
    let c = Connection::open_in_memory().unwrap();
    c.execute_batch("CREATE TABLE memory_entries(scope TEXT, candidate INTEGER);
        INSERT INTO memory_entries VALUES (NULL,0),(NULL,1),('session',0),('old',0),('project',0),('global',0);").unwrap();
    let repo = Sql(&c);
    assert_eq!(repo.counts(true).unwrap(), json!({"all":6,"global":1,"project":1,"session":4}));
    assert_eq!(repo.counts(false).unwrap(), json!({"all":5,"global":1,"project":1,"session":3}));
}
