use super::*;
use std::sync::atomic::Ordering;
use tokio::sync::Mutex as AsyncMutex;

fn fixture()->(tempfile::TempDir,Db) {
    let fd=tempfile::tempdir().unwrap();
    let db=Db::start(fd.path().join("ordinary-fence-fixture.sqlite3"),true,true,false).unwrap();
    (fd,db)
}
fn count(path:&PathBuf)->i64 {
    let c=Connection::open_with_flags(path,OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    c.query_row("SELECT COUNT(*) FROM scope_fixture",[],|r|r.get(0)).unwrap()
}
async fn add_table(db:&Db) {
    db.run(true,|c|{c.execute("CREATE TABLE scope_fixture(marker INTEGER)",[])?;Ok(())}).await.unwrap();
}
fn pin(view:Arc<AsyncMutex<u64>>,want:u64)->Result<tokio::sync::OwnedMutexGuard<u64>> {
    let lease=view.try_lock_owned().map_err(|_|fail(409,"会话绑定已失效"))?;
    if *lease!=want{return Err(fail(409,"会话绑定已失效"));}
    Ok(lease)
}

#[tokio::test(flavor="multi_thread",worker_threads=2)]
async fn rechecks_generation_after_actually_waiting_for_product_writer(){
    let (_fd,db)=fixture();
    add_table(&db).await;
    let view=Arc::new(AsyncMutex::new(1_u64));
    let queued=db.write.as_ref().unwrap().permits.clone().acquire_owned().await.unwrap();
    let running=db.clone();
    let lens=view.clone();
    let j=tokio::spawn(async move{
        running.run_owned_write_pinned_then(move||pin(lens,1),|c,_,_| {
            c.execute("INSERT INTO scope_fixture VALUES(1)",[])?;Ok(())
        }, |_|{},|v|v).await
    });
    tokio::time::timeout(Duration::from_millis(400),async{
        while db.pending()==0 {tokio::task::yield_now().await;}
    }).await.expect("fenced write actually waiting behind writer");
    *view.lock().await=2;
    drop(queued);
    assert_eq!(j.await.unwrap().unwrap_err().0.as_u16(),409);
    assert_eq!(count(&db.path),0);
}
#[tokio::test(flavor="multi_thread",worker_threads=2)]
async fn owned_fence_covers_durable_commit_and_receipt_even_if_revocation_is_waiting(){
    let (_fd,db)=fixture();
    add_table(&db).await;
    let view=Arc::new(AsyncMutex::new(1_u64));
    let first=view.clone();
    let at_write=view.clone();
    let in_receipt=view.clone();
    let durable=db.path.clone();let durable_after=durable.clone();
    let (writing,entered)=tokio::sync::oneshot::channel();
    let (release,hold)=std::sync::mpsc::channel();
    let acknowledged=Arc::new(std::sync::atomic::AtomicBool::new(false));
    let ack=acknowledged.clone();
    let running=db.clone();
    let task=tokio::spawn(async move{
        running.run_owned_write_pinned_then(move||pin(first,1),move|c,_,_|{
            assert!(at_write.try_lock().is_err(),"pin required throughout SQL write");
            c.execute("INSERT INTO scope_fixture VALUES(1)",[])?;
            assert_eq!(count(&durable),0,"external reader must see precommit state");
            writing.send(()).unwrap();
            hold.recv_timeout(Duration::from_secs(3)).unwrap();
            Ok(4)
        },move |seq|{
            assert_eq!(*seq,4);
            assert!(in_receipt.try_lock().is_err(),"pin must survive through commit");
            assert_eq!(count(&durable_after),1);
            ack.store(true,Ordering::Release);
        },|v|v).await
    });
    entered.await.unwrap();
    let (polling,poll_started)=tokio::sync::oneshot::channel();
    let revoker=view.clone();
    let revoke=tokio::spawn(async move {
        let mut blocked=Box::pin(revoker.lock_owned());
        let initially_pending=std::future::poll_fn(|cx| std::task::Poll::Ready(blocked.as_mut().poll(cx).is_pending())).await;
        polling.send(initially_pending).unwrap();
        if initially_pending { *blocked.await = 2; }
    });
    assert!(poll_started.await.unwrap());
    release.send(()).unwrap();
    assert_eq!(task.await.unwrap().unwrap(),4);
    revoke.await.unwrap();
    assert!(acknowledged.load(Ordering::Acquire));assert_eq!(*view.lock().await,2);
    assert_eq!(count(&db.path),1);
}
struct ObserveRollback{
    _lease:tokio::sync::OwnedMutexGuard<u64>,
    path:PathBuf,
    rolled_back:Arc<std::sync::atomic::AtomicBool>,
}
impl Drop for ObserveRollback{
    fn drop(&mut self){
        let c=Connection::open(&self.path).unwrap();
        // A fresh writable connection can begin IMMEDIATE only after the earlier rollback
        // released its writer. Checking rows alone would only prove snapshot isolation.
        c.busy_timeout(Duration::from_millis(0)).unwrap();
        c.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert_eq!(c.query_row("SELECT COUNT(*) FROM scope_fixture",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        c.execute_batch("ROLLBACK").unwrap();
        self.rolled_back.store(true,Ordering::Release);
    }
}
#[tokio::test(flavor="multi_thread",worker_threads=2)]
async fn fence_is_released_after_failed_transaction_rolls_back_and_no_receipt_publishes(){
    let (_fd,db)=fixture();
    add_table(&db).await;
    let view=Arc::new(AsyncMutex::new(1_u64));
    let local=view.clone();
    let rolled=Arc::new(std::sync::atomic::AtomicBool::new(false));
    let got_rollback=rolled.clone();
    let path=db.path.clone();
    let result=db.run_owned_write_pinned_then(move||{
        Ok(ObserveRollback{_lease:pin(local,1)?,path,rolled_back:got_rollback})
    },|c,_,_|{
        c.execute("INSERT INTO scope_fixture VALUES(1)",[])?;
        Err::<i64,_>(fail(409,"synthetic rejection"))
    },|_|panic!("rolled-back transaction must not publish a receipt"),|v|v).await;
    assert_eq!(result.unwrap_err().0.as_u16(),409);
    assert!(rolled.load(Ordering::Acquire));
    *view.lock().await=2;
    let expired=db.run_owned_write_pinned_then(move||pin(view,1),|c,_,_|{
        c.execute("INSERT INTO scope_fixture VALUES(2)",[])?;Ok(1)
    },|_|panic!("old generation must not publish"),|v|v).await;
    assert_eq!(expired.unwrap_err().0.as_u16(),409);
    assert_eq!(count(&db.path),0);
}
