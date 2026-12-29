//! Explicit R4 recovery rehearsal. Read only a matched, finalized backup's
//! private scratch; never publish it or adopt it as an application profile.
use super::{
    checksum, db, inspect_snapshot, inspect_snapshot_with, known, local_path, missing, open, standalone, stream,
    target_ready, unused, with_validation, Check, Staging,
};
use crate::{
    desktop_profile::{self, APP_ID, PROFILE_MARKER_NAME},
    schema_copy::recognized_desktop_catalog,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

#[path = "schema_recovery_inventory.rs"]
mod inventory;
#[path = "schema_recovery_attachments.rs"]
mod attachments;
#[path = "schema_recovery_attachment_matches.rs"]
mod matching;
pub(in crate::schema_copy) const FLAG: &str = "--verify-recovery-copy";
const INVENTORY_ENV: &str = "CHATCODER_SQLITE_RECOVERY_ATTACHMENT_INVENTORY";
const MATCHES_ENV: &str = "CHATCODER_SQLITE_RECOVERY_ATTACHMENT_MATCHES";

fn inventory_requested(value: Option<&std::ffi::OsStr>) -> Check<bool> {
    match value {
        None => Ok(false),
        Some(v) if v == "1" => Ok(true),
        _ => Err("invalid_attachment_inventory_opt_in"),
    }
}

fn matches_requested(value: Option<&std::ffi::OsStr>) -> Check<bool> {
    match value {
        None => Ok(false),
        Some(v) if v == "1" => Ok(true),
        _ => Err("invalid_attachment_corroboration_opt_in"),
    }
}

fn fixed_local(path: &Path) -> Check<()> {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return Err("local_database_required");
        };
        let Prefix::Disk(letter) = prefix.kind() else {
            return Err("local_database_required");
        };
        let root = [letter as u16, b':' as u16, b'\\' as u16, 0];
        // SAFETY: root is a NUL-terminated drive-letter root. No filesystem write.
        if unsafe { GetDriveTypeW(root.as_ptr()) } != 3 {
            return Err("local_database_required");
        }
    }
    #[cfg(not(windows))]
    let _ = path;
    Ok(())
}

fn away_from_profile(file: &Path) -> Check<()> {
    // Inspect marker presence only; never open a marker or a desktop Profile.
    for dir in file.ancestors().skip(1) {
        if !missing(&dir.join(PROFILE_MARKER_NAME))? {
            return Err("desktop_profile_location_forbidden");
        }
    }
    Ok(())
}

fn check_finalized_header(header: &[u8; 100], size: u64) -> Check<()> {
    if &header[..16] != b"SQLite format 3\0" {
        return Err("invalid_sqlite_snapshot_header");
    }
    // Our backup and restore both finalize to DELETE. A WAL-marked image can
    // require/write sidecars even on a read-only SQLite connection.
    if header[18] != 1 || header[19] != 1 {
        return Err("finalized_delete_snapshot_required");
    }
    let declared = u16::from_be_bytes([header[16], header[17]]);
    let page = if declared == 1 { 65_536 } else { u64::from(declared) };
    if !(512..=65_536).contains(&page) || !page.is_power_of_two() ||
        size < page || size % page != 0 {
        return Err("invalid_sqlite_snapshot_header");
    }
    Ok(())
}

fn check_scratch_header(pinned: &mut fs::File) -> Check<()> {
    let len = pinned.metadata().map_err(|_| "cannot_read_snapshot")?.len();
    pinned.seek(SeekFrom::Start(0)).map_err(|_| "cannot_read_snapshot")?;
    let mut header = [0u8; 100];
    pinned.read_exact(&mut header).map_err(|_| "invalid_sqlite_snapshot_header")?;
    check_finalized_header(&header, len)
}

fn application_id(c: &Connection) -> Check<&'static str> {
    let value: i64 = db(c.query_row("PRAGMA main.application_id", [], |r| r.get(0)))?;
    Ok(if value == APP_ID { "matching" } else if value == 0 { "unset" } else { "other" })
}

fn run(source: &Path, target: &Path, expected: &str, include_inventory: bool) -> Check<Value> {
    fixed_local(source)?;
    fixed_local(target)?;
    known(source)?;
    target_ready(target)?;
    away_from_profile(source)?;
    away_from_profile(target)?;
    if !desktop_profile::single_file(source) {
        return Err("single_source_snapshot_required");
    }
    standalone(source)?;
    inspect_paths(source, target, expected, include_inventory, None, None).map(|inspection|inspection.report)
}

struct Corroboration {
    manifest: attachments::AuthenticatedManifest,
    summary: matching::Summary,
}

struct SnapshotInspection {
    report: Value,
    corroboration: Option<Corroboration>,
}

fn inspect_paths(
    source: &Path, target: &Path, expected: &str, include_inventory: bool,
    backup: Option<&attachments::Backup>, corroborate: Option<&attachments::Prepared>,
) -> Check<SnapshotInspection> {
    // Keep this original create_new handle through SQLite close and rehash.
    // On Windows it denies new writers and replacement. Elsewhere the user
    // must control the private scratch directory; no hostile ABA is claimed.
    let (stage, mut pinned) = Staging::create_for_verification(target.parent().ok_or("missing_directory")?)?;
    let scratch = stage.0.clone();
    let output = pinned.try_clone().map_err(|_| "cannot_write_snapshot")?;
    let actual = stream(source, Some(output))?;
    if actual != expected {
        return Err("backup_sha256_mismatch");
    }
    standalone(source)?;
    standalone(&scratch)?;
    check_scratch_header(&mut pinned)?;

    let mut checked = match backup {
        Some(backup) => backup.open_scratch(&scratch, &pinned)?,
        None => open(&scratch, false)?,
    };
    let (schema, desktop, app_id, inventory, missing_resources) = with_validation(&mut checked, |c, phase| {
        let read = db(c.transaction())?;
        // Keep exact DDL and header identity in the same snapshot and on the
        // same V73A validation hook; inspect_snapshot completes the phase.
        let desktop = recognized_desktop_catalog(&read).map_err(|_| "desktop_catalogue_unavailable")?;
        let app_id = application_id(&read)?;
        let (plan, inventory) = if include_inventory {
            let (plan, details) = inspect_snapshot_with(&read, phase, None, |plan| {
                let missing_resources = plan.columns.iter().any(|column| column == "collaboration_rounds.resources");
                inventory::collect(&read, phase, missing_resources)
            })?;
            (plan, Some(details))
        } else {
            (inspect_snapshot(&read, phase, None)?, None)
        };
        let missing_resources = plan.columns.iter().any(|column|column=="collaboration_rounds.resources");
        db(read.commit())?;
        Ok((if plan.needed() { "upgradeable" } else { "compatible" },
            if desktop { "registered_exact" } else { "other" }, app_id, inventory, missing_resources))
    })?;
    checked.close().map_err(|_| "copy_still_busy")?;
    standalone(&scratch)?;
    if stream(&scratch, None)? != expected {
        return Err("snapshot_changed");
    }

    let corroboration = if let Some(prepared)=corroborate {
        let backup=backup.ok_or("attachment_corroboration_requires_sidecar")?;
        unused(target)?;
        // Only bounded manifest metadata is authenticated here: the original
        // verification completed and the same held scratch matched its SHA.
        let manifest=attachments::authenticate(prepared,expected)?;
        let matcher=manifest.matcher()?;
        let mut observed=backup.open_scratch(&scratch,&pinned)?;
        let summary=with_validation(&mut observed,|c,phase| {
            let read=db(c.transaction())?;
            // The original structural validation already disarmed its hook.
            // This distinct transaction uses its own armed, bounded phase.
            let summary=phase.complete(matching::scan(
                &read,phase,matcher,missing_resources,attachments::attachment_name,
            ))?;
            db(read.commit())?;
            Ok(summary)
        })?;
        observed.close().map_err(|_| "copy_still_busy")?;
        standalone(&scratch)?;
        if stream(&scratch,None)?!=expected {
            return Err("snapshot_changed");
        }
        Some(Corroboration { manifest, summary })
    } else {
        None
    };

    drop(pinned);
    drop(stage);
    if !missing(&scratch)? {
        return Err("staging_cleanup_failed");
    }
    if backup.is_some() {
        unused(target)?;
    } else {
        target_ready(target)?;
    }
    let mut report = json!({
        "ok":true, "operation":"verify", "hash_verified":true,
        "schema_status":schema, "desktop_catalogue":desktop, "desktop_application_id":app_id,
        "desktop_adoptable":false, "published":false, "source_opened_for_write":false,
        "issues":[]
    });
    if let Some(inventory) = inventory {
        report["attachment_inventory"] = inventory;
    }
    Ok(SnapshotInspection { report, corroboration })
}

pub(in crate::schema_copy) fn cli(args: &[String]) -> bool {
    let result = (|| {
        if args != [FLAG] {
            return Err("exclusive_schema_mode_required");
        }
        let include_inventory = inventory_requested(env::var_os(INVENTORY_ENV).as_deref())?;
        let include_matches = matches_requested(env::var_os(MATCHES_ENV).as_deref())?;
        let sidecar = attachments::request(
            env::var_os(attachments::ROOT_ENV), env::var_os(attachments::SHA_ENV),
        )?;
        if include_matches && sidecar.is_none() {
            return Err("attachment_corroboration_requires_sidecar");
        }
        let expected = env::var("CHATCODER_SQLITE_BACKUP_SHA256").ok();
        let expected = checksum(expected.as_deref())?;
        let source = local_path("CHATCODER_SQLITE")?;
        let target = local_path("CHATCODER_SQLITE_RECOVERY_TARGET")?;
        // When explicitly requested, prove and retain only directory metadata
        // before the original rehearsal can create its private DB scratch.
        let Some(config) = sidecar else {
            return run(&source, &target, &expected, include_inventory);
        };
        let prepared = attachments::prepare(config, &source, &target)?;
        let backup = attachments::backup(&prepared)?;
        // All original snapshot work in this opt-in branch uses only typed
        // GUID paths below the retained, disjoint directory witnesses.
        standalone(backup.source())?;
        unused(backup.target())?;
        let SnapshotInspection { mut report, corroboration } = inspect_paths(
            backup.source(), backup.target(), &expected, include_inventory, Some(&backup),
            include_matches.then_some(&prepared),
        )?;
        // Payload bytes always follow scratch cleanup and nonpublication.
        // V109 retains the same authenticated manifest, rechecks it and exposes
        // aggregate metadata only if all the curated bytes verify physically.
        if let Some(Corroboration { manifest, summary })=corroboration {
            report["attachment_sidecar"]=attachments::verify_corroborated(&prepared,&expected,manifest)?;
            report["attachment_corroboration"]=matching::report(summary);
        } else {
            report["attachment_sidecar"] = attachments::verify(&prepared, &expected)?;
        }
        Ok(report)
    })();
    let ok = result.is_ok();
    println!("{}", result.unwrap_or_else(|issue| json!({
        "ok":false,"operation":"verify","hash_verified":false,
        "desktop_adoptable":false,"published":false,"source_opened_for_write":false,
        "issues":[issue]
    })));
    ok
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inventory_is_explicit_and_does_not_accept_empty_values() {
        use std::ffi::OsStr;
        assert_eq!(inventory_requested(None), Ok(false));
        assert_eq!(inventory_requested(Some(OsStr::new("1"))), Ok(true));
        for invalid in ["", "0", "true", " 1"] {
            assert_eq!(inventory_requested(Some(OsStr::new(invalid))), Err("invalid_attachment_inventory_opt_in"));
        }
    }

    #[test]
    fn corroboration_is_explicit_and_has_no_truthy_fallback() {
        use std::ffi::OsStr;
        assert_eq!(matches_requested(None),Ok(false));
        assert_eq!(matches_requested(Some(OsStr::new("1"))),Ok(true));
        for invalid in ["","0","true"," 1"] {
            assert_eq!(matches_requested(Some(OsStr::new(invalid))),Err("invalid_attachment_corroboration_opt_in"));
        }
    }

    #[test]
    fn only_finalized_delete_snapshot_headers_fit_the_rehearsal() {
        let mut header = [0; 100];
        header[..16].copy_from_slice(b"SQLite format 3\0");
        header[16..18].copy_from_slice(&4_096u16.to_be_bytes());
        header[18] = 1;
        header[19] = 1;
        assert_eq!(check_finalized_header(&header, 8_192), Ok(()));
        assert_eq!(check_finalized_header(&header, 8_191), Err("invalid_sqlite_snapshot_header"));
        for marker in [18, 19] {
            let mut suspect = header;
            suspect[marker] = 2;
            assert_eq!(check_finalized_header(&suspect, 8_192), Err("finalized_delete_snapshot_required"));
        }
        let mut largest = header;
        largest[16..18].copy_from_slice(&1u16.to_be_bytes());
        assert_eq!(check_finalized_header(&largest, 65_536), Ok(()));
        largest[16..18].copy_from_slice(&1_023u16.to_be_bytes());
        assert_eq!(check_finalized_header(&largest, 65_536), Err("invalid_sqlite_snapshot_header"));
        largest[0] = b'X';
        assert_eq!(check_finalized_header(&largest, 65_536), Err("invalid_sqlite_snapshot_header"));
    }
}
