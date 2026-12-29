//! 事件合并与稀疏巡检。只接受已登记项目、已启用状态；不会自动为新项目建库。
use super::{Hub, JOBS, LIFE, Result, admitting, lifecycle::Kind, save, shutdown_requested, start, state};
use crate::{
    store::{Db, json},
    symbol_worker::safe_root,
};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::mpsc,
    time::{Instant, MissedTickBehavior, interval_at},
};
static DIRTY: OnceLock<mpsc::Sender<PathBuf>> = OnceLock::new();
const REFRESH: Duration = Duration::from_secs(600);
const COALESCE: Duration = Duration::from_secs(2);
pub fn changed(dir: &Path) {
    if admitting() && let Some(tx) = DIRTY.get() {
        let _ = tx.try_send(dir.to_path_buf());
    }
}
#[derive(Clone, Copy)]
enum Mode {
    Startup,
    Periodic,
    AfterEdit,
}
fn probe(ws: PathBuf, kind: Mode, hub: Hub, rt: tokio::runtime::Handle) -> Result<bool> {
    if !admitting() || !safe_root(&ws) {
        return Ok(false);
    }
    let db = ws.join(".chatcoder/index_state.db");
    if !db.exists() && !ws.join(".chatcoder/symbols.db").exists() {
        return Ok(false);
    }
    let guard = JOBS.lock().unwrap();
    if !admitting() { return Ok(false); }
    if guard.contains_key(&ws) {
        return Ok(true);
    }
    let snapshot = state(&ws)?;
    let active = snapshot["enabled"] == true;
    let status = snapshot["status"].as_str().unwrap_or("");
    if matches!(status, "queued" | "scanning" | "parsing" | "indexing") {
        let last = [db.clone(), db.with_file_name("index_state.db-wal")]
            .into_iter()
            .filter_map(|p| p.metadata().ok()?.modified().ok())
            .max();
        if active
            && last.is_some_and(|m| m.elapsed().is_ok_and(|age| age >= Duration::from_secs(180)))
            && admitting() // spawn_blocking may outlive abortion of the polling task.
        {
            let _ = save(
                &ws,
                json!({"status":"error","progress":0,"worker_pid":"","job_id":"","error":"上次索引未完成（应用重启），请手动重建"}),
                None,
            )?;
        }
        return Ok(false);
    }
    drop(guard);
    if !active || matches!(kind, Mode::Startup) || !matches!(status, "ready" | "cancelled") {
        return Ok(false);
    }
    if matches!(kind, Mode::Periodic) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs_f64();
        if snapshot["last_updated"]
            .as_f64()
            .is_some_and(|m| now - m < REFRESH.as_secs_f64())
        {
            return Ok(false);
        }
    }
    // 在入队临界区重新核对开关，优先尊重手工停用。
    start(ws, false, hub, rt, true, None)?;
    Ok(false)
}
async fn pass(db: &Db, hub: &Hub, kind: Mode, wanted: &mut HashMap<PathBuf, Instant>) {
    if !admitting() { return; }
    let now = Instant::now();
    let Ok(roots) = db
        .run(false, |c| {
            Ok(
                c.prepare("SELECT DISTINCT path FROM projects WHERE archived=0 AND path<>''")?
                    .query_map([], |r| r.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?,
            )
        })
        .await
    else {
        return;
    };
    let mut ready: Vec<_> = roots.into_iter().map(PathBuf::from).collect();
    if matches!(kind, Mode::AfterEdit) {
        ready.retain(|w| wanted.get(w).is_some_and(|d| *d <= now));
        wanted.retain(|_, d| *d > now);
    }
    for ws in ready {
        if !admitting() { return; }
        let Some(ticket) = LIFE.reserve(Kind::Blocking) else { return; };
        let handle = tokio::runtime::Handle::current();
        let events = hub.clone();
        let copy = ws.clone();
        let busy = tokio::task::spawn_blocking(move || {
            let outcome = probe(copy, kind, events, handle);
            ticket.finish();
            outcome
        }).await;
        if matches!(kind, Mode::AfterEdit) && matches!(busy, Ok(Ok(true))) {
            wanted.insert(ws, Instant::now() + COALESCE);
        }
    }
}
pub(super) fn launch(db: Db, hub: Hub) {
    if !db.writable()
        || std::env::var("SYMBOL_INDEX_AUTO_UPDATE")
            .ok()
            .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "false" | "0" | "off"))
    {
        return;
    }
    let Some(ticket) = LIFE.reserve(Kind::Poller) else { return; };
    let (tx, mut rx) = mpsc::channel(64);
    if DIRTY.set(tx).is_err() {
        ticket.finish();
        return;
    }
    let key = ticket.expecting_task();
    let mut close = LIFE.closing();
    let task = tokio::spawn(async move {
        let mut wanted = HashMap::new();
        let mut tick = interval_at(Instant::now() + REFRESH, REFRESH);
        tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        pass(&db, &hub, Mode::Startup, &mut wanted).await;
        loop {
            let at = wanted
                .values()
                .copied()
                .min()
                .unwrap_or_else(|| Instant::now() + REFRESH);
            tokio::select! {
              _=shutdown_requested(&mut close)=>break,
              Some(path)=rx.recv()=>{if wanted.len()<128||wanted.contains_key(&path){wanted.insert(path,Instant::now()+COALESCE);}},
              _=tick.tick()=>pass(&db,&hub,Mode::Periodic,&mut wanted).await,
              _=tokio::time::sleep_until(at), if !wanted.is_empty()=>{
                  pass(&db,&hub,Mode::AfterEdit,&mut wanted).await;
                  let later=Instant::now();
                  for when in wanted.values_mut(){if *when<=later{*when=later+COALESCE}}
              }
            }
        }
        ticket.finish();
    });
    key.attach(task);
}


#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn already_scheduled_probe_does_not_modify_stale_state_when_closed() {
        use std::fs::{File, FileTimes};
        let root = tempfile::tempdir().unwrap();
        let ws = root.path().to_path_buf();
        save(&ws, json!({"status":"indexing","enabled":1,"job_id":42,"worker_pid":123}), None).unwrap();
        let old = SystemTime::now() - Duration::from_secs(360);
        let db = ws.join(".chatcoder/index_state.db");
        for path in [&db, &db.with_file_name("index_state.db-wal")] {
            if path.exists() {
                File::options().write(true).open(path).unwrap()
                    .set_times(FileTimes::new().set_modified(old)).unwrap();
            }
        }
        assert!(!admitting());
        let before = std::fs::read(&db).unwrap();
        assert_eq!(state(&ws).unwrap()["status"], "indexing");
        let rt = tokio::runtime::Handle::current();
        let work = ws.clone();
        let result = tokio::task::spawn_blocking(move || probe(work, Mode::Startup, Hub::default(), rt))
            .await.unwrap().unwrap();
        assert!(!result);
        assert_eq!(state(&ws).unwrap()["status"], "indexing");
        assert_eq!(std::fs::read(&db).unwrap(), before);
    }
}
