//! plan-auth23-2 全程合成历史与凭据，检验首次升级、重复补迁及主动退出。
use super::*;
use crate::{
    store::{BASE, INDEXES},
    ta3::storage as ta,
    workbuddy::vault as wb,
};
fn fixture() -> (tempfile::TempDir, UpgradeRequest) {
    let tmp = tempfile::tempdir().unwrap();
    let base = PathBuf::from(crate::files::plain(&tmp.path().canonicalize().unwrap()));
    let req = UpgradeRequest {
        source_db: base.join("legacy.db"),
        target_profile_dir: base.join("next"),
    };
    fs::create_dir(&req.target_profile_dir).unwrap();
    let src = Connection::open(&req.source_db).unwrap();
    src.execute_batch(BASE).unwrap();
    src.execute_batch(INDEXES).unwrap();
    src.execute_batch(r#"
        INSERT INTO providers(id,name,api_format,is_active,auth_status,proxy_mode,credential_strategy)
        VALUES (1,'模型甲','ta3',1,'logged_in','direct','sticky'),(2,'模型乙','workbuddy',1,'logged_in','direct','sticky');
        INSERT INTO provider_credentials(id,provider_id,label,priority,is_active,status,extra)
        VALUES (21,1,'甲',0,1,'ok','{"kind":"ta3_account"}'),(22,2,'乙',0,1,'ok',NULL);
        INSERT INTO ta3_auth(provider_id,credential_id,access_token,refresh_token,account,catalog,auth_version,oauth_client_id)
        VALUES(1,21,'synthetic-ta-credential','synthetic-ta-rotation','{"label":"甲"}','{"selectedOrgId":"org42"}',2,'ta3-desktop');
        INSERT INTO workbuddy_auth(provider_id,credential_id,access_token,refresh_token,account)
        VALUES(2,22,'synthetic-wb-credential','synthetic-wb-rotation','{"uid":"account42","enterpriseId":"org42"}');
        INSERT INTO models(id,provider_id,name,intelligence_level,source_type,is_active,is_multimodal,api_format,base_url,api_key,workbuddy_meta)
        VALUES (3,2,'test',2,'byok',1,0,'workbuddy','https://copilot.tencent.com/','__workbuddy_session__','{}');
        INSERT INTO sessions(id,model_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
        VALUES(7,3,'active',0,'agent',0,'none',0);
    "#).unwrap();
    drop(src);
    (tmp, req)
}
fn verify(db: &Connection) {
    let ta = ta::read(db, 1).unwrap();
    assert_eq!(ta.client_id, "ta3-desktop");
    let login = ta.open().unwrap();
    assert_eq!(login.org, "org42");
    assert!(login.refresh_token.ends_with("-rotation"));
    let wb = wb::read(db, 2).unwrap();
    assert_eq!(wb.entries.len(), 1);
    assert_eq!(wb.entries[0].id, 22);
    assert!(
        wb.open(&wb.entries[0])
            .unwrap()
            .refresh
            .ends_with("-rotation")
    );
    assert!(crate::external_dispatch::select(db, 3).unwrap().is_some());
    assert_eq!(
        db.query_row("SELECT model_id FROM sessions WHERE id=7", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        3
    );
}
#[test]
fn legacy_projection_and_reopen() {
    let (_tmp, req) = fixture();
    let src = Connection::open(&req.source_db).unwrap();
    src.execute_batch(
        "ALTER TABLE sessions ADD COLUMN plan_restore_after_turn BOOLEAN DEFAULT 0 NOT NULL;
        CREATE VIRTUAL TABLE memory_fts USING fts5(content);",
    )
    .unwrap();
    drop(src);
    let result = upgrade_to_new_profile(&req).unwrap();
    assert_eq!((result.accounts.ta3, result.accounts.workbuddy), (1, 1));
    let target = req.target_profile_dir.join(DB_NAME);
    for _ in 0..2 {
        verify(&Connection::open(&target).unwrap());
    }
    let raw = fs::read(&target).unwrap();
    for marker in ["synthetic-ta-", "synthetic-wb-"] {
        assert!(!raw.windows(marker.len()).any(|v| v == marker.as_bytes()));
    }
}
#[test]
fn supplement_only_missing_preserves_newer_login_and_explicit_logout() {
    let (_tmp, req) = fixture();
    let before = sha256_file(&req.source_db).unwrap();
    upgrade_to_new_profile(&req).unwrap();
    let path = req.target_profile_dir.join(DB_NAME);
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "DELETE FROM ta3_auth; DELETE FROM workbuddy_auth; DELETE FROM provider_credentials;
        UPDATE providers SET auth_status=NULL,account_label=NULL;
        UPDATE sessions SET title='新版会话' WHERE id=7;",
    )
    .unwrap();
    ta::create(&db, 1).unwrap();
    wb::create(&db, 2).unwrap();
    let r = supplement(&req).unwrap();
    assert_eq!((r.ta3, r.workbuddy), (1, 1));
    verify(&db);
    let ta = ta::read(&db, 1).unwrap();
    let mut login = ta.open().unwrap();
    login.token = zeroize::Zeroizing::new("fresh-synthetic".to_string());
    ta.save(&db, Some(login)).unwrap();
    let r = supplement(&req).unwrap();
    assert_eq!((r.ta3, r.workbuddy), (0, 0));
    assert!(
        ta::read(&db, 1)
            .unwrap()
            .open()
            .unwrap()
            .token
            .starts_with("fresh-")
    );
    ta::read(&db, 1).unwrap().save(&db, None).unwrap();
    wb::read(&db, 2).unwrap().logout(&db, None).unwrap();
    let r = supplement(&req).unwrap();
    assert_eq!((r.ta3, r.workbuddy), (0, 0));
    assert_eq!(
        ta::read(&db, 1).unwrap().status().unwrap()["status"],
        "idle"
    );
    assert_eq!(wb::read(&db, 2).unwrap().status()["status"], "idle");
    assert_eq!(
        db.query_row("SELECT title FROM sessions WHERE id=7", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "新版会话"
    );
    assert_eq!(sha256_file(&req.source_db).unwrap(), before);
}
#[test]
fn visibility_is_separate_from_eligibility() {
    let (_tmp, req) = fixture();
    upgrade_to_new_profile(&req).unwrap();
    let db = Connection::open(req.target_profile_dir.join(DB_NAME)).unwrap();
    for (update, state, usable) in [
        ("api_key='',token_ref=NULL", "ok", true),
        ("status='cooldown'", "cooldown", false),
        ("status='needs_reauth'", "needs_reauth", false),
        ("status='ok',is_active=0", "disabled", false),
    ] {
        db.execute(
            &format!("UPDATE provider_credentials SET {update} WHERE id=22"),
            [],
        )
        .unwrap();
        let saved = wb::read(&db, 2).unwrap();
        assert_eq!(saved.status()["accounts"][0]["state"], state);
        assert_eq!(saved.select(None).is_ok(), usable);
    }
    wb::read(&db, 2).unwrap().logout(&db, Some(22)).unwrap();
    assert!(wb::read(&db, 2).unwrap().entries.is_empty());
}
