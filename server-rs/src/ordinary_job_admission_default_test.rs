//! Both build variants exercise normal, unactivated Store with the existing policy.
use crate::store::{Db, V};
pub(crate) async fn catalog(db:&Db) -> V {
    db.run(false,|c| Ok(crate::store::json!(crate::store::rows(c,
        "SELECT name,type,sql FROM main.sqlite_schema WHERE name GLOB 'cc_oj_v1_*' ORDER BY name",[])?)))
        .await.unwrap()
}

#[tokio::test]
async fn ordinary_job_admission_disabled_store_has_zero_schema_or_writes() {
    let copy=tempfile::Builder::new().prefix("s11-disabled-store-").tempdir().unwrap();
    let path=copy.path().join("synthetic.sqlite3");
    let db=Db::start_scoped(path.clone(),true,true,false,true).unwrap();
    assert!(db.writable());
    assert_eq!(catalog(&db).await,crate::store::json!([]));
    assert_eq!(db.write_epoch(),0);
    #[cfg(feature="ordinary-job-admission-preview")]
    {
        let cap=crate::ordinary_job_admission::descriptor();
        assert_eq!(cap["state"],"compiled_disabled");
        for key in ["ordinary_jobs_operational","step_covered","workflow_pool_covered","whole_session_stop"] {
            assert_eq!(cap[key],false);
        }
    }
    assert_eq!(catalog(&db).await,crate::store::json!([]));
    assert_eq!(db.write_epoch(),0);
    drop(db);
    let opened=Db::start_scoped(path,false,false,false,false).unwrap();
    assert!(!opened.writable());
    assert_eq!(catalog(&opened).await,crate::store::json!([]));
    assert_eq!(opened.write_epoch(),0);
    // Observe the existing exact-cancel ticket invariant without ever canceling an actual task.
    let jobs=crate::ws::Jobs::default();
    let before=jobs.begin(11,42);
    let old=jobs.capture_stop(Some(11),42).0.unwrap();
    let successor=jobs.begin(11,42);
    assert!(!jobs.matches_exact(&old,11,42));
    assert!(jobs.capture_stop(Some(12),42).0.is_none());
    assert!(jobs.capture_stop(Some(11),42).0.is_some());
    drop((before,successor));
    println!("S11_DISABLED compiled={} created_then_reopened_tables=0 write_epoch=0 legacy_exact_identity_unchanged",cfg!(feature="ordinary-job-admission-preview"));
}
