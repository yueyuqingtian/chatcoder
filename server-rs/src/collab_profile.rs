//! plan-co2d-1 只处理已锁定、结构精确匹配的旧 Rust 桌面档案。新库与配置在同卷新目录验完才发布。
use super::*;
use crate::{rooms, schema_copy};
use serde_json::{Value, json};

const NEXT: &str = "rust-profile-collab-v2";
const DB: &str = "chatcoder.sqlite3";
fn inventory(c: &Connection) -> Check<Vec<(String, i64)>> {
    let mut counts = Vec::new();
    let mut stmt =
        c.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name")?;
    for name in stmt.query_map([], |r| r.get::<_, String>(0))? {
        let name = name?;
        if !name.chars().all(|v| v.is_ascii_alphanumeric() || v == '_') {
            return Err("不能核对资料清单".into());
        }
        let n = c.query_row(&format!("SELECT count(*) FROM \"{name}\""), [], |r| r.get(0))?;
        counts.push((name, n));
    }
    Ok(counts)
}
fn copy_files(source: &Path, dest: &Path, top: bool) -> Check<()> {
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let name = entry.file_name();
        let src = entry.path();
        let to = dest.join(&name);
        if top
            && (name == PROFILE_MARKER_NAME
                || name == DB
                || name == "chatcoder.sqlite3-wal"
                || name == "chatcoder.sqlite3-shm"
                || name == "chatcoder.sqlite3-journal")
        {
            continue;
        }
        if !ordinary(&src) {
            return Err("升级前请核对档案中的链接或重解析点".into());
        }
        if entry.file_type()?.is_dir() {
            fs::create_dir(&to)?;
            copy_files(&src, &to, false)?;
        } else {
            if !single_file(&src) {
                return Err("档案中存在非普通文件".into());
            }
            let mut file = File::open(&src)?;
            let mut output = OpenOptions::new().create_new(true).write(true).open(&to)?;
            let len = file.metadata()?.len();
            if std::io::copy(&mut file, &mut output)? != len || file.metadata()?.len() != len {
                return Err("升级期间资料已变化".into());
            }
            output.sync_all()?;
        }
    }
    Ok(())
}
pub(crate) fn select(source: &Path, apply: bool) -> Check<Value> {
    if !ordinary(source) || source.file_name().and_then(|n| n.to_str()) != Some("rust-profile") {
        return Err("请使用独立桌面资料目录".into());
    }
    let _lock = lock(source, false)?;
    let db = source.join(DB);
    let mut src = schema_copy::open(&db, false)?;
    let read = src.transaction()?;
    schema_copy::verify_desktop_tables(&read)?;
    if rooms::members::ready(&read) {
        return Ok(json!({"state":"current"}));
    }
    if !apply {
        return Ok(json!({"state":"upgradeable"}));
    }
    let parent = source.parent().ok_or("缺少资料目录")?;
    let target = parent.join(NEXT);
    if target.try_exists()? {
        return Err("目标档案已存在，未覆盖".into());
    }
    let plan = schema_copy::layout::inspect(&read)?;
    if !plan.tables.iter().any(|t| t == "collaboration_runs") || !plan.columns.is_empty() || !plan.indexes.is_empty() {
        return Err("资料库结构超出本次升级范围".into());
    }
    schema_copy::layout::healthy(&read)?;
    let before = inventory(&read)?;
    let tmp = tempfile::Builder::new().prefix(".collab-copy-").tempdir_in(parent)?;
    let staged = tmp.path().join(DB);
    let mut dest = Connection::open(&staged)?;
    schema_copy::copy(&read, &mut dest)?;
    dest.execute_batch(
        "PRAGMA journal_mode=DELETE;PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;",
    )?;
    plan.apply(&mut dest)?;
    schema_copy::verify_desktop_tables(&dest)?;
    schema_copy::layout::healthy(&dest)?;
    let after = inventory(&dest)?;
    if !before.iter().all(|pair| after.contains(pair))
        || dest.pragma_query_value(None, "application_id", |r| r.get::<_, i64>(0))? != APP_ID
    {
        return Err("复制前后数据不一致".into());
    }
    read.commit()?;
    dest.close().map_err(|_| "升级副本仍在使用中")?;
    copy_files(source, tmp.path(), true)?;
    let cfg = tmp.path().join("settings.json");
    let mut data = crate::config::read(&cfg).map_err(|_| "无法读取副本设置")?;
    crate::global::collaboration::legacy(&mut data, true);
    crate::config::save(&cfg, &data).map_err(|_| "无法写入副本设置")?;
    let mut marker = OpenOptions::new().create_new(true).write(true).open(tmp.path().join(PROFILE_MARKER_NAME))?;
    marker.write_all(MAGIC)?;
    marker.sync_all()?;
    drop(marker);
    {
        let _check = lock(tmp.path(), false)?;
    }
    if target.try_exists()? {
        return Err("目标档案已变化，取消激活".into());
    }
    fs::rename(tmp.path(), &target)?;
    Ok(json!({"state":"copied","tables":before.len()}))
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{BASE, HOT, INDEXES};
    #[test]
    fn copies_legacy_files_and_database_once_without_touching_source() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("rust-profile");
        fs::create_dir(&root).unwrap();
        fs::write(root.join(PROFILE_MARKER_NAME), MAGIC).unwrap();
        fs::write(root.join("settings.json"), r#"{"collab_handoff_rounds":6}"#).unwrap();
        fs::write(root.join("中文.txt"), "档案").unwrap();
        let db = root.join(DB);
        let c = Connection::open(&db).unwrap();
        for sql in [BASE, INDEXES, HOT] {
            c.execute_batch(sql).unwrap();
        }
        c.pragma_update(None, "application_id", APP_ID).unwrap();
        c.execute_batch("DROP TABLE collaboration_teams;DROP TABLE collaboration_commands;DROP TABLE collaboration_events;DROP TABLE collaboration_runs;DROP TABLE collaboration_role_defaults;DROP TABLE collaboration_handoffs;
            INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'示例','project',0,0,0,0);").unwrap();
        drop(c);
        let old = fs::read(&db).unwrap();
        assert_eq!(select(&root, false).unwrap()["state"], "upgradeable");
        assert_eq!(select(&root, true).unwrap()["state"], "copied");
        let dest = temp.path().join(NEXT);
        assert_eq!(fs::read(&db).unwrap(), old);
        assert_eq!(fs::read_to_string(dest.join("中文.txt")).unwrap(), "档案");
        assert!(select(&root, true).is_err());
        let data = crate::config::read(&dest.join("settings.json")).unwrap();
        assert_eq!(data["collab_handoff_rounds"], 6);
        assert_eq!(data["collab_handoff_max_chars"], 8000);
        assert!(rooms::members::ready(&Connection::open(dest.join(DB)).unwrap()));
    }
}
