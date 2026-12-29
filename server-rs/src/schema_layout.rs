//! 离线、仅针对已知表结构的累加式迁移。只采用构建时清单中的表名、列名和 DDL，
//! 不从输入库取 SQL 执行，不删除、重建、映射用户专有数据或推测账号布局。
use super::{Check, db};
use rusqlite::{Connection, params};
use std::collections::{BTreeMap, BTreeSet};

const TABLES: &str = include_str!("../sql/tables.sql");
const INDEXES: &str = include_str!("../sql/indexes.sql");
// 只创建全新空表。旧 config_profiles.is_active 没有会话归属，不可用作回填。
const COLLAB_TABLES:&[&str]=&["collaboration_teams","collaboration_role_defaults","collaboration_runs","collaboration_events","collaboration_handoffs","collaboration_commands"];
// plan-r0108-1：放宽老版本（v0.10.4–v0.10.7）逐步引入的可选功能表，升级时由内置 DDL 自动补建空表。
const OPTIONAL: &[&str] = &[
    "debug_settings",
    "browser_history",
    "browser_bookmarks",
    "session_profile_selections",
    "antigravity_auth",
    "trae_auth",
    "kiro_auth",
    "workbuddy_auth",
    "ta3_auth",
    "collaboration_accounts",
    "collaboration_account_secrets",
    "collaboration_roles",
    "collaboration_rooms",
    "collaboration_rounds",
    "subagent_profiles",
    "provider_credentials",
    "hook_configs",
    "workflow_templates",
    "scheduled_tasks",
    "desktop_recipes",
    "exec_policy_rules",
    "db_connections",
    "db_policies",
    "task_suggestions",
    "file_reviews",
];

const ADDITIVE: &[(&str, &str, &str)] = &[
    ("sessions", "fork_info", "JSON"),
    ("sessions", "fork_snapshot", "JSON"),
    ("sessions", "fork_request_id", "VARCHAR(80)"),
    ("turns", "inherited", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("sessions", "message_revision", "INTEGER DEFAULT 0 NOT NULL"),
    ("sessions", "pinned_at", "VARCHAR(40)"),
    ("sessions", "side_kind", "VARCHAR(8)"),
    ("sessions", "reasoning_effort", "VARCHAR(20)"),
    (
        "desktop_recipes",
        "scope",
        "VARCHAR(10) DEFAULT 'desktop' NOT NULL",
    ),
    ("projects", "is_worktree", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("projects", "parent_project_id", "BIGINT"),
    ("projects", "worktree_branch", "VARCHAR(200)"),
    ("projects", "icon", "VARCHAR(40)"),
    ("projects", "color", "VARCHAR(20)"),
    ("messages", "turn_id", "BIGINT"),
    ("messages", "deleted", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("workflow_nodes", "conflict_json", "JSON"),
    ("turns", "plan_doc_path", "VARCHAR(512)"),
    ("turns", "plan_status", "VARCHAR(20)"),
    ("sessions", "goal_text", "VARCHAR(2000)"),
    (
        "sessions",
        "goal_status",
        "VARCHAR(20) DEFAULT 'none' NOT NULL",
    ),
    ("sessions", "goal_turns_used", "INTEGER DEFAULT 0 NOT NULL"),
    ("sessions", "goal_created_at", "VARCHAR(40)"),
    ("workflow_tool_calls", "effect_json", "TEXT"),
    ("workflow_runs", "closed_reason", "VARCHAR(32)"),
    // plan-20261216-native-qa：仅收录 Python 历史声明与当前基表同类型、可空性一致、
    // 无外键及无认证/执行授权含义的列；非空列必须有明确历史默认值。
    ("sessions", "side_parent_id", "BIGINT"),
    ("sessions", "workspace_root", "VARCHAR(512)"),
    ("sessions", "knowledge_base_ids", "JSON"),
    ("sessions", "rules_doc", "VARCHAR(512)"),
    ("sessions", "rules_docs", "JSON"),
    ("sessions", "pinned", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("sessions", "fork_parent_id", "BIGINT"),
    ("sessions", "worktree_path", "VARCHAR(512)"),
    ("sessions", "last_usage_at", "VARCHAR(40)"),
    ("sessions", "shared_context", "JSON"),
    (
        "sessions",
        "title_source",
        "VARCHAR(10) DEFAULT 'auto' NOT NULL",
    ),
    ("artifacts", "git_baseline", "VARCHAR(64)"),
    ("artifacts", "files", "JSON"),
    ("tasks", "turn_id", "BIGINT"),
    ("tasks", "agent_id", "BIGINT"),
    ("tasks", "subsession_id", "BIGINT"),
    ("tasks", "note", "VARCHAR(500)"),
    ("tasks", "kind", "VARCHAR(16) DEFAULT 'request' NOT NULL"),
    ("tasks", "depends_on", "JSON"),
    ("tasks", "estimate", "INTEGER"),
    ("tasks", "is_hidden", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("tasks", "needs_review", "BOOLEAN DEFAULT 0 NOT NULL"),
    ("audit_logs", "turn_id", "BIGINT"),
    ("rollback_writes", "call_key", "VARCHAR(64)"),
    ("rollback_writes", "op", "VARCHAR(8)"),
    ("rollback_writes", "before_hash", "VARCHAR(40)"),
    ("rollback_writes", "after_hash", "VARCHAR(40)"),
    ("rollback_writes", "workflow_run_id", "BIGINT"),
    ("rollback_writes", "attempt_id", "BIGINT"),
    ("agents", "checkpoint_json", "JSON"),
    ("agents", "workflow_node_id", "BIGINT"),
    ("agents", "subagent_mode", "VARCHAR(20)"),
    ("agents", "subagent_role", "VARCHAR(20)"),
    ("agents", "subagent_profile_id", "BIGINT"),
    ("agents", "subagent_profile_name", "VARCHAR(60)"),
    ("usage_records", "gen_ms", "INTEGER"),
    ("scheduled_tasks", "last_status", "VARCHAR(16)"),
    ("scheduled_tasks", "last_error", "VARCHAR(300)"),
    ("memory_entries", "project_id", "BIGINT"),
    ("memory_entries", "expires_at", "VARCHAR(40)"),
    ("memory_entries", "superseded_by", "BIGINT"),
    ("memory_entries", "keywords", "TEXT"),
    (
        "collaboration_rooms",
        "pinned",
        "BOOLEAN DEFAULT 0 NOT NULL",
    ),
    ("collaboration_rooms", "roles_config", "JSON"),
    ("collaboration_rounds", "resources", "JSON"),
    ("collaboration_rounds", "plan", "JSON"),
    ("subagent_profiles", "reasoning_effort", "VARCHAR(20)"),
    ("subagent_profiles", "display_name", "VARCHAR(60)"),
    (
        "subagent_profiles",
        "revision",
        "INTEGER DEFAULT 0 NOT NULL",
    ),
];

#[derive(Default)]
pub(crate) struct Plan {
    pub(crate) columns: Vec<String>,
    pub(crate) tables: Vec<String>,
    pub(crate) indexes: Vec<String>,
    pub(crate) remove_revision_triggers: bool,
    pub(crate) legacy_fts: bool,
    pub(crate) legacy_plan_flag: bool,
    pub(crate) legacy_columns: bool,
}
impl Plan {
    pub(crate) fn needed(&self) -> bool {
        self.remove_revision_triggers || self.legacy_fts || self.legacy_plan_flag
            || self.legacy_columns
            || !self.columns.is_empty() || !self.tables.is_empty() || !self.indexes.is_empty()
    }
    fn column(&mut self, table: &str, name: &str) -> Check<()> {
        if !ADDITIVE.iter().any(|(t, c, _)| *t == table && *c == name) {
            return Err("unsupported_missing_column");
        }
        self.columns.push(format!("{table}.{name}"));
        Ok(())
    }
    pub(crate) fn apply(&self, c: &mut Connection) -> Check<()> {
        let tx = db(c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate))?;
        // plan-align23-1 只处理经核对的暂存副本。Rust 原生写入已维护修订号，旧触发器会重复计数。
        if revision_triggers(&tx)? != self.remove_revision_triggers {
            return Err("staging_trigger_mismatch");
        }
        if self.remove_revision_triggers {
            db(tx.execute_batch("DROP TRIGGER main.messages_revision_update;
                                  DROP TRIGGER main.messages_revision_delete;"))?;
        }
        if self.legacy_fts{
            if !known_memory_index(&tx)?{return Err("staging_index_mismatch");}
            // 只删除副本上可重建的倒排索引。原文、关键词、范围和替代关系均在 memory_entries。
            db(tx.execute_batch("DROP TABLE main.memory_fts;DROP TABLE IF EXISTS main.memory_fts_meta;"))?;
        }
        if self.legacy_plan_flag{
            db(tx.execute_batch("ALTER TABLE main.sessions DROP COLUMN plan_restore_after_turn;"))?;
        }
        for t in &self.tables {
            let prefix = format!("CREATE TABLE {t} ");
            let ddl = TABLES
                .lines()
                .find(|line| line.starts_with(&prefix))
                .ok_or("unrecognized_catalog")?;
            db(tx.execute_batch(ddl))?;
        }
        for &(table, name, kind) in ADDITIVE {
            if self.columns.contains(&format!("{table}.{name}")) {
                db(tx.execute_batch(&format!(
                    r#"ALTER TABLE "{table}" ADD COLUMN "{name}" {kind};"#
                )))?;
            }
        }
        if !self.indexes.is_empty() {
            db(tx.execute_batch(INDEXES))?;
        }
        let post = inspect(&tx)?;
        let only_legacy_columns = post.legacy_columns
            && !post.remove_revision_triggers
            && !post.legacy_fts
            && !post.legacy_plan_flag
            && post.columns.is_empty()
            && post.tables.is_empty()
            && post.indexes.is_empty();
        if post.needed() && !(self.legacy_columns && only_legacy_columns) {
            return Err("unexpected_post_migration_schema");
        }
        if !only_legacy_columns {
            healthy(&tx)?;
        }
        db(tx.commit())?;
        // plan-align23-1 老版 ORM 与本机模板即使列相等，建表文本和附加索引也不同。
        // 仅在已隔离的升级副本中按受信模板重新物化，桌面入口仍严格比对指纹。
        if self.remove_revision_triggers || self.legacy_fts || self.legacy_plan_flag || self.legacy_columns || self.tables.iter().any(|s|s=="debug_settings"){
            super::profile_projection::canonicalize(c)?;
        }
        Ok(())
    }
}
fn strings(c: &Connection, sql: &str) -> Check<BTreeSet<String>> {
    let mut stmt = db(c.prepare(sql))?;
    let cursor = db(stmt.query_map([], |r| r.get::<_, String>(0)))?;
    db(cursor.collect())
}
#[derive(PartialEq, Eq)]
struct Field {
    kind: String,
    required: bool,
    pk: i64,
    hidden: i64,
    default: Option<String>,
}
fn fields(c: &Connection, table: &str) -> Check<BTreeMap<String, Field>> {
    let mut stmt = db(
        c.prepare("SELECT name,type,\"notnull\",pk,hidden,dflt_value FROM pragma_table_xinfo(?1)")
    )?;
    let cursor = db(stmt.query_map([table], |r| {
        Ok((
            r.get::<_, String>(0)?,
            Field {
                kind: r.get::<_, String>(1)?.trim().to_ascii_uppercase(),
                required: r.get(2)?,
                pk: r.get(3)?,
                hidden: r.get(4)?,
                default: r.get(5)?,
            },
        ))
    }))?;
    db(cursor.collect())
}
fn signature(c: &Connection, sql: &str, name: &str) -> Check<BTreeSet<String>> {
    let mut stmt = db(c.prepare(sql))?;
    let cursor = db(stmt.query_map(params![name], |r| r.get::<_, String>(0)))?;
    db(cursor.collect())
}
fn constraints(c: &Connection, table: &str) -> Check<BTreeSet<String>> {
    let mut result = signature(
        c,
        r#"SELECT json_array('fk',seq,"table","from","to",on_update,on_delete,match) FROM pragma_foreign_key_list(?1)"#,
        table,
    )?;
    let unique = signature(
        c,
        "SELECT name FROM pragma_index_list(?1) WHERE origin='u'",
        table,
    )?;
    for idx in unique {
        let parts = signature(
            c,
            r#"SELECT json_array(seqno,name,desc,coll) FROM pragma_index_xinfo(?1) WHERE key=1"#,
            &idx,
        )?;
        result.insert(format!("unique:{parts:?}"));
    }
    Ok(result)
}
fn compare_table(c: &Connection, base: &Connection, table: &str, plan: &mut Plan) -> Check<()> {
    // ROWID 表的 INTEGER PRIMARY KEY 在 NULL 时会自动编号，不符合显式会话选择。
    if table == "session_profile_selections"
        && !db(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_list(?1) WHERE schema='main' AND wr=1 AND strict=0)",
            [table],
            |r| r.get::<_, bool>(0),
        ))?
    {
        return Err("incompatible_table_constraints");
    }
    let mut actual = fields(c, table)?;
    for (name, field) in fields(base, table)? {
        let Some(found) = actual.remove(&name) else {
            plan.column(table, &name)?;
            continue;
        };
        // 兼容旧表时不猜测执行权限、确认或启用状态默认值；仅收录历史 Python 迁移的 'default' 声明且要求全表已回填。
        if matches!(
            name.as_str(),
            "permission_mode" | "approval_mode" | "plan_confirmed" | "decision" | "is_active"
        ) && field.default != found.default
        {
            let legacy_perm_default = table == "sessions"
                && name == "permission_mode"
                && field.default.is_none()
                && found.default.as_deref() == Some("'default'")
                && !db(c.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sessions WHERE permission_mode IN ('default','accept_edits'))",
                    [],
                    |r| r.get::<_, bool>(0),
                ))?;
            if !legacy_perm_default {
                return Err("incompatible_permission_default");
            }
            plan.legacy_columns = true;
        }
        if let Some((_, _, ddl)) = ADDITIVE.iter().find(|(t, k, _)| *t == table && *k == name)
            && field.default != found.default
        {
            let historic = ddl
                .split_once(" DEFAULT ")
                .map(|(_, tail)| tail.trim_end_matches(" NOT NULL"));
            if historic.is_none() || found.default.as_deref() != historic {
                return Err("incompatible_historical_default");
            }
        }
        if (&found.kind, found.pk, found.required, found.hidden)
            != (&field.kind, field.pk, field.required, field.hidden)
        {
            if !legacy_column_compatible(c, table, &name, &field, &found)? {
                return Err("incompatible_column_constraint");
            }
            plan.legacy_columns = true;
        }
    }
    if table=="sessions" && let Some(flag)=actual.remove("plan_restore_after_turn"){
        if !matches!(flag.kind.as_str(),"BOOLEAN"|"INTEGER")||flag.pk!=0||flag.hidden!=0{
            return Err("unsupported_legacy_plan_flag");
        }
        plan.legacy_plan_flag=true;
    }
    for extra in actual.values() {
        if extra.pk != 0
            || extra.hidden != 0
            || (extra.required
                && extra
                    .default
                    .as_deref()
                    .is_none_or(|v| v.eq_ignore_ascii_case("NULL")))
        {
            return Err("unsupported_required_extension");
        }
    }
    if constraints(c, table)? != constraints(base, table)? {
        return Err("incompatible_table_constraints");
    }
    Ok(())
}
// plan-pack23：仅登记实测旧版 Python 迁移遗留的精确列形态差异；可空收紧为非空前必须确认无 NULL 行。
fn legacy_column_compatible(
    c: &Connection,
    table: &str,
    name: &str,
    expected: &Field,
    found: &Field,
) -> Check<bool> {
    if found.pk != expected.pk || found.hidden != expected.hidden {
        return Ok(false);
    }
    let null_check = match (table, name) {
        ("collaboration_rooms", "default_mode")
            if found.kind == "VARCHAR(16)" && found.required && expected.kind == "VARCHAR(24)" && expected.required =>
        {
            return Ok(true);
        }
        ("collaboration_rounds", "mode")
            if found.kind == "VARCHAR(16)" && found.required && expected.kind == "VARCHAR(24)" && expected.required =>
        {
            return Ok(true);
        }
        ("rollback_writes", "diff_before" | "diff_after")
            if found.kind == "TEXT" && !found.required && expected.kind == "VARCHAR" && !expected.required =>
        {
            return Ok(true);
        }
        ("subagent_profiles", "system_prompt")
            if found.kind == "VARCHAR(4000)" && !found.required && expected.kind == "TEXT" && !expected.required =>
        {
            return Ok(true);
        }
        ("memory_entries", "scope")
            if found.kind == "VARCHAR(12)" && !found.required && expected.kind == "VARCHAR(12)" && expected.required =>
        {
            "SELECT EXISTS(SELECT 1 FROM memory_entries WHERE scope IS NULL)"
        }
        ("providers", "credential_strategy")
            if found.kind == "VARCHAR(16)" && !found.required && expected.kind == "VARCHAR(16)" && expected.required =>
        {
            "SELECT EXISTS(SELECT 1 FROM providers WHERE credential_strategy IS NULL)"
        }
        ("providers", "proxy_mode")
            if found.kind == "VARCHAR(12)" && !found.required && expected.kind == "VARCHAR(12)" && expected.required =>
        {
            "SELECT EXISTS(SELECT 1 FROM providers WHERE proxy_mode IS NULL)"
        }
        ("providers", "sort_order")
            if found.kind == "INTEGER" && !found.required && expected.kind == "INTEGER" && expected.required =>
        {
            "SELECT EXISTS(SELECT 1 FROM providers WHERE sort_order IS NULL)"
        }
        ("scheduled_tasks", "missed_policy")
            if found.kind == "VARCHAR(12)" && !found.required && expected.kind == "VARCHAR(12)" && expected.required =>
        {
            "SELECT EXISTS(SELECT 1 FROM scheduled_tasks WHERE missed_policy IS NULL)"
        }
        _ => return Ok(false),
    };
    if db(c.query_row(null_check, [], |r| r.get::<_, bool>(0)))? {
        return Err("null_in_required_column");
    }
    Ok(true)
}
// 只使用编译时确定的唯一键，不把旧库的表名或 SQL 拼进语句。
fn check_missing_unique(c: &Connection, name: &str) -> Check<()> {
    let check = match name {
        "ix_collaboration_roles_key" => {
            "SELECT 1 FROM collaboration_roles GROUP BY \"key\" HAVING count(*)>1 LIMIT 1"
        }
        "ix_db_policies_project_id" => {
            "SELECT 1 FROM db_policies GROUP BY project_id HAVING count(*)>1 LIMIT 1"
        }
        "ix_mcp_servers_name" => {
            "SELECT 1 FROM mcp_servers GROUP BY name HAVING count(*)>1 LIMIT 1"
        }
        "ix_skills_name" => "SELECT 1 FROM skills GROUP BY name HAVING count(*)>1 LIMIT 1",
        _ => return Ok(()),
    };
    if db(db(c.prepare(check))?.exists([]))? {
        return Err("duplicate_required_unique_key");
    }
    Ok(())
}
fn check_indexes(c: &Connection, base: &Connection, plan: &mut Plan) -> Check<()> {
    let sql = "SELECT name FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL";
    let existing = strings(c, sql)?;
    // 额外的普通索引允许保留，但在业务表上多一个唯一约束会使合法写入失败。
    let unique = r#"SELECT json_array(i.tbl_name,i.name) FROM sqlite_schema i
        JOIN pragma_index_list(i.tbl_name) p ON p.name=i.name AND p."unique"=1
        WHERE i.type='index' AND i.sql IS NOT NULL"#;
    let owners = strings(base, "SELECT name FROM sqlite_schema WHERE type='table'")?;
    let allowed = strings(base, unique)?;
    for pair in strings(c, unique)?.difference(&allowed) {
        let (table, _): (String, String) =
            serde_json::from_str(pair).map_err(|_| "incompatible_index")?;
        if owners.contains(&table) {
            return Err("unexpected_unique_index");
        }
    }
    for name in strings(base, sql)? {
        if !existing.contains(&name) {
            check_missing_unique(c, &name)?;
            plan.indexes.push(name);
            continue;
        }
        let keys =
            r#"SELECT json_array(seqno,name,desc,coll) FROM pragma_index_xinfo(?1) WHERE key=1"#;
        let owner = r#"SELECT json_array(i.tbl_name,p."unique",p.partial,
            CASE WHEN p.partial THEN i.sql END)
            FROM sqlite_schema i JOIN pragma_index_list(i.tbl_name) p ON p.name=i.name
            WHERE i.type='index' AND i.name=?1"#;
        if signature(c, keys, &name)? != signature(base, keys, &name)?
            || signature(c, owner, &name)? != signature(base, owner, &name)?
        {
            return Err("incompatible_index");
        }
    }
    Ok(())
}
// SQLite 在 sqlite_schema 中去掉 IF NOT EXISTS。仅忽略大小写与词间空白，
// 不移除标点、注释或引号，防止同名触发器混入额外写入。
pub(crate) fn revision_triggers(c:&Connection)->Check<bool>{
    const UPDATE:&str="CREATE TRIGGER messages_revision_update AFTER UPDATE ON messages
        WHEN NEW.content IS NOT OLD.content OR NEW.deleted IS NOT OLD.deleted
        OR NEW.turn_id IS NOT OLD.turn_id OR NEW.thread_id IS NOT OLD.thread_id
        BEGIN UPDATE sessions SET message_revision = message_revision + 1 WHERE id = OLD.session_id; END";
    const DELETE:&str="CREATE TRIGGER messages_revision_delete AFTER DELETE ON messages
        BEGIN UPDATE sessions SET message_revision = message_revision + 1 WHERE id = OLD.session_id; END";
    let mut stmt=db(c.prepare("SELECT name,tbl_name,sql FROM main.sqlite_schema WHERE type='trigger'"))?;
    let mut rows=db(stmt.query([]))?;
    let mut seen=0;
    while let Some(row)=db(rows.next())?{
        let (flag,expected)=match db(row.get::<_,String>(0))?.as_str(){
            "messages_revision_update"=>(1,UPDATE),
            "messages_revision_delete"=>(2,DELETE),
            _=>return Err("unsupported_active_schema"),
        };
        let sql:String=db(row.get(2))?;
        if db(row.get::<_,String>(1))?!="messages" || sql.len()>2048 || seen&flag!=0 ||
            !sql.split_ascii_whitespace().map(str::to_ascii_lowercase)
                .eq(expected.split_ascii_whitespace().map(str::to_ascii_lowercase)){
            return Err("unrecognized_revision_trigger");
        }
        seen|=flag;
    }
    match seen {0=>Ok(false),3=>Ok(true),_=>Err("incomplete_revision_triggers")}
}
fn known_memory_index(c:&Connection)->Check<bool>{
    let mut stmt=db(c.prepare("SELECT name,sql FROM main.sqlite_schema WHERE type='table' AND
        (name IN ('memory_fts','memory_fts_meta') OR rootpage=0 OR upper(ltrim(sql)) LIKE 'CREATE VIRTUAL TABLE%')"))?;
    let mut rows=db(stmt.query([]))?;
    let (mut index,mut meta)=(false,false);
    while let Some(row)=db(rows.next())?{
        let name:String=db(row.get(0))?;
        let sql:String=db(row.get(1))?;
        let normalized=sql.split_ascii_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase();
        if name=="compaction_entries_fts" && db(crate::compact::index::catalog_matches(c))? { continue; }
        match (name.as_str(),normalized.as_str()){
            ("memory_fts","create virtual table memory_fts using fts5(text, keywords, tokenize='trigram')"|
                "create virtual table memory_fts using fts5(content)")=>index=true,
            ("memory_fts_meta","create table memory_fts_meta (key text primary key, value text)")=>meta=true,
            _=>return Err("unsupported_active_schema"),
        }
    }
    if meta&&!index{return Err("incomplete_memory_index");}
    Ok(index)
}
pub(crate) fn inspect(c: &Connection) -> Check<Plan> {
    let base = db(Connection::open_in_memory())?;
    db(base.execute_batch(TABLES))?;
    db(base.execute_batch(INDEXES))?;
    if db(c.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='view')",[],|r|r.get::<_,bool>(0)))?{
        return Err("unsupported_active_schema")
    }
    let table_sql =
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'";
    let names = strings(c, table_sql)?;
    if names.iter().any(|n|n.starts_with("compaction_")) && !db(crate::compact::index::catalog_matches(c))? {
        return Err("incomplete_compaction_index");
    }
    let count=COLLAB_TABLES.iter().filter(|n|names.contains(**n)).count();
    if count!=0 && count!=COLLAB_TABLES.len(){return Err("incomplete_collaboration_schema");}
    if names.len() > 512
        || names
            .iter()
            .any(|name| name.starts_with("memory_entries__") || name.ends_with("__nullable_tmp"))
    {
        return Err("unknown_or_interrupted_layout");
    }
    let mut plan = Plan{remove_revision_triggers:revision_triggers(c)?,legacy_fts:known_memory_index(c)?, ..Plan::default()};
    let expected=strings(&base,table_sql)?;
    if (plan.remove_revision_triggers||plan.legacy_fts||!names.contains("debug_settings")) &&
       names.difference(&expected).any(|n|!plan.legacy_fts||!matches!(n.as_str(),
          "memory_fts"|"memory_fts_data"|"memory_fts_idx"|"memory_fts_content"|"memory_fts_docsize"|"memory_fts_config"|"memory_fts_meta")){
        return Err("unrecognized_legacy_table");
    }
    for table in expected {
        if !names.contains(&table) {
            if !OPTIONAL.contains(&table.as_str()) && !COLLAB_TABLES.contains(&table.as_str()) {
                return Err("unsupported_missing_table");
            }
            plan.tables.push(table);
            continue;
        }
        compare_table(c, &base, &table, &mut plan)?;
    }
    check_indexes(c, &base, &mut plan)?;
    Ok(plan)
}
pub(crate) fn healthy(c: &Connection) -> Check<()> {
    let check = db(c.query_row("PRAGMA integrity_check(1)", [], |r| r.get::<_, String>(0)))?;
    if check != "ok" {
        return Err("integrity_check_failed");
    }
    let mut stmt = db(c.prepare("PRAGMA foreign_key_check"))?;
    if db(stmt.exists([]))? {
        return Err("incompatible_references");
    }
    // 离线检查同时审核物理 FK 无法表达的项目/档案作用域约束。旧库无表时不作推断。
    if db(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_profile_selections')",
        [],
        |r| r.get::<_, bool>(0),
    ))? && db(db(c.prepare(
        "SELECT 1 FROM session_profile_selections f JOIN sessions s ON s.id=f.session_id
         JOIN config_profiles p ON p.id=f.profile_id
         WHERE s.project_id IS NOT f.project_id OR p.project_id IS NOT f.project_id
            OR p.scope IS NOT 'project' LIMIT 1",
    ))?.exists([]))? {
        return Err("incompatible_profile_selection");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(TABLES).unwrap();
        c.execute_batch(INDEXES).unwrap();
        c
    }
    fn legacy_ddl()->String{
        let source=include_str!("../../server/app/persistence/migrations.py");
        source.split("CREATE TRIGGER IF NOT EXISTS messages_revision_").skip(1)
            .map(|part|format!("CREATE TRIGGER IF NOT EXISTS messages_revision_{};",part.split("\"\"\"").next().unwrap()))
            .collect()
    }
    #[test]
    fn actual_python_trigger_pair_removed_only_on_staged_copy(){
        let source=fixture();
        source.execute_batch("DROP TABLE debug_settings; DROP TABLE session_profile_selections;").unwrap();
        source.execute_batch(&legacy_ddl()).unwrap();
        let plan=inspect(&source).unwrap();
        assert!(plan.remove_revision_triggers);
        assert_eq!(plan.tables.len(),2);
        let mut dest=Connection::open_in_memory().unwrap();
        super::super::copy(&source,&mut dest).unwrap();
        plan.apply(&mut dest).unwrap();
        assert!(!inspect(&dest).unwrap().needed());
        assert!(revision_triggers(&source).unwrap());
        assert_eq!(inspect(&source).unwrap().tables.len(),2);
    }
    #[test]
    fn rebuilds_only_the_known_legacy_fts_and_preserves_memory(){
        let mut c=fixture();
        c.execute_batch("CREATE VIRTUAL TABLE memory_fts USING fts5(text, keywords, tokenize='trigram');
            CREATE TABLE memory_fts_meta (key TEXT PRIMARY KEY, value TEXT);
            ALTER TABLE sessions ADD COLUMN plan_restore_after_turn BOOLEAN DEFAULT 0 NOT NULL;
            INSERT INTO memory_entries(id,text,kind,usage_count,scope,candidate,keywords)
            VALUES(1,'记忆原文','preference',2,'global',0,'关键词');").unwrap();
        c.execute_batch(&legacy_ddl()).unwrap();
        let plan=inspect(&c).unwrap();
        assert!(plan.legacy_fts&&plan.legacy_plan_flag);
        plan.apply(&mut c).unwrap();
        assert_eq!(c.query_row("SELECT text || keywords FROM memory_entries",[],|r|r.get::<_,String>(0)).unwrap(),"记忆原文关键词");
        assert!(!inspect(&c).unwrap().needed());
        c.execute_batch("CREATE VIRTUAL TABLE memory_fts USING fts5(unknown)").unwrap();
        assert!(inspect(&c).is_err());
    }
    #[test]
    fn rejects_modified_incomplete_and_unrelated_triggers(){
        let c=fixture();
        c.execute_batch(&legacy_ddl().replace("+ 1","+ 2")).unwrap();
        assert!(matches!(inspect(&c),Err("unrecognized_revision_trigger")));
        let c=fixture();
        c.execute_batch(&legacy_ddl()).unwrap();
        c.execute_batch("DROP TRIGGER messages_revision_update").unwrap();
        assert!(matches!(inspect(&c),Err("incomplete_revision_triggers")));
        c.execute_batch("CREATE TRIGGER unknown AFTER UPDATE ON sessions BEGIN SELECT 1; END").unwrap();
        assert!(inspect(&c).is_err());
    }
    #[test]
    fn failed_postcondition_leaves_no_partial_columns() {
        let mut c = fixture();
        c.execute_batch("ALTER TABLE sessions DROP COLUMN message_revision; ALTER TABLE turns DROP COLUMN plan_status;").unwrap();
        let mut plan = inspect(&c).unwrap();
        assert_eq!(plan.columns.len(), 2);
        plan.columns.truncate(1);
        assert!(plan.apply(&mut c).is_err());
        assert_eq!(inspect(&c).unwrap().columns.len(), 2);
        let plan = inspect(&c).unwrap();
        plan.apply(&mut c).unwrap();
        assert!(!inspect(&c).unwrap().needed());
    }
    #[test]
    fn duplicate_keys_cannot_become_an_ordinary_index() {
        let c = fixture();
        c.execute_batch("DROP INDEX ix_skills_name; CREATE INDEX ix_skills_name ON skills(name)")
            .unwrap();
        assert!(matches!(inspect(&c), Err("incompatible_index")));
    }
    #[test]
    fn changed_partial_predicate_is_not_current() {
        let c = fixture();
        c.execute_batch("DROP INDEX ix_sessions_archived_main; CREATE INDEX ix_sessions_archived_main ON sessions(status,pinned DESC,pinned_at DESC,updated_at DESC) WHERE side_parent_id IS NULL").unwrap();
        assert!(matches!(inspect(&c), Err("incompatible_index")));
    }
    #[test]
    fn changed_approval_default_is_not_rewritten() {
        let c = Connection::open_in_memory().unwrap();
        let tables = TABLES.replace("DEFAULT 'ask'", "DEFAULT 'unknown'");
        assert_ne!(tables, TABLES);
        c.execute_batch(&tables).unwrap();
        c.execute_batch(INDEXES).unwrap();
        assert!(matches!(
            inspect(&c),
            Err("incompatible_permission_default")
        ));
    }

    #[test]
    fn only_declared_legacy_defaults_are_accepted() {
        let c = fixture();
        c.execute_batch("ALTER TABLE tasks DROP COLUMN is_hidden;ALTER TABLE tasks ADD COLUMN is_hidden BOOLEAN DEFAULT 1 NOT NULL").unwrap();
        assert!(matches!(
            inspect(&c),
            Err("incompatible_historical_default")
        ));
    }
    #[test]
    fn extra_business_unique_constraints_are_not_silently_certified() {
        let c = fixture();
        c.execute_batch("CREATE UNIQUE INDEX lock_title ON sessions(title)")
            .unwrap();
        assert!(matches!(inspect(&c), Err("unexpected_unique_index")));
    }
    #[test]
    fn verify_unique_preconditions_before_creating_a_copy() {
        let c = fixture();
        c.execute_batch(
            "DROP INDEX ix_skills_name;INSERT INTO skills(name,source,is_active,auto_load)
          VALUES('sample','test',0,0),('sample','test',0,0);",
        )
        .unwrap();
        assert!(matches!(inspect(&c), Err("duplicate_required_unique_key")));
    }
    #[test]
    fn coverage_of_declared_columns() {
        let c = fixture();
        let mut found = BTreeSet::new();
        for &(table, field, ddl) in ADDITIVE {
            assert!(found.insert((table, field)));
            let schema = fields(&c, table).unwrap();
            let shape = &schema[field];
            assert_eq!(shape.kind, ddl.split_ascii_whitespace().next().unwrap());
            assert_eq!(shape.required, ddl.contains("NOT NULL"));
            if shape.required {
                assert!(ddl.contains(" DEFAULT "));
            }
        }
        assert_eq!(found.len(), 74);
    }
    #[test]
    fn accepts_known_legacy_python_column_shapes_and_rejects_nulls_or_unknown_defaults() {
        let c = Connection::open_in_memory().unwrap();
        let tables = TABLES
            .replace(
                "default_mode VARCHAR(24) NOT NULL",
                "default_mode VARCHAR(16) DEFAULT 'relay' NOT NULL",
            )
            .replace(
                "permission_mode VARCHAR(20) NOT NULL",
                "permission_mode VARCHAR(20) DEFAULT 'default' NOT NULL",
            )
            .replace(
                "missed_policy VARCHAR(12) NOT NULL",
                "missed_policy VARCHAR(12) DEFAULT 'skip'",
            );
        assert_ne!(tables, TABLES);
        c.execute_batch(&tables).unwrap();
        c.execute_batch(INDEXES).unwrap();
        let plan = inspect(&c).unwrap();
        assert!(plan.legacy_columns);
        c.execute(
            "INSERT INTO sessions(status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
             VALUES('active',0,'default',0,'none',0)",
            [],
        )
        .unwrap();
        assert!(matches!(
            inspect(&c),
            Err("incompatible_permission_default")
        ));
    }
    #[test]
    fn rejects_null_in_legacy_nullable_required_column() {
        let c = Connection::open_in_memory().unwrap();
        let tables = TABLES.replace(
            "missed_policy VARCHAR(12) NOT NULL",
            "missed_policy VARCHAR(12) DEFAULT 'skip'",
        );
        c.execute_batch(&tables).unwrap();
        c.execute_batch(INDEXES).unwrap();
        c.execute_batch(
            "INSERT INTO sessions(status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
             VALUES('active',0,'agent',0,'none',0);
             INSERT INTO scheduled_tasks(session_id,name,cron,prompt,enabled,missed_policy)
             VALUES(1,'t','* * * * *','p',0,NULL);",
        )
        .unwrap();
        assert!(matches!(inspect(&c), Err("null_in_required_column")));
    }
}
