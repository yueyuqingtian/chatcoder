//! Synthetic SQLite + exact semaphore contention, with no production database or network.
use super::*;
use tokio::time::timeout;
fn fixture() -> Db {
    let writer = Connection::open_in_memory().unwrap();
    writer
        .execute_batch("CREATE TABLE log(id INTEGER PRIMARY KEY, value TEXT NOT NULL);")
        .unwrap();
    Db {
        metrics: Default::default(),
        read_cancellation: Default::default(),
        waiting_writes: Arc::default(),
        write_epoch: Arc::default(),
        read: Lane::new(vec![Connection::open_in_memory().unwrap()]),
        write: Some(Lane::new(vec![writer])),
        path: PathBuf::new(),
        wal: false,
    }
}
#[tokio::test]
async fn owned_write_receipt_only_runs_after_a_successful_commit() {
    let db=fixture();
    db.run(true,|c|{
        c.execute_batch("CREATE TABLE owner(id INTEGER PRIMARY KEY);
            CREATE TABLE dependent(id INTEGER PRIMARY KEY REFERENCES owner(id) DEFERRABLE INITIALLY DEFERRED);")?;
        Ok(())
    }).await.unwrap();
    // Foreign keys must be enabled outside the transaction, at connection setup.
    db.write.as_ref().unwrap().connections.lock().unwrap()[0].execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    let receipts=Arc::new(AtomicUsize::new(0));
    let failed=receipts.clone();
    let result=db.run_owned_write_then(|c,_,_|{
        c.execute("INSERT INTO dependent VALUES(7)",[])?;
        Ok(())
    },move |_|{failed.fetch_add(1,Ordering::SeqCst);},|v|v).await;
    assert!(result.is_err());
    assert_eq!(receipts.load(Ordering::SeqCst),0);
    let passed=receipts.clone();
    db.run_owned_write_then(|c,_,_|{
        c.execute("INSERT INTO owner VALUES(7)",[])?;
        c.execute("INSERT INTO dependent VALUES(7)",[])?;
        Ok(())
    },move |_|{passed.fetch_add(1,Ordering::SeqCst);},|v|v).await.unwrap();
    assert_eq!(receipts.load(Ordering::SeqCst),1);
}

async fn queued(db: &Db, n: usize) {
    timeout(Duration::from_millis(700), async {
        while db.pending() != n {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("expected waiting writes");
}
#[tokio::test]
async fn executing_is_not_pending_and_waiters_survive_caller_cancellation() {
    let db = fixture();
    let writer = db.clone();
    let (entered, confirmed) = tokio::sync::oneshot::channel();
    let (release, gate) = std::sync::mpsc::channel();
    let active = tokio::spawn(async move {
        writer
            .run(true, move |c| {
                c.execute("INSERT INTO log VALUES(1,'active')", [])?;
                entered.send(()).unwrap();
                gate.recv_timeout(Duration::from_secs(4)).unwrap();
                Ok(())
            })
            .await
    });
    confirmed.await.unwrap();
    assert_eq!(db.pending(), 0);
    let mut tasks = vec![];
    for id in 2..=5 {
        let owner = db.clone();
        tasks.push(tokio::spawn(async move {
            owner
                .run(true, move |c| {
                    c.execute("INSERT INTO log VALUES(?1,'queued')", [id])?;
                    Ok(())
                })
                .await
        }));
    }
    queued(&db, 4).await;
    println!("ACTIVE=1 PENDING={}", db.pending());
    let cancelled = tasks.pop().unwrap();
    cancelled.abort();
    assert!(cancelled.await.unwrap_err().is_cancelled());
    assert_eq!(db.pending(), 3);
    // The blocker still owns the actual SQLite transaction even if its caller goes away.
    active.abort();
    assert!(active.await.unwrap_err().is_cancelled());
    assert_eq!(db.pending(), 3);
    let n = db
        .run(false, |c| {
            Ok(c.query_row("SELECT 42", [], |r| r.get::<_, i64>(0))?)
        })
        .await
        .unwrap();
    assert_eq!(n, 42);
    assert_eq!(db.pending(), 3);
    release.send(()).unwrap();
    for t in tasks {
        t.await.unwrap().unwrap();
    }
    assert_eq!(db.pending(), 0);
    let results = db
        .run(true, |c| rows(c, "SELECT id FROM log ORDER BY id", []))
        .await
        .unwrap();
    assert_eq!(
        results,
        vec![
            json!({"id":1}),
            json!({"id":2}),
            json!({"id":3}),
            json!({"id":4})
        ]
    );
}
#[tokio::test]
async fn no_phantom_pending_on_busy_closed_readonly_or_rollback() {
    let mut db = fixture();
    let permits = db.write.as_ref().unwrap().permits.clone();
    let held = permits.clone().acquire_owned().await.unwrap();
    let owner = db.clone();
    let wait = tokio::spawn(async move {
        owner
            .run(true, |_| -> Result<()> { panic!("timed out write ran") })
            .await
    });
    queued(&db, 1).await;
    assert_eq!(wait.await.unwrap().unwrap_err().0, 503);
    assert_eq!(db.pending(), 0);
    drop(held);
    let err = db
        .run(true, |c| -> Result<()> {
            c.execute("INSERT INTO log VALUES(1,'rollback')", [])?;
            Err(fail(409, "synthetic rollback"))
        })
        .await
        .unwrap_err();
    assert_eq!(err.0, 409);
    assert_eq!(db.pending(), 0);
    let n = db
        .run(true, |c| {
            Ok(c.query_row("SELECT count(*) FROM log", [], |row| row.get::<_, i64>(0))?)
        })
        .await
        .unwrap();
    assert_eq!(n, 0);
    assert_eq!(permits.available_permits(), 1);
    let hold = permits.clone().acquire_owned().await.unwrap();
    let owner = db.clone();
    let wait = tokio::spawn(async move {
        owner
            .run(true, |_| -> Result<()> { panic!("closed write ran") })
            .await
    });
    queued(&db, 1).await;
    permits.close();
    assert_eq!(wait.await.unwrap().unwrap_err().0, 503);
    drop(hold);
    assert_eq!(db.pending(), 0);
    db.write = None;
    assert_eq!(db.run(true, |_| Ok(())).await.unwrap_err().0, 403);
    assert_eq!(db.pending(), 0);
}
#[tokio::test]
async fn queued_reads_are_not_counted_as_pending_writes() {
    let db = fixture();
    let read = db.read.permits.clone().acquire_owned().await.unwrap();
    let owner = db.clone();
    let mut pending = std::pin::pin!(owner.run(false, |_| Ok(())));
    std::future::poll_fn(|cx| {
        assert!(pending.as_mut().poll(cx).is_pending());
        std::task::Poll::Ready(())
    })
    .await;
    assert_eq!(db.pending(), 0);
    drop(read);
    pending.await.unwrap();
    assert_eq!(db.pending(), 0);
}

#[tokio::test]
async fn encoding_cannot_hold_a_write_slot() {
    let db = fixture();
    let probe = db.clone();
    let result = db
        .run_then(
            true,
            |c| {
                c.execute("INSERT INTO log(value) VALUES ('ok')", [])?;
                Ok(7)
            },
            move |n| {
                let writer = probe.write.as_ref().unwrap();
                assert_eq!(writer.permits.available_permits(), 1);
                let pool = writer.connections.lock().unwrap();
                let persisted: i64 = pool[0]
                    .query_row("SELECT count(*) FROM log", [], |r| r.get(0))
                    .unwrap();
                (n, persisted)
            },
        )
        .await
        .unwrap();
    assert_eq!(result, (7, 1));
}

// plan-20261217-kernel：精确在读事务内卡住工作线程，然后取消外层 HTTP 任务。
// 下一位借用者也执行超过一个进度回调间隔的查询，排除跨借期误中断。
#[tokio::test]
async fn cancelled_reads_yield_the_lease_without_interrupting_later_queries() {
    use crate::supervisor::{Supervisor, scoped_read};
    const SUM: &str = "WITH RECURSIVE i(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM i WHERE n<100000) SELECT sum(n) FROM i";
    for close in [false, true] {
        let db = fixture();
        let host = Supervisor::default();
        let owner = db.clone();
        let caller = host.clone();
        let (entered, ready) = tokio::sync::oneshot::channel();
        let (release, gate) = std::sync::mpsc::channel();
        let (observed, outcome) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            scoped_read(
                &caller,
                owner.run(false, move |c| {
                    entered.send(()).unwrap();
                    gate.recv_timeout(Duration::from_secs(4)).unwrap();
                    let result = c.query_row(SUM, [], |row| row.get::<_, i64>(0));
                    observed
                        .send(result.as_ref().err().and_then(|e| e.sqlite_error_code()))
                        .unwrap();
                    Ok(result?)
                }),
            )
            .await
        });
        ready.await.unwrap();
        if close {
            host.close();
            release.send(()).unwrap();
            assert_eq!(task.await.unwrap().unwrap_err().0, 503);
        } else {
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
            release.send(()).unwrap();
        }
        assert_eq!(
            outcome.await.unwrap(),
            Some(rusqlite::ErrorCode::OperationInterrupted)
        );
        let sum = db
            .run(false, |c| Ok(c.query_row(SUM, [], |r| r.get::<_, i64>(0))?))
            .await
            .unwrap();
        assert_eq!(sum, 5_000_050_000);
        let metrics = db.read_cancellation.snapshot();
        assert_eq!(metrics["interrupted"], 1);
        assert_eq!(metrics["abandoned"], if close { 0 } else { 1 });
        assert_eq!(metrics["unhook_errors"], 0);
        assert_eq!(db.read.permits.available_permits(), 1);
    }
}

// 写事务已经开始：即便上层只读请求被撤销，也不能中断已获准的提交。
#[tokio::test]
async fn detached_writes_still_commit_once_and_reads_never_inherit_an_old_hook() {
    use crate::supervisor::{Supervisor, scoped_read};
    let db = fixture();
    let host = Supervisor::default();
    let owner = db.clone();
    let (entered, ready) = tokio::sync::oneshot::channel();
    let (release, gate) = std::sync::mpsc::channel();
    let task =
        tokio::spawn(async move {
            scoped_read(&host, owner.run(true, move |c| {
            entered.send(()).unwrap();
            gate.recv_timeout(Duration::from_secs(4)).unwrap();
            c.execute("WITH RECURSIVE i(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM i WHERE n<8000)
                       INSERT INTO log(value) SELECT n FROM i", [])?;
            Ok(())
        })).await
        });
    ready.await.unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    release.send(()).unwrap();
    let n = db
        .run(true, |c| {
            Ok(c.query_row("SELECT count(*) FROM log", [], |r| r.get::<_, i64>(0))?)
        })
        .await
        .unwrap();
    assert_eq!(n, 8000);
    assert_eq!(db.read_cancellation.snapshot()["abandoned"], 0);
    assert_eq!(db.read_cancellation.snapshot()["interrupted"], 0);
    assert_eq!(db.pending(), 0);
}

#[tokio::test]
async fn failed_reads_do_not_count_as_abandoned_or_leave_a_callback() {
    use crate::supervisor::{Supervisor, scoped_read};
    let db = fixture();
    let host = Supervisor::default();
    let err = scoped_read(
        &host,
        db.run(false, |_| -> Result<()> {
            Err(fail(404, "合成缺失记录"))
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(err.0, 404);
    let sum = db.run(false, |c| Ok(c.query_row(
        "WITH RECURSIVE i(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM i WHERE n<8000) SELECT sum(n) FROM i",
        [], |row| row.get::<_, i64>(0))?)).await.unwrap();
    assert_eq!(sum, 32_004_000);
    assert_eq!(db.read_cancellation.snapshot()["abandoned"], 0);
    assert_eq!(db.read_cancellation.snapshot()["unhook_errors"], 0);
    assert_eq!(db.read.permits.available_permits(), 1);
}

// plan-20261217-kernel W08：停止信号属于提交后的动作，不依赖 HTTP 客户端继续在线。
#[tokio::test]
async fn committed_signal_survives_disconnect_and_rollback_sends_nothing() {
    let db = fixture();
    let owner = db.clone();
    let probe = db.clone();
    let (entered, ready) = tokio::sync::oneshot::channel();
    let (release, gate) = std::sync::mpsc::channel();
    let (notify, delivered) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        owner.run_then(
            true,
            move |c| {
                c.execute("INSERT INTO log(value) VALUES ('intent')", [])?;
                entered.send(()).unwrap();
                gate.recv_timeout(Duration::from_secs(4)).unwrap();
                Ok(())
            },
            move |()| {
                let writer = probe.write.as_ref().unwrap();
                assert_eq!(writer.permits.available_permits(), 1);
                let pool = writer.connections.lock().unwrap();
                let total = pool[0].query_row("SELECT count(*) FROM log", [], |r| r.get::<_,i64>(0)).unwrap();
                notify.send(total).unwrap();
            },
        ).await
    });
    ready.await.unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    release.send(()).unwrap();
    assert_eq!(timeout(Duration::from_secs(4), delivered).await.unwrap().unwrap(), 1);
    let err = db.run_then(true, |_| -> Result<()> { Err(fail(409, "合成拒绝")) },
        |()| -> () { panic!("rollback must not emit a stop signal") }).await.unwrap_err();
    assert_eq!(err.0, 409);
}
