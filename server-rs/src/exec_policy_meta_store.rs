//! Host adapter for narrow policy metadata queries; kernel owns the SQLite transaction.
use crate::{
    exec_policy_meta::{self as meta, Fields, Reader, Writer},
    input::Input,
    kernel::{Group, HostPlugin, Registry, SqlDomain},
    store::*,
};

pub(crate) struct Policy;
pub(crate) const PLUGIN: Policy = Policy;
const SQL: SqlDomain = SqlDomain {
    id: "policy",
    routes: meta::ROUTES,
    read: Some(read),
    write: Some(write),
    group: Group::Interactive,
    read_timeout_ms: None,
};

impl HostPlugin for Policy {
    fn descriptor(&self) -> (&'static str, &'static [&'static str]) { SQL.descriptor() }
    fn register(&self, registry: &mut Registry) -> std::result::Result<(), String> {
        SQL.register(registry)?;
        // Both manifests belong to one staged install; a conflict in the last extension
        // cannot publish earlier ordinary routes. Keep PATCH outside the legacy manifest.
        SQL.register_routes(registry, meta::EXTENSIONS, true)
    }
}

fn read(c: &Connection, i: &Input) -> Result {
    meta::read(&Sql(c), i)
}
fn write(c: &Connection, i: &Input) -> Result {
    meta::write(&Sql(c), i)
}

struct Sql<'a>(&'a Connection);
const FIELDS: &str =
    "SELECT id,session_id,command_pattern,decision,justification,tool_name FROM exec_policy_rules";

impl Sql<'_> {
    fn row(&self, id: i64) -> Result {
        single(rows(self.0, &format!("{FIELDS} WHERE id=?"), [id])?, "规则不存在")
    }
}
impl Reader for Sql<'_> {
    fn rules(&self) -> Result {
        Ok(V::Array(rows(self.0, &format!("{FIELDS} ORDER BY id"), [])?))
    }
    fn tool_directory(&self) -> Result {
        crate::policy_catalog::catalog(self.0)
    }
}
impl Writer for Sql<'_> {
    fn create(&self, session: Option<i64>, f: Fields<'_>) -> Result {
        self.0.execute("INSERT INTO exec_policy_rules(session_id,command_pattern,decision,justification,tool_name) VALUES(?,?,?,?,?)",
            params![session,f.pattern,f.decision,f.justification,f.tool])?;
        self.row(self.0.last_insert_rowid())
    }
    fn replace(&self, id: i64, expected: &V, f: Fields<'_>) -> Result {
        // Fetch, compare the complete old row and update inside the same BEGIN IMMEDIATE.
        if &self.row(id)? != expected {
            return Err(fail(409, "规则已变更，请刷新后重新确认"));
        }
        let n=self.0.execute("UPDATE exec_policy_rules SET command_pattern=?,decision=?,justification=?,tool_name=? WHERE id=?",
            params![f.pattern,f.decision,f.justification,f.tool,id])?;
        if n!=1 {
            return Err(fail(409, "规则已变更，请刷新后重新确认"));
        }
        self.row(id)
    }
    fn delete(&self, id: i64) -> Result {
        // Keep the original by-id operation. This is not compare-and-delete.
        if self.0.execute("DELETE FROM exec_policy_rules WHERE id=?", [id])?==0 {
            return Err(fail(404, "规则不存在"));
        }
        Ok(json!({"ok":true}))
    }
}
