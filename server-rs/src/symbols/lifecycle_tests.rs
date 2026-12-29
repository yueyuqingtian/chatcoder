//! Same-code close tests with no global signals, real accounts, or real workspaces.
use super::*;
use crate::symbols::{
    Exit, Job, StopReason, WorkerEnd, child, finish_child, shutdown_requested, stop_workspace,
};
use crate::ws::Hub;
use std::{fs, path::Path, process::Stdio, sync::atomic::AtomicBool};
use tokio::{process::Command, sync::oneshot, time::timeout};

fn lifetime() -> Arc<Lifecycle> {
    let scope = Arc::new(Lifecycle::new());
    scope.open();
    scope
}

#[tokio::test]
async fn zero_work_has_a_confirmed_report_and_cannot_reopen() {
    let scope = lifetime();
    let start = Instant::now();
    scope.close();
    scope.open();
    assert!(scope.reserve(Kind::Worker).is_none());
    let report = scope.wait_report_from(start, Duration::from_secs(1)).await;
    assert_eq!(report["all_confirmed"], true, "{report}");
    assert_eq!(report["pending_tasks"], 0);
    assert_eq!(report["poller"], "not_started");
}

#[tokio::test]
async fn close_includes_prewrite_reservation_before_task_attachment() {
    let scope = lifetime();
    let (reserved, ready) = oneshot::channel();
    let (resume, release) = oneshot::channel();
    let held = scope.clone();
    let before_close = tokio::spawn(async move {
        let ticket = held.reserve(Kind::Worker).unwrap();
        reserved.send(()).unwrap();
        release.await.unwrap();
        let key = ticket.expecting_task();
        let late = tokio::spawn(async move {
            ticket.worker_proof(WorkerProof::QueuedCancelled);
            ticket.finish();
        });
        key.attach(late);
    });
    ready.await.unwrap();
    let deadline_start = Instant::now();
    scope.close();
    assert!(scope.reserve(Kind::Worker).is_none());
    let report = scope
        .wait_report_from(deadline_start, Duration::from_millis(10))
        .await;
    assert_eq!(report["timed_out"], true, "{report}");
    assert_eq!(report["all_confirmed"], false);
    assert_eq!(report["unconfirmed_workers"], 1);
    assert_eq!(report["queued_cancelled"], 0);
    resume.send(()).unwrap();
    before_close.await.unwrap();
    let report = scope
        .wait_report_from(Instant::now(), Duration::from_secs(1))
        .await;
    assert_eq!(report["queued_cancelled"], 1, "{report}");
    assert_eq!(report["all_confirmed"], true, "{report}");
}

#[tokio::test]
async fn workspace_disable_detaches_display_entry_but_not_its_retiring_task() {
    let scope = lifetime();
    let scratch = tempfile::tempdir().unwrap();
    let ws = scratch.path().to_owned();
    let marker = ws.join("retiring-worker-ready");
    let mut process = owned_fixture(Some(&marker));
    wait_fixture_running(&mut process, &marker).await;
    let (sender, receiver) = oneshot::channel();
    let (interrupt_seen, seen) = oneshot::channel();
    let (finish, completion) = oneshot::channel();
    let (_tx, done) = watch::channel::<Option<Exit>>(None);
    let workspace_view = Mutex::new(std::collections::HashMap::new());
    workspace_view.lock().unwrap().insert(
        ws.clone(),
        Job {
            id: 1,
            stop: Some(sender),
            done,
            owner: None,
            spawned: Arc::new(AtomicBool::new(true)),
        },
    );
    let ticket = scope.reserve(Kind::Worker).unwrap();
    let key = ticket.expecting_task();
    key.attach(tokio::spawn(async move {
        assert!(matches!(receiver.await, Ok(StopReason::Workspace)));
        interrupt_seen.send(()).unwrap();
        completion.await.unwrap();
        assert!(
            process.try_wait().unwrap().is_none(),
            "the detached worker still owns a live OS handle"
        );
        let (exit, proof) = finish_child(&mut process, None, false).await;
        assert!(exit.confirmed && !exit.requested && proof == WorkerProof::WaitedAfterCancel);
        ticket.worker_proof(proof);
        ticket.finish();
    }));
    let body = stop_workspace(&scope, &workspace_view, &ws).unwrap();
    assert_eq!(body["status"], "off");
    assert!(workspace_view.lock().unwrap().is_empty());
    seen.await.unwrap();
    scope.close();
    let early = scope
        .wait_report_from(Instant::now(), Duration::from_millis(10))
        .await;
    assert_eq!(early["unconfirmed_workers"], 1, "{early}");
    assert_eq!(early["all_confirmed"], false);
    finish.send(()).unwrap();
    let settled = scope
        .wait_report_from(Instant::now(), Duration::from_secs(1))
        .await;
    assert_eq!(settled["waited_after_cancel"], 1, "{settled}");
    assert_eq!(settled["all_confirmed"], true);
}

#[tokio::test]
async fn production_child_with_preclosed_scope_cancels_before_spawn() {
    let scope = lifetime();
    let (hold, recv) = oneshot::channel();
    let closer = scope.closing();
    scope.close();
    let scratch = tempfile::tempdir().unwrap();
    let spawned = AtomicBool::new(false);
    let (end, proof) = child(
        scratch.path(),
        1,
        false,
        &Hub::default(),
        recv,
        closer,
        None,
        &spawned,
    )
    .await;
    assert!(matches!(end, WorkerEnd::Stop(_, StopReason::Shutdown)));
    assert!(proof == WorkerProof::QueuedCancelled);
    assert!(!spawned.load(std::sync::atomic::Ordering::Acquire));
    assert!(!scratch.path().join(".chatcoder").exists());
    drop(hold);
}

#[tokio::test]
async fn cooperative_poller_and_blocking_ticket_share_one_absolute_deadline() {
    let scope = lifetime();
    let (entered, reached) = oneshot::channel();
    let (release, hold) = std::sync::mpsc::channel();
    let probe = scope.reserve(Kind::Blocking).unwrap();
    let blocker = tokio::task::spawn_blocking(move || {
        entered.send(()).unwrap();
        hold.recv_timeout(Duration::from_secs(3)).unwrap();
        probe.finish();
    });
    let poller = scope.reserve(Kind::Poller).unwrap();
    let key = poller.expecting_task();
    key.attach(tokio::spawn(async move {
        blocker.await.unwrap();
        poller.finish();
    }));
    reached.await.unwrap();
    let started = Instant::now();
    scope.close();
    assert!(scope.reserve(Kind::Blocking).is_none());
    let report = scope
        .wait_report_from(started, Duration::from_millis(10))
        .await;
    assert_eq!(report["timed_out"], true, "{report}");
    assert_eq!(report["pending_blocking"], 1);
    assert_eq!(report["pending_tasks"], 2);
    assert_eq!(report["poller"], "unconfirmed");
    assert_eq!(report["all_confirmed"], false);
    let second = scope
        .wait_report_from(started, Duration::from_millis(10))
        .await;
    assert_eq!(second["timed_out"], true);
    release.send(()).unwrap();
    let final_report = scope
        .wait_report_from(Instant::now(), Duration::from_secs(1))
        .await;
    assert_eq!(final_report["all_confirmed"], true, "{final_report}");
    assert_eq!(final_report["poller"], "joined");
}

#[tokio::test]
async fn no_receipt_and_prior_unknown_cannot_be_reported_as_exited() {
    let scope = lifetime();
    let earlier = scope.reserve(Kind::Worker).unwrap();
    earlier.worker_proof(WorkerProof::Unconfirmed);
    earlier.finish();
    let lost = scope.reserve(Kind::Worker).unwrap();
    scope.close();
    drop(lost);
    let report = scope
        .wait_report_from(Instant::now(), Duration::from_secs(1))
        .await;
    assert_eq!(report["all_confirmed"], false, "{report}");
    assert_eq!(report["timed_out"], false);
    assert_eq!(report["prior_unconfirmed_workers"], 1);
    assert_eq!(report["unconfirmed_workers"], 1);
    assert_eq!(report["failed_tasks"], 1);
    assert_eq!(report["queued_cancelled"], 0);
    assert_eq!(report["waited_after_cancel"], 0);
}

#[test]
fn owned_wait_fixture() {
    if let Some(marker) = std::env::var_os("CHATCODER_TEST_INDEX_DRAIN_MARKER") {
        fs::write(marker, b"fixture is waiting").unwrap();
        std::thread::sleep(Duration::from_secs(20));
    }
}

fn owned_fixture(marker: Option<&Path>) -> tokio::process::Child {
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", "symbols::lifecycle::tests::owned_wait_fixture"])
        .env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(marker) = marker {
        cmd.env("CHATCODER_TEST_INDEX_DRAIN_MARKER", marker);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.spawn().unwrap()
}

async fn wait_fixture_running(process: &mut tokio::process::Child, marker: &Path) {
    timeout(Duration::from_secs(4), async {
        while !marker.exists() {
            assert!(process.try_wait().unwrap().is_none());
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(process.try_wait().unwrap().is_none());
}

#[tokio::test]
async fn shutdown_observes_real_owned_child_wait_and_distinguishes_natural_exit() {
    let scratch = tempfile::tempdir().unwrap();
    let marker = scratch.path().join("running");
    let mut process = owned_fixture(Some(&marker));
    wait_fixture_running(&mut process, &marker).await;
    let scope = lifetime();
    let mut close = scope.closing();
    let ticket = scope.reserve(Kind::Worker).unwrap();
    let key = ticket.expecting_task();
    key.attach(tokio::spawn(async move {
        shutdown_requested(&mut close).await;
        let (exit, proof) = finish_child(&mut process, None, false).await;
        assert!(exit.confirmed && !exit.requested);
        assert!(proof == WorkerProof::WaitedAfterCancel);
        ticket.worker_proof(proof);
        ticket.finish();
    }));
    let mut naturally = owned_fixture(None);
    assert!(
        timeout(Duration::from_secs(4), naturally.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
    let natural = scope.reserve(Kind::Worker).unwrap();
    scope.close();
    let (exit, proof) = finish_child(&mut naturally, None, false).await;
    assert!(exit.confirmed && !exit.requested && proof == WorkerProof::NaturalExit);
    natural.worker_proof(proof);
    natural.finish();
    let receipt = scope
        .wait_report_from(Instant::now(), Duration::from_secs(6))
        .await;
    assert_eq!(receipt["all_confirmed"], true, "{receipt}");
    assert_eq!(receipt["waited_after_cancel"], 1);
    assert_eq!(receipt["natural_exit"], 1);
    assert_eq!(receipt["unconfirmed_workers"], 0);
}

#[tokio::test]
async fn cancelled_request_keeps_running_index_io_visible_until_it_returns() {
    let scope = lifetime();
    let caller_scope = scope.clone();
    let (entered, reached) = oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel();
    let request = tokio::spawn(async move {
        let io = crate::symbols::tracked_blocking(&caller_scope, move || {
            entered.send(()).unwrap();
            wait.recv_timeout(Duration::from_secs(3)).unwrap();
            Ok(())
        })
        .unwrap();
        io.await.unwrap().unwrap()
    });
    reached.await.unwrap();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    scope.close();
    assert!(matches!(
        crate::symbols::tracked_blocking(&scope, || Ok(())),
        Err(err) if err.0.as_u16() == 503
    ));
    let partial = scope
        .wait_report_from(Instant::now(), Duration::from_millis(20))
        .await;
    assert_eq!(partial["all_confirmed"], false, "{partial}");
    assert_eq!(partial["pending_blocking"], 1);
    release.send(()).unwrap();
    let finished = scope
        .wait_report_from(Instant::now(), Duration::from_secs(1))
        .await;
    assert_eq!(finished["all_confirmed"], true, "{finished}");
}

#[tokio::test]
async fn waiting_for_the_book_lock_cannot_turn_an_expired_deadline_into_success() {
    let scope = lifetime();
    scope.close();
    let lock_scope = scope.clone();
    let (locked, ready) = oneshot::channel();
    let (timer, start_timer) = std::sync::mpsc::channel();
    let hold = std::thread::spawn(move || {
        let _lock = lock_scope.state();
        locked.send(()).unwrap();
        start_timer.recv_timeout(Duration::from_secs(3)).unwrap();
        std::thread::sleep(Duration::from_millis(80));
    });
    ready.await.unwrap();
    let started = Instant::now();
    timer.send(()).unwrap();
    let receipt = scope
        .wait_report_from(started, Duration::from_millis(20))
        .await;
    hold.join().unwrap();
    assert_eq!(receipt["timed_out"], true, "{receipt}");
    assert_eq!(receipt["all_confirmed"], false);
    assert_eq!(receipt["pending_tasks"], 0);
}
