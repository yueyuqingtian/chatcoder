//! plan-align23-2 桌面向导和离线升级复用同一份结构检查及迁移计划。
//! 旧库里模型被删除后允许会话和代理失去模型关联，其余外键错误仍由完整性检查拒绝。
use crate::schema_copy::layout;
use rusqlite::Connection;

type Check<T> = std::result::Result<T, &'static str>;

pub(super) fn inspect(src: &Connection) -> Check<layout::Plan> {
    let plan = layout::inspect(src)?;
    match layout::healthy(src) {
        Ok(()) => {}
        Err("incompatible_references") if plan.legacy_fts || plan.legacy_plan_flag
            || plan.legacy_columns
            || plan.remove_revision_triggers || plan.tables.iter().any(|name| name=="debug_settings") => {
            let other:bool=src.query_row(r#"SELECT EXISTS(
              SELECT 1 FROM pragma_foreign_key_check e
              WHERE e."table" NOT IN ('sessions','agents') OR e.parent!='models')"#, [], |row| row.get(0))
                .map_err(|_|"legacy_references_unreadable")?;
            if other {return Err("incompatible_references");}
        }
        Err(reason) => return Err(reason),
    }
    Ok(plan)
}

pub(super) fn repair_model_links(staged:&mut Connection)->Check<usize>{
    let tx=staged.transaction().map_err(|_|"legacy_model_links_busy")?;
    let mut count=0;
    for table in ["sessions","agents"] {
        count+=tx.execute(&format!(
            "UPDATE {table} SET model_id=NULL WHERE model_id IS NOT NULL
             AND NOT EXISTS(SELECT 1 FROM models WHERE models.id={table}.model_id)"
        ),[]).map_err(|_|"legacy_model_links_failed")?;
    }
    tx.commit().map_err(|_|"legacy_model_links_failed")?;
    Ok(count)
}

pub(super) fn inventory(db:&Connection)->Check<[i64;6]>{
    db.query_row("SELECT (SELECT count(*) FROM projects),(SELECT count(*) FROM sessions),
        (SELECT count(*) FROM turns),(SELECT count(*) FROM messages),
        (SELECT count(*) FROM memory_entries),(SELECT count(*) FROM rollback_writes)",[],
        |r|Ok([r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?]))
        .map_err(|_|"legacy_inventory_failed")
}
