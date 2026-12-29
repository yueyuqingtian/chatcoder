//! 专用桌面档案的精确只读结构校验；承认当前和明确登记的上一代。离线升级独立。
//! 只比较系统目录，既不执行来源 SQL，也不扫描业务记录。结构变化需显式升级，不能自动覆盖。
use crate::store::{BASE, HOT, INDEXES};
use ring::digest::{Context, SHA256};
use rusqlite::Connection;
use std::sync::OnceLock;

type Schema = std::result::Result<[u8; 32], &'static str>;
const READ: &str = "无法读取 Rust 桌面数据库结构";
const INCOMPATIBLE: &str = "Rust 桌面资料库结构不匹配；未进行自动升级";
const LIMIT: usize = 256;
static EXPECTED: OnceLock<Schema> = OnceLock::new();
static PREVIOUS_PROFILE_SELECTION: OnceLock<Schema> = OnceLock::new();

fn fingerprint(c: &Connection) -> Schema {
    // 只取主库自定义对象。隐式 autoindex 的约束已包含在建表语句，ANALYZE 的统计不影响兼容性。
    let mut stmt = c
        .prepare(
            "SELECT type,name,tbl_name,CASE WHEN length(CAST(sql AS BLOB))<=65536 THEN sql END
         FROM main.sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
           AND name NOT GLOB 'compaction_*' AND name NOT GLOB 'ix_compaction_*'
         ORDER BY type COLLATE BINARY,name COLLATE BINARY LIMIT ?1",
        )
        .map_err(|_| READ)?;
    let mut rows = stmt.query([(LIMIT + 1) as i64]).map_err(|_| READ)?;
    let mut digest = Context::new(&SHA256);
    let mut count = 0;
    while let Some(row) = rows.next().map_err(|_| READ)? {
        count += 1;
        if count > LIMIT {
            return Err(INCOMPATIBLE);
        }
        for col in 0..4 {
            let value: String = row.get(col).map_err(|_| INCOMPATIBLE)?;
            // SQL 文件在 Windows 和其他平台间可能仅换行不同。
            let value = value.replace("\r\n", "\n");
            digest.update(&(value.len() as u64).to_be_bytes());
            digest.update(value.as_bytes());
        }
    }
    digest.finish().as_ref().try_into().map_err(|_| READ)
}

static OLD_WITH_PROFILE:OnceLock<Schema>=OnceLock::new();
static OLD_NO_PROFILE:OnceLock<Schema>=OnceLock::new();
const REMOVE_COLLAB:&str="DROP TABLE collaboration_commands;DROP TABLE collaboration_handoffs;DROP TABLE collaboration_events;DROP TABLE collaboration_runs;DROP TABLE collaboration_role_defaults;DROP TABLE collaboration_teams;";
fn expected(include_profile_selection:bool)->Schema{reference(include_profile_selection,true)}
fn reference(include_profile_selection:bool,collaboration:bool)->Schema{
    let c = Connection::open_in_memory().map_err(|_| READ)?;
    for sql in [BASE, INDEXES, HOT] {
        c.execute_batch(sql).map_err(|_| READ)?;
    }
    if !collaboration{c.execute_batch(REMOVE_COLLAB).map_err(|_|READ)?;}
    if !include_profile_selection {
        // 唯一可接受的前一代差异在内存模板上生成；不能从用户库取 SQL，也不写用户库。
        // 下次基表/热索引变化须重新审查所支持的上一代指纹。
        c.execute_batch("DROP TABLE session_profile_selections;")
            .map_err(|_| READ)?;
    }
    fingerprint(&c)
}

// Only a positively unrecognized shape may select legacy behavior. A failure
// to read the catalog or construct a trusted reference is not that evidence.
pub(crate) fn recognized_desktop_catalog(c: &Connection) -> std::result::Result<bool, &'static str> {
    // plan-core4-1228：旧库没有搜索表。只接受内置定义的完整索引，未知对象与残缺扩展仍一律拒绝。
    let extension = c.query_row("SELECT EXISTS(SELECT 1 FROM main.sqlite_schema
        WHERE name GLOB 'compaction_*' OR name GLOB 'ix_compaction_*')",[],|r|r.get::<_,bool>(0)).map_err(|_|READ)?;
    if extension && !crate::compact::index::catalog_matches(c).map_err(|_|READ)? {return Ok(false);}
    let actual = match fingerprint(c) {
        Ok(actual) => actual,
        Err(INCOMPATIBLE) => return Ok(false),
        Err(error) => return Err(error),
    };
    Ok(actual == (*EXPECTED.get_or_init(|| expected(true)))?
        || actual == (*PREVIOUS_PROFILE_SELECTION.get_or_init(|| expected(false)))?
        || actual == (*OLD_WITH_PROFILE.get_or_init(||reference(true,false)))?
        || actual == (*OLD_NO_PROFILE.get_or_init(||reference(false,false)))?)
}

pub(crate) fn verify_desktop_tables(c: &Connection) -> std::result::Result<(), &'static str> {
    recognized_desktop_catalog(c)?.then_some(()).ok_or(INCOMPATIBLE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn fresh() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("PRAGMA trusted_schema=OFF;PRAGMA foreign_keys=ON;")
            .unwrap();
        for sql in [BASE, INDEXES, HOT] {
            c.execute_batch(sql).unwrap();
        }
        c
    }
    #[test]
    fn optional_compaction_catalog_is_verified_without_repair() {
        let c=fresh();
        c.execute_batch(crate::compact::index::DDL).unwrap();
        verify_desktop_tables(&c).unwrap();
        assert!(!super::super::layout::inspect(&c).unwrap().needed());
        c.execute_batch("DROP INDEX ix_compaction_tool").unwrap();
        assert!(!recognized_desktop_catalog(&c).unwrap());
        c.execute_batch("CREATE TABLE compaction_impostor (id)").unwrap();
        assert!(!recognized_desktop_catalog(&c).unwrap());
    }
    #[test]
    fn desktop_check_uses_catalog_only() {
        let c = fresh();
        c.execute_batch("ANALYZE; PRAGMA query_only=ON;").unwrap();
        let changes = c.total_changes();
        let mut micros = Vec::new();
        for _ in 0..31 {
            let start = Instant::now();
            verify_desktop_tables(&c).unwrap();
            micros.push(start.elapsed().as_micros());
        }
        let first = micros.remove(0);
        micros.sort_unstable();
        println!(
            "DESKTOP_SCHEMA_US first={first} p50={} p95={}",
            micros[14], micros[28]
        );
        assert_eq!(c.total_changes(), changes);
        assert!(c.is_autocommit());
    }
    #[test]
    fn both_previous_layouts_are_readable_and_partial_collaboration_is_rejected(){
        for profile in [true,false]{
            let c=fresh();
            if !profile{c.execute_batch("DROP TABLE session_profile_selections").unwrap();}
            c.execute_batch("DROP TABLE collaboration_commands").unwrap();
            assert!(!recognized_desktop_catalog(&c).unwrap());
            c.execute_batch(&REMOVE_COLLAB.replace("DROP TABLE collaboration_commands;","")).unwrap();
            c.execute_batch("PRAGMA query_only=ON").unwrap();
            assert!(recognized_desktop_catalog(&c).unwrap());
        }
    }
    #[test]
    fn preceding_desktop_schema_remains_openable_without_auto_upgrade() {
        let c = fresh();
        c.execute_batch("DROP TABLE session_profile_selections; PRAGMA query_only=ON;")
            .unwrap();
        let before = fingerprint(&c).unwrap();
        verify_desktop_tables(&c).unwrap();
        assert_eq!(fingerprint(&c).unwrap(), before);
        assert!(c.prepare("SELECT * FROM session_profile_selections").is_err());
    }

    #[test]
    fn changed_or_incomplete_desktop_layout_is_rejected_without_repair() {
        for change in [
            "DROP INDEX ix_memory_entries_project",
            "DROP TABLE session_profile_selections; DROP INDEX ix_memory_entries_project",
            "DROP TABLE session_profile_selections; CREATE TABLE session_profile_selections(session_id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL,profile_id INTEGER NOT NULL)",
            "DROP INDEX idx_rs_memory_rank",
            "DROP INDEX ix_memory_entries_project; CREATE INDEX ix_memory_entries_project ON memory_entries(session_id,project_id)",
            "ALTER TABLE sessions ADD COLUMN extra_unknown INTEGER",
            "CREATE VIEW desktop_other AS SELECT 1",
            "CREATE TRIGGER desktop_marker AFTER UPDATE ON sessions BEGIN SELECT 1; END",
        ] {
            let c = fresh();
            c.execute_batch(change).unwrap();
            let old = fingerprint(&c).unwrap();
            c.execute_batch("PRAGMA query_only=ON;").unwrap();
            assert_eq!(verify_desktop_tables(&c), Err(INCOMPATIBLE));
            assert_eq!(fingerprint(&c).unwrap(), old);
        }
    }
}
