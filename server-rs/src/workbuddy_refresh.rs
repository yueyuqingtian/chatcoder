//! plan-auth23-2 同一账号在目录、余额和对话中共用轮换锁，等待者复用先到的新令牌。
use super::{changed, vault, wire};
use crate::store::*;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex, Weak},
};
use tokio::sync::Mutex as AsyncMutex;

type Key = (PathBuf, i64, i64);
static LOCKS: LazyLock<Mutex<HashMap<Key, Weak<AsyncMutex<()>>>>> = LazyLock::new(Default::default);

pub(super) async fn recover(
    db: &Db,
    remote: &wire::Remote,
    pid: i64,
    cid: i64,
    failed: &str,
    uid: &str,
    enterprise: &str,
) -> Result<vault::Snapshot> {
    let lock = {
        let mut locks = LOCKS.lock().map_err(|_| changed())?;
        locks.retain(|_, v| v.strong_count() != 0);
        let weak = locks.entry((db.path.clone(), pid, cid)).or_default();
        weak.upgrade().unwrap_or_else(|| {
            let next = Arc::new(AsyncMutex::new(()));
            *weak = Arc::downgrade(&next);
            next
        })
    };
    let _guard = lock.lock().await;
    let snapshot = db.run(false, move |c| vault::read(c, pid)).await?;
    let row = snapshot.select(Some(cid))?.remove(0);
    let prior = snapshot.open(&row)?;
    if prior.uid != uid || prior.enterprise != enterprise {
        return Err(changed());
    }
    if prior.token.as_str() != failed {
        return Ok(snapshot);
    }
    let next = match remote.refresh(prior).await {
        Err(err) if err.0.as_u16() == 401 => {
            db.run(true,move |c|{
                snapshot.verify(c)?;
                c.execute("UPDATE provider_credentials SET status='needs_reauth' WHERE provider_id=? AND id=? AND token_ref='ccwb1'",params![pid,cid])?;
                Ok(())
            }).await?;
            return Err(err);
        }
        other => other?,
    };
    db.run(true, move |c| snapshot.renew(c, &row, &next)).await
}

pub(crate) async fn recover_send(
    db: &Db,
    pid: i64,
    cid: i64,
    failed: &str,
    uid: &str,
    enterprise: &str,
) -> Result<()> {
    recover(
        db,
        &wire::Remote::default(),
        pid,
        cid,
        failed,
        uid,
        enterprise,
    )
    .await
    .map(|_| ())
}
