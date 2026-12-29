//! Disabled admission preview: use the exact Store writer as a read fence without
//! starting an Immediate transaction or touching the Store write epoch.
use super::*;
use std::panic::{AssertUnwindSafe,catch_unwind};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Stamp {
    pub(crate) epoch: u64,
    pub(crate) version: i64,
}

fn stale() -> Fault { fail(409,"只读宿主快照已失效") }

impl Db {
    pub(crate) async fn observe_ordinary_admission<T: Send + 'static>(
        &self, expect: Option<Stamp>,
        projection: impl FnOnce(&Connection, &SessionBook) -> Result<T> + Send + 'static,
    ) -> Result<(T,Stamp)> {
        let book=self.session_book();
        if !book.tracked(){return Err(fail(403,"只允许受管本机的真实 Store"));}
        let lane=self.write.clone().ok_or_else(||fail(403,"缺少受管 Store writer"))?;
        let permit=tokio::time::timeout(Duration::from_millis(850),lane.permits.clone().acquire_owned())
            .await.map_err(|_|fail(503,"只读快照排队超时"))?.map_err(|_|fail(503,"Store 已关闭"))?;
        let epoch=self.write_epoch.clone();
        tokio::task::spawn_blocking(move|| {
            let _guard=permit;
            let conn=lane.connections.lock().map_err(|_|fail(503,"Store writer 不可用"))?.pop();
            let mut writer=Lease(lane,conn);
            let c=writer.1.as_mut().ok_or_else(||fail(503,"Store writer 已退役"))?;
            if !c.is_autocommit(){writer.1.take();return Err(fail(503,"Store writer 状态异常"));}
            let saved=c.pragma_query_value(None,"query_only",|r|r.get::<_,bool>(0))?;
            if saved {writer.1.take();return Err(fail(503,"Store writer 状态异常"));}
            if c.pragma_update(None,"query_only",true).is_err(){
                writer.1.take();return Err(fail(503,"无法启用只读限定"));
            }
            let result=catch_unwind(AssertUnwindSafe(|| -> Result<(T,Stamp)> {
                let stamp=|| -> Result<Stamp> {
                    let epoch=epoch.load(Ordering::Acquire);
                    if epoch==u64::MAX{return Err(stale());}
                    Ok(Stamp{epoch,version:writer_data_version(c)?})
                };
                // Compare data_version on this exact, still-leased writer.
                // Do not compare it with a different reader's local counter.
                let before=stamp()?;
                if expect.is_some_and(|s|s!=before){return Err(stale());}
                let tx=c.unchecked_transaction()?; // DEFERRED + query_only; no SQL writer lock
                let value=projection(&tx,&book);
                tx.rollback()?; // no COMMIT branch or SessionDelta publication
                if before!=stamp()?{return Err(stale());} // includes external WAL commits during read
                Ok((value?,before))
            }));
            // Explicitly restore the connection on normal and unwind paths.
            // A suspect connection is discarded rather than returned to Store.
            let restored=c.is_autocommit()
                && c.pragma_update(None,"query_only",false).is_ok()
                && c.pragma_query_value(None,"query_only",|r|r.get::<_,bool>(0)).is_ok_and(|b|!b);
            if !restored {writer.1.take();return Err(fail(503,"无法恢复 Store writer"));}
            match result {Ok(v)=>v,Err(_)=>Err(fail(503,"只读快照中断"))}
        }).await.map_err(|_|fail(503,"Store 只读任务中断"))?
    }
}
