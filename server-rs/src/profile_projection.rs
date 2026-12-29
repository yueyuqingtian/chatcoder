//! plan-align23-1 这是显式升级阶段的副本操作。普通打开、数据备份与账号补迁均不触发。
use super::{Check, copy, db, layout, migration_intent};
use crate::store::{BASE, INDEXES};
use rusqlite::Connection;
use std::collections::BTreeSet;

fn names(c: &Connection, sql: &str) -> Check<BTreeSet<String>> {
    let mut stmt = db(c.prepare(sql))?;
    let rows = db(stmt.query_map([], |row| row.get(0)))?;
    db(rows.collect())
}

pub(super) fn canonicalize(staged: &mut Connection) -> Check<()> {
    // 空文件名由 SQLite 管理生命周期。连接关闭即销毁，不把整库保存在内存。
    let mut clean = db(Connection::open(""))?;
    db(clean.execute_batch(
        "PRAGMA trusted_schema=OFF;PRAGMA foreign_keys=ON;PRAGMA secure_delete=ON;",
    ))?;
    let tx = db(clean.transaction())?;
    db(tx.execute_batch("PRAGMA defer_foreign_keys=ON;"))?;
    db(tx.execute_batch(BASE))?;
    let query = "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'";
    let expected = names(&tx, query)?;
    if names(staged, query)? != expected {
        return Err("unrecognized_legacy_table");
    }
    let valid_models = {
        let mut stmt = db(staged.prepare("SELECT id FROM models"))?;
        let rows = db(stmt.query_map([], |r| r.get::<_, i64>(0)))?;
        db(rows.collect::<rusqlite::Result<BTreeSet<i64>>>())?
    };
    let mut detached_models = 0u64;
    for table in expected {
        // 只使用编译进程序的列名。任何未登记的扩展列都必须先完成兼容性评估。
        let sql = format!("SELECT name FROM pragma_table_xinfo('{table}')");
        let fields = names(&tx, &sql)?;
        if fields != names(staged, &sql)? {
            return Err("unrecognized_legacy_column");
        }
        let ordered: Vec<String> = fields.into_iter().collect();
        let model_col = matches!(table.as_str(), "agents" | "sessions")
            .then(|| ordered.iter().position(|c| c == "model_id"))
            .flatten();
        let columns = ordered
            .iter()
            .map(|s| format!("\"{s}\""))
            .collect::<Vec<_>>()
            .join(",");
        let placeholders = vec!["?"; ordered.len()].join(",");
        let mut from = db(staged.prepare(&format!("SELECT {columns} FROM \"{table}\"")))?;
        let mut to = db(tx.prepare(&format!(
            "INSERT INTO \"{table}\"({columns}) VALUES({placeholders})"
        )))?;
        let mut rows = db(from.query([]))?;
        let mut written = 0i64;
        while let Some(row) = db(rows.next())? {
            for i in 0..ordered.len() {
                let value = db(row.get_ref(i))?;
                // plan-pack23：旧库在 foreign_keys=OFF 下可能留有已删除模型的空悬引用；仅对可空 model_id 置 NULL，其他 FK 异常仍严格拒收。
                if model_col == Some(i)
                    && let rusqlite::types::ValueRef::Integer(mid) = value
                    && !valid_models.contains(&mid)
                {
                    db(to.raw_bind_parameter(i + 1, rusqlite::types::Value::Null))?;
                    detached_models += 1;
                    continue;
                }
                db(to.raw_bind_parameter(i + 1, value))?;
            }
            if db(to.raw_execute())? != 1 {
                return Err("legacy_row_mismatch");
            }
            written += 1;
        }
        if db(
            tx.query_row(&format!("SELECT count(*) FROM \"{table}\""), [], |r| {
                r.get::<_, i64>(0)
            }),
        )? != written
        {
            return Err("legacy_count_mismatch");
        }
    }
    if detached_models > 0 {
        eprintln!(
            "{}",
            serde_json::json!({"projection_notice":"detached_missing_model_refs","count":detached_models})
        );
    }
    db(tx.execute_batch(INDEXES))?;
    migration_intent::quarantine(&tx)?;
    layout::healthy(&tx)?;
    db(tx.commit())?;
    copy(&clean, staged)?;
    if layout::inspect(staged)?.needed() {
        return Err("incomplete_legacy_projection");
    }
    layout::healthy(staged)
}
