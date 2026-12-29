//! plan-20261217-kernel：监控插件只输出汇总，不收集用户正文和请求参数。
use crate::{App, desktop_git, desktop_info, git, store::*, symbols};
use std::env;
pub const ROUTES: crate::kernel::Routes = &[
    ("GET", "/api/health"),
    ("GET", "/api/diagnostics/performance"),
];
pub fn handle(app: &App, path: &str) -> V {
    if path == "/api/health" {
        let db = &app.db;
        let mut health = json!({"service":"chatcoder","status":"ok","version":desktop_info::version(),"engine":"rust","pid":std::process::id(),"build_revision":env::var("CHATCODER_BUILD_REVISION").unwrap_or_else(|_|"source".into()),"database":{"kind":"sqlite","path":db.path,"wal":db.wal,"busy_timeout_ms":1200,"autoflush":false},"index_worker_mode":"native-process","index_worker":symbols::info()});
        if app.isolated {
            health["desktop_capabilities"] = json!({
                "profile":"isolated","key_storage":cfg!(windows),
                "codex_accounts":crate::codex_account::available(),
                "antigravity_accounts":app.antigravity.available(),
                "trae_accounts":app.trae.available(),
                "model_protocols":app.engine.wire.protocols(),
                "session_uploads":app.db.writable() && crate::model_uploads::session_root().is_some(),
                "git":matches!(desktop_git::current(),Some(Ok(_)))
            });
            // Cargo opt-in only. This describes the compiled contract, not runtime authority.
            #[cfg(feature = "ordinary-job-admission-preview")]
            {
                health["desktop_capabilities"]["ordinary_job_admission"] =
                    crate::ordinary_job_admission::descriptor();
            }
        }
        health
    } else {
        let mut reply = app.stats.output();
        reply["websocket"] = app.hub.snapshot();
        reply["git"] = git::diagnostics();
        reply["write_queue_pending"] = V::from(app.db.pending());
        reply["write_epoch"] = V::from(app.db.write_epoch());
        let sf = app.read_flight.metrics();
        reply["singleflight"] = json!({
            "requests": sf.requests,
            "leader_executions": sf.leader_executions,
            "coalesced_hits": sf.coalesced_hits,
            "coalesce_ratio": sf.coalesce_ratio(),
            "errors": sf.errors,
            "panics": sf.panics,
            "capacity_rejections": sf.capacity_rejections,
            "in_flight": sf.in_flight,
        });
        reply["search_cache"] = app.search.snapshot();
        reply["database_phases"] = app.db.metrics.snapshot();
        reply["wire_trace"] = crate::wire_trace::metrics();
        reply["resources"] = app.supervisor.snapshot();
        reply["health_controller"] = app.supervisor.health_snapshot();
        reply["read_cancellation"] = app.db.read_cancellation.snapshot();
        reply
    }
}
