//! plan-20261219-native-master：L6-MIG-001/002 Copy-on-Upgrade 隔离升级引擎。
//! 原则：源库严格只读 + 升级前后 SHA-256 强制一致 + 拒绝覆盖非空目录 +
//! 明文凭据绝不迁入新库（诚实记录需重填/重登数量）+ 封印为独立 Rust 桌面资料库。
use crate::{
    desktop_profile::{APP_ID, PROFILE_MARKER_NAME, ordinary},
    schema_copy::{self, Staging, layout},
    store::HOT,
};
use ring::digest::{Context, SHA256};
use rusqlite::Connection;
use serde::Serialize;
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

#[path="legacy_profile.rs"]
mod legacy;
#[cfg(all(test,windows))]
#[path="account_recovery_tests.rs"]
mod account_recovery_tests;
const PROFILE_MAGIC: &[u8] = b"ChatCoder:rust-desktop:v1\n";
const DB_NAME: &str = "chatcoder.sqlite3";
const RECEIPT_NAME: &str = "upgrade-receipt.json";

#[derive(Clone, Debug)]
pub struct UpgradeRequest {
    pub source_db: PathBuf,
    pub target_profile_dir: PathBuf,
}

#[derive(Clone, Debug, Serialize)]
pub struct UpgradeReceipt {
    pub source_path: String,
    pub target_profile_dir: String,
    pub source_sha256_before: String,
    pub source_sha256_after: String,
    pub source_untouched: bool,
    pub target_sha256: String,
    pub added_columns: Vec<String>,
    pub added_tables: Vec<String>,
    pub added_indexes: Vec<String>,
    pub legacy_plaintext_provider_keys_cleared: i64,
    pub credentials_requiring_reentry: i64,
    pub credentials_resealed: i64,
    pub accounts: crate::account_migration::Summary,
    pub quoted_model_names_detected: i64,
    pub sessions_copied: i64,
    pub messages_copied: i64,
    pub projects_copied: i64,
    pub turns_copied: i64,
    pub memories_copied: i64,
    pub file_changes_copied: i64,
    pub pending_automation: i64,
    pub detached_model_links: usize,
    pub legacy_memory_index: bool,
    pub legacy_revision_triggers: bool,
    pub settings_migrated: bool,
    pub settings_import: Option<crate::profile_resources::SettingsImportSummary>,
    pub rollback_guide: String,
}

fn sha256_file(path: &Path) -> Result<String, &'static str> {
    let mut file = File::open(path).map_err(|_| "cannot_hash_file")?;
    let mut ctx = Context::new(&SHA256);
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|_| "cannot_hash_file")?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    Ok(ctx
        .finish()
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

fn count_scalar(c: &Connection, sql: &str) -> Result<i64, &'static str> {
    c.query_row(sql, [], |r| r.get::<_, i64>(0))
        .map_err(|_| "count_query_failed")
}

fn scrub_legacy_secrets_and_audit(
    c: &Connection,
    re_seal_keys: bool,
) -> Result<(i64, i64, i64, i64, i64, i64), &'static str> {
    // plan-r0108-1：绝不将老库明文 API Key 迁入新版桌面库；正式 Windows 无缝升级开启 re_seal_keys 时
    // 尝试用 Windows DPAPI (ccdp1:) 重封有效 BYOK 凭据，失败时仍诚实清零并标记 needs_reauth。
    let mut resealed = 0i64;
    let mut reentry_creds = 0i64;
    if re_seal_keys && cfg!(windows) {
        let mut stmt = c
            .prepare(
                "SELECT id, provider_id, api_key FROM provider_credentials
                 WHERE api_key IS NOT NULL AND api_key != '' AND api_key NOT LIKE 'ccdp1:%'",
            )
            .map_err(|_| "scrub_credential_failed")?;
        let cred_rows: Vec<(i64, i64, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|_| "scrub_credential_failed")?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|_| "scrub_credential_failed")?;
        drop(stmt);
        for (cred_id, provider_id, raw_key) in cred_rows {
            if let Ok(sealed) = crate::key_vault::seal(provider_id, cred_id, raw_key.trim()) {
                c.execute(
                    "UPDATE provider_credentials SET api_key = ? WHERE id = ?",
                    rusqlite::params![sealed, cred_id],
                )
                .map_err(|_| "scrub_credential_failed")?;
                resealed += 1;
            } else {
                c.execute(
                    "UPDATE provider_credentials SET api_key = '', status = 'needs_reauth', extra = NULL WHERE id = ?",
                    [cred_id],
                )
                .map_err(|_| "scrub_credential_failed")?;
                reentry_creds += 1;
            }
        }
    } else {
        reentry_creds = count_scalar(
            c,
            "SELECT count(*) FROM provider_credentials
             WHERE api_key IS NOT NULL AND api_key != '' AND api_key NOT LIKE 'ccdp1:%'",
        )?;
        if reentry_creds > 0 {
            c.execute(
                "UPDATE provider_credentials
                 SET api_key = '', status = 'needs_reauth', extra = NULL
                 WHERE api_key IS NOT NULL AND api_key != '' AND api_key NOT LIKE 'ccdp1:%'",
                [],
            )
            .map_err(|_| "scrub_credential_failed")?;
        }
    }

    let mut legacy_keys = 0i64;
    if re_seal_keys && cfg!(windows) {
        let mut stmt = c
            .prepare("SELECT id, api_key FROM providers WHERE api_key IS NOT NULL AND api_key != ''")
            .map_err(|_| "scrub_provider_key_failed")?;
        let prov_rows: Vec<(i64, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|_| "scrub_provider_key_failed")?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|_| "scrub_provider_key_failed")?;
        drop(stmt);
        for (provider_id, raw_key) in prov_rows {
            let has_cred: bool = c
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM provider_credentials WHERE provider_id=? AND api_key LIKE 'ccdp1:%')",
                    [provider_id],
                    |r| r.get(0),
                )
                .unwrap_or(false);
            let mut migrated = false;
            if !has_cred && !raw_key.trim().is_empty() {
                if c.execute(
                    "INSERT INTO provider_credentials(provider_id, label, api_key, priority, is_active, status)
                     VALUES(?, '默认密钥', '', 0, 1, 'ok')",
                    [provider_id],
                )
                .is_ok()
                {
                    let new_id = c.last_insert_rowid();
                    if let Ok(sealed) = crate::key_vault::seal(provider_id, new_id, raw_key.trim()) {
                        let _ = c.execute(
                            "UPDATE provider_credentials SET api_key = ? WHERE id = ?",
                            rusqlite::params![sealed, new_id],
                        );
                        resealed += 1;
                        migrated = true;
                    } else {
                        let _ = c.execute("DELETE FROM provider_credentials WHERE id = ?", [new_id]);
                    }
                }
            }
            c.execute("UPDATE providers SET api_key = NULL WHERE id = ?", [provider_id])
                .map_err(|_| "scrub_provider_key_failed")?;
            if !migrated {
                legacy_keys += 1;
            }
        }
    } else {
        legacy_keys = count_scalar(
            c,
            "SELECT count(*) FROM providers WHERE api_key IS NOT NULL AND api_key != ''",
        )?;
        if legacy_keys > 0 {
            c.execute(
                "UPDATE providers SET api_key = NULL WHERE api_key IS NOT NULL AND api_key != ''",
                [],
            )
            .map_err(|_| "scrub_provider_key_failed")?;
        }
    }
    let quoted_models = count_scalar(
        c,
        "SELECT count(*) FROM models WHERE length(name) >= 2 AND name LIKE '\"%' AND name LIKE '%\"'",
    )?;
    let sessions = count_scalar(c, "SELECT count(*) FROM sessions")?;
    let messages = count_scalar(c, "SELECT count(*) FROM messages")?;
    Ok((legacy_keys, reentry_creds, resealed, quoted_models, sessions, messages))
}

fn write_fresh(path: &Path, bytes: &[u8]) -> Result<(), &'static str> {
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| "cannot_write_profile_file")?;
    f.write_all(bytes).map_err(|_| "cannot_write_profile_file")?;
    f.sync_all().map_err(|_| "cannot_sync_profile_file")
}

// plan-auth23-2 原生菜单只允许向已认证的同一桌面库补缺，禁止用旧库覆盖当前历史。
pub(crate) fn supplement(req:&UpgradeRequest)->Result<crate::account_migration::Summary,&'static str>{
    let file=req.target_profile_dir.join(DB_NAME);
    if !ordinary(&req.source_db)|| !ordinary(&file) || req.source_db==file {return Err("invalid_account_source");}
    schema_copy::known(&req.source_db)?;
    schema_copy::known(&file)?;
    let marker=req.target_profile_dir.join(PROFILE_MARKER_NAME);
    schema_copy::regular(&marker,false)?;
    if fs::read(&marker).as_deref().ok()!=Some(PROFILE_MAGIC){return Err("profile_not_verified");}
    let mut src=schema_copy::open(&req.source_db,false)?;
    let read=src.transaction().map_err(|_|"source_busy")?;
    let mut dest=schema_copy::open(&file,true)?;
    let tx=dest.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|_|"profile_busy")?;
    if tx.pragma_query_value(None,"application_id",|r|r.get::<_,i64>(0)).ok()!=Some(APP_ID){return Err("profile_not_verified");}
    schema_copy::verify_desktop_tables(&tx)?;
    let summary=crate::account_migration::convert(&read,&tx,false).map_err(|_|"account_conversion_failed")?;
    tx.commit().map_err(|_|"account_commit_failed")?;
    Ok(summary)
}

/// 将老版 SQLite 库只读拷贝升级并封印到全新空白的独立 Rust 桌面资料库目录。
pub fn upgrade_to_new_profile(req: &UpgradeRequest) -> Result<UpgradeReceipt, &'static str> {
    upgrade_to_new_profile_with_options(req, false)
}

pub fn upgrade_to_new_profile_with_options(
    req: &UpgradeRequest,
    re_seal_keys: bool,
) -> Result<UpgradeReceipt, &'static str> {
    if !ordinary(&req.source_db) || !ordinary(&req.target_profile_dir) {
        return Err("regular_local_path_required");
    }
    schema_copy::known(&req.source_db)?;
    schema_copy::regular(&req.target_profile_dir, true)?;
    if fs::read_dir(&req.target_profile_dir)
        .map_err(|_| "target_dir_unreadable")?
        .next()
        .is_some()
    {
        return Err("target_profile_dir_not_empty");
    }
    let source_before = sha256_file(&req.source_db)?;
    let target_db = req.target_profile_dir.join(DB_NAME);
    schema_copy::unused(&target_db)?;

    let mut src = schema_copy::open(&req.source_db, false)?;
    let read = src.transaction().map_err(|_| "snapshot_tx_failed")?;
    let plan=legacy::inspect(&read)?;
    let inventory=legacy::inventory(&read)?;

    let stage = Staging::create(&req.target_profile_dir)?;
    let (legacy_keys, reentry_creds, resealed_creds, quoted_models, sessions, messages, accounts, detached_model_links, pending_automation);
    {
        let mut dest = schema_copy::open(&stage.0, true)?;
        schema_copy::copy(&read, &mut dest)?;

        let mode: String = dest
            .query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))
            .map_err(|_| "cannot_finalize_journal")?;
        if !mode.eq_ignore_ascii_case("delete") {
            return Err("cannot_finalize_journal");
        }
        dest.execute_batch(
            "PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF;PRAGMA secure_delete=ON;",
        )
        .map_err(|_| "cannot_set_pragmas")?;
        detached_model_links=legacy::repair_model_links(&mut dest)?;
        plan.apply(&mut dest)?;
        dest.execute_batch(HOT).map_err(|_| "hot_indexes_failed")?;
        dest.pragma_update(None, "application_id", APP_ID)
            .map_err(|_| "cannot_stamp_app_id")?;
        let tx=dest.transaction().map_err(|_|"account_tx_failed")?;
        // plan-align23-2 即使来源已经是当前模板也必须先暂停可能触发外部操作的配置。
        schema_copy::migration_intent::quarantine(&tx)?;
        pending_automation=count_scalar(&tx,"SELECT count(*) FROM audit_logs WHERE action='native.migration.pending'")?;
        (legacy_keys, reentry_creds, resealed_creds, quoted_models, sessions, messages) =
            scrub_legacy_secrets_and_audit(&tx, re_seal_keys)?;
        accounts=crate::account_migration::convert(&read,&tx,true).map_err(|_|"account_conversion_failed")?;
        tx.commit().map_err(|_|"account_commit_failed")?;
        read.commit().map_err(|_| "snapshot_commit_failed")?;
        drop(src);
        dest.close().map_err(|_| "copy_still_busy")?;
    }

    let staged = schema_copy::open(&stage.0, false)?;
    if layout::inspect(&staged)?.needed() {
        return Err("incomplete_staging_copy");
    }
    layout::healthy(&staged)?;
    if legacy::inventory(&staged)?!=inventory{return Err("legacy_count_mismatch");}
    let stamped: i64 = staged
        .pragma_query_value(None, "application_id", |r| r.get(0))
        .map_err(|_| "missing_app_id")?;
    if stamped != APP_ID {
        return Err("invalid_app_id");
    }
    schema_copy::verify_desktop_tables(&staged).map_err(|_| "desktop_tables_mismatch")?;
    drop(staged);

    let source_after = sha256_file(&req.source_db)?;
    if source_after != source_before {
        return Err("source_modified_during_upgrade");
    }

    let target_sha = sha256_file(&stage.0)?;
    let receipt = UpgradeReceipt {
        source_path: req.source_db.to_string_lossy().into_owned(),
        target_profile_dir: req.target_profile_dir.to_string_lossy().into_owned(),
        source_sha256_before: source_before,
        source_sha256_after: source_after,
        source_untouched: true,
        target_sha256: target_sha,
        added_columns: plan.columns,
        added_tables: plan.tables,
        added_indexes: plan.indexes,
        legacy_plaintext_provider_keys_cleared: legacy_keys,
        credentials_requiring_reentry: reentry_creds,
        credentials_resealed: resealed_creds,
        accounts,
        quoted_model_names_detected: quoted_models,
        sessions_copied: sessions,
        messages_copied: messages,
        projects_copied:inventory[0],
        turns_copied:inventory[2],
        memories_copied:inventory[4],
        file_changes_copied:inventory[5],
        pending_automation,
        detached_model_links,
        legacy_memory_index:plan.legacy_fts,
        legacy_revision_triggers:plan.remove_revision_triggers,
        settings_migrated:false,
        settings_import:None,
        rollback_guide: "原老版数据库未被修改；如需回退，重新启动老版本或切回原数据库路径即可。".into(),
    };
    // 只有数据和回执均已落盘才发布启动标记。任何失败都不能把半成品当作有效资料。
    let workspace_dir=req.target_profile_dir.join("workspace");
    let receipt_file=req.target_profile_dir.join(RECEIPT_NAME);
    let marker=req.target_profile_dir.join(PROFILE_MARKER_NAME);
    let settings_file=req.target_profile_dir.join("settings.json");
    let settings_import=crate::profile_resources::stage_sibling_settings(&req.source_db,&req.target_profile_dir)?;
    let settings_migrated=settings_import.is_some();
    let mut receipt=receipt;
    receipt.settings_migrated=settings_migrated;
    receipt.settings_import=settings_import;
    let json = serde_json::to_vec_pretty(&receipt).map_err(|_| "receipt_encode_failed")?;
    fs::create_dir(&workspace_dir).map_err(|_|{
        if settings_migrated{let _=fs::remove_file(&settings_file);}
        "cannot_create_workspace_dir"
    })?;
    if let Err(e)=write_fresh(&receipt_file,&json){
        let _=fs::remove_dir(&workspace_dir);
        if settings_migrated{let _=fs::remove_file(&settings_file);}
        return Err(e);
    }
    if let Err(e)=stage.publish(&target_db){
        let _=fs::remove_file(&receipt_file);
        let _=fs::remove_dir(&workspace_dir);
        if settings_migrated{let _=fs::remove_file(&settings_file);}
        return Err(e);
    }
    if let Err(e)=write_fresh(&marker,PROFILE_MAGIC){
        if sha256_file(&target_db).ok().as_ref()==Some(&receipt.target_sha256){let _=fs::remove_file(&target_db);}
        let _=fs::remove_file(&receipt_file);
        let _=fs::remove_dir(&workspace_dir);
        if settings_migrated{let _=fs::remove_file(&settings_file);}
        return Err(e);
    }
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{BASE, INDEXES};

    fn make_legacy_db(path: &Path) {
        let c = Connection::open(path).unwrap();
        c.execute_batch(BASE).unwrap();
        c.execute_batch(INDEXES).unwrap();
        c.execute(
            "INSERT INTO providers(id,tenant_id,name,base_url,api_format,api_key,is_active,proxy_mode,credential_strategy,sort_order)
             VALUES(1,1,'Legacy','https://example.invalid/v1','openai','plain-secret-key',1,'inherit','sticky',1)",
            [],
        )
        .unwrap();
        c.execute(
            "INSERT INTO provider_credentials(id,provider_id,label,api_key,priority,is_active,status)
             VALUES(10,1,'OldPlain','raw-cred',0,1,'ok'),(11,1,'Sealed','ccdp1:sealed-bytes',1,1,'ok')",
            [],
        )
        .unwrap();
        c.execute(
            "INSERT INTO models(id,tenant_id,provider_id,name,intelligence_level,source_type,is_active,is_multimodal,api_format)
             VALUES(1,1,1,'\"quoted-model\"',2,'byok',1,0,'openai'),(2,1,1,'clean-model',2,'byok',1,0,'openai')",
            [],
        )
        .unwrap();
    }

    fn canonical_temp(dir: &tempfile::TempDir) -> PathBuf {
        PathBuf::from(crate::files::plain(&fs::canonicalize(dir.path()).unwrap()))
    }

    #[test]
    fn upgrades_legacy_copy_seals_profile_scrubs_plaintext_and_preserves_source_sha() {
        let dir = tempfile::tempdir().unwrap();
        let base = canonical_temp(&dir);
        let src_db = base.join("legacy.sqlite3");
        let target_dir = base.join("new-profile");
        fs::create_dir(&target_dir).unwrap();
        make_legacy_db(&src_db);
        let before_sha = sha256_file(&src_db).unwrap();

        let receipt = upgrade_to_new_profile(&UpgradeRequest {
            source_db: src_db.clone(),
            target_profile_dir: target_dir.clone(),
        })
        .unwrap();

        assert_eq!(receipt.source_sha256_before, before_sha);
        assert_eq!(receipt.source_sha256_after, before_sha);
        assert!(receipt.source_untouched);
        assert_eq!(receipt.legacy_plaintext_provider_keys_cleared, 1);
        assert_eq!(receipt.credentials_requiring_reentry, 1);
        assert_eq!(receipt.quoted_model_names_detected, 1);
        assert!(target_dir.join(PROFILE_MARKER_NAME).is_file());
        assert!(target_dir.join("workspace").is_dir());
        assert!(target_dir.join(RECEIPT_NAME).is_file());

        // 老库完全未被修改
        let old = Connection::open(&src_db).unwrap();
        let old_key: Option<String> = old
            .query_row("SELECT api_key FROM providers WHERE id=1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(old_key.as_deref(), Some("plain-secret-key"));

        // 新库封印、清除了明文、保留了已封存凭据与原始模型名
        let upgraded = Connection::open(target_dir.join(DB_NAME)).unwrap();
        let new_key: Option<String> = upgraded
            .query_row("SELECT api_key FROM providers WHERE id=1", [], |r| r.get(0))
            .unwrap();
        assert!(new_key.is_none());
        let plain_cred_status: String = upgraded
            .query_row("SELECT status FROM provider_credentials WHERE id=10", [], |r| r.get(0))
            .unwrap();
        let sealed_cred: String = upgraded
            .query_row("SELECT api_key FROM provider_credentials WHERE id=11", [], |r| r.get(0))
            .unwrap();
        assert_eq!(plain_cred_status, "needs_reauth");
        assert_eq!(sealed_cred, "ccdp1:sealed-bytes");
        let app_id: i64 = upgraded
            .pragma_query_value(None, "application_id", |r| r.get(0))
            .unwrap();
        assert_eq!(app_id, APP_ID);
    }

    #[test]
    fn refuses_corrupt_source_and_non_empty_target_without_leaving_garbage() {
        let dir = tempfile::tempdir().unwrap();
        let base = canonical_temp(&dir);
        let bad_db = base.join("corrupt.sqlite3");
        fs::write(&bad_db, b"not a valid sqlite file").unwrap();
        let empty_target = base.join("target-empty");
        fs::create_dir(&empty_target).unwrap();

        assert!(
            upgrade_to_new_profile(&UpgradeRequest {
                source_db: bad_db,
                target_profile_dir: empty_target.clone(),
            })
            .is_err()
        );
        assert!(fs::read_dir(&empty_target).unwrap().next().is_none());

        let valid_db = base.join("valid.sqlite3");
        make_legacy_db(&valid_db);
        let occupied = base.join("target-occupied");
        fs::create_dir(&occupied).unwrap();
        fs::write(occupied.join("existing.txt"), b"keep").unwrap();

        assert_eq!(
            upgrade_to_new_profile(&UpgradeRequest {
                source_db: valid_db,
                target_profile_dir: occupied.clone(),
            })
            .unwrap_err(),
            "target_profile_dir_not_empty"
        );
        assert_eq!(fs::read(occupied.join("existing.txt")).unwrap(), b"keep");
    }

    #[cfg(windows)]
    #[test]
    fn reseal_keys_option_migrates_plaintext_to_dpapi_without_modifying_source() {
        let dir = tempfile::tempdir().unwrap();
        let base = canonical_temp(&dir);
        let src_db = base.join("legacy-reseal.sqlite3");
        let target_dir = base.join("new-reseal-profile");
        fs::create_dir(&target_dir).unwrap();
        make_legacy_db(&src_db);
        let before_sha = sha256_file(&src_db).unwrap();

        let receipt = upgrade_to_new_profile_with_options(
            &UpgradeRequest {
                source_db: src_db.clone(),
                target_profile_dir: target_dir.clone(),
            },
            true,
        )
        .unwrap();
        assert_eq!(receipt.source_sha256_after, before_sha);
        assert!(receipt.credentials_resealed >= 1);
        assert_eq!(receipt.credentials_requiring_reentry, 0);

        let upgraded = Connection::open(target_dir.join(DB_NAME)).unwrap();
        let new_provider_key: Option<String> = upgraded
            .query_row("SELECT api_key FROM providers WHERE id=1", [], |r| r.get(0))
            .unwrap();
        assert!(new_provider_key.is_none());
        let resealed_key: String = upgraded
            .query_row("SELECT api_key FROM provider_credentials WHERE id=10", [], |r| r.get(0))
            .unwrap();
        assert!(resealed_key.starts_with("ccdp1:"));
        assert_eq!(crate::key_vault::open(1, 10, &resealed_key).unwrap().as_str(), "raw-cred");
    }
}
