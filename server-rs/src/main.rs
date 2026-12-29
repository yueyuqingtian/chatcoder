//! ChatCoder 原生桌面后端。只在显式配置的本地数据库工作。
mod subagent_runtime;
mod agent_context;
mod agent_compact;
mod agent_loop;
mod agent_tools;
mod agent_tools_ext;
mod agent_tools_fs;
mod agent_tools_search;
mod agent_tools_sys;
mod agy_cli;
mod approvals;
mod aux_model;
mod archive;
mod browser;
mod browser_bridge;
mod browser_tools;
mod browser_meta_store;
mod exec_policy_meta;
mod exec_policy_meta_store;
mod catalog;
mod collab;
mod desktop_accounts;
mod codex_account;
mod codex_room;
mod compact;
mod comparison;
mod config;
mod credentials;
mod cron;
mod db_metrics;
mod desktop_binary;
mod desktop_git;
mod desktop_info;
mod desktop_profile;
mod desktop_models;
mod sherpa_online;
mod sherpa_resident;
mod voice_models;
mod voice_stream;
mod voice_stt;
#[cfg(windows)]
mod project_source_probe;
mod drafts;
mod entries;
mod extensions;
mod external_dispatch;
mod file_revert;
mod files;
mod folders;
mod fork;
mod external_member_lifecycle;
mod generation;
mod generation_lifecycle;
mod git;
mod git_edits;
mod git_staging;
mod git_state;
mod git_sync;
mod global;
mod history;
mod input;
mod key_vault;
mod knowledge;
mod memory_metadata;
mod memory_metadata_store;
mod memory_extract;
mod legacy_sheet;
mod live_inputs;
mod market;
mod mentions;
mod merge_frame;
mod worktree_file_read;
mod merge_preview;
mod merge_scratch;
mod messages;
mod microapps;
mod microvalidate;
mod model_uploads;
mod multi_file_edit;
mod office;
mod panel_db;
mod db_probe;
mod addon_db_mcp;
mod probes;
mod panels;
mod plan_doc;
mod plugins;
mod addon_builtins;
mod policy_catalog;
mod profile_resources;
mod profile_upgrade;
mod account_migration;
mod prefix;
mod preview;
mod products;
mod protocol;
mod protocol_tools;
mod providers;
mod kiro;
mod oauth_loopback;
mod ta3;
mod ta3_compat;
mod ta3_pkce;
mod antigravity;
mod trae;
mod workbuddy;
mod provider_transport;
mod questions;
mod recipes;
mod registry;
#[cfg(feature = "bench-replay")]
mod replay;
mod resume_card;
mod reviews;
mod reviews_saved_call;
mod roles;
mod mcp_runtime;
mod room_live;
mod room_multi;
mod room_relay_cold;
mod room_relay_lifecycle;
mod room_relay_owner;
mod room_resources;
mod room_runtime;
mod rooms;
mod rule_scan;
mod schedule;
mod schema_copy;
mod scope;
mod search_cache;
mod session_life;
mod session_goal;
mod sessions;
mod sheet_cache;
mod sheets;
mod slides;
mod snapshots;
mod step_retry;
mod store;
#[cfg(feature = "ordinary-job-admission-preview")]
mod ordinary_job_admission;
#[cfg(test)]
mod ordinary_job_admission_default_test;
mod styles;
mod team;
mod templates;
mod textdiff;
mod threads;
mod timings;
mod transfers;
mod turns;
mod undo;
mod usage;
mod usage_plugin;
mod wire;
mod wire_trace;
mod workflow_checks;
mod workflow_ctrl;
#[cfg(feature="concentrated-session-stop-preview")]
mod workflow_session_stop_native;
mod workflow_dag;
mod workflow_entry;
mod workflow_gate;
mod workflow_isolation;
mod workflow_model;
mod workflow_model_tools;
mod workflow_note;
mod workflow_pause;
mod workflow_resume;
mod workflow_retry;
mod workflow_start;
mod workflow_pool;
mod workflow_verdict;
mod workflows;
mod worktree_create;
mod worktree_guard;
mod worktree_read;
mod worktree_retire;
mod ws;
mod ws_batch;
use axum::{
    Router,
    body::Bytes,
    extract::{Path, Query, State},
    http::{HeaderValue, Method},
    response::{IntoResponse, Response},
    routing::{MethodFilter, get, on},
};
use input::Input;
use std::{collections::HashMap, env, path::PathBuf, time::Instant};
use store::*;
use tower_http::cors::{AllowOrigin, CorsLayer};

#[derive(Clone)]
struct App {
    isolated: bool,
    guarded_initial_provider_key: bool,
    accounts: desktop_accounts::Sessions,
    kiro: kiro::Accounts,
    ta3: ta3::Accounts,
    antigravity: antigravity::Accounts,
    trae: trae::Accounts,
    workbuddy: workbuddy::Accounts,
    codex_models: codex_account::member::Catalog,
    supervisor: supervisor::Supervisor,
    db: Db,
    settings: config::Config,
    extensions: extensions::Catalog,
    engine: generation::Engine,
    rooms: room_live::Pool,
    external_member: external_member_lifecycle::Runtime,
    native_relay: room_relay_lifecycle::Runtime,
    native_relay_owner: Option<room_relay_owner::WriterIdentity>,
    template_source: Option<templates::source_guard::Table>,
    workflow: std::sync::Arc<workflow_pool::Pool>,
    approvals: approvals::Queue,
    fetches: git_sync::Registry,
    hub: ws::Hub,
    jobs: ws::Jobs,
    steps: step_retry::Registry,
    #[cfg(feature="concentrated-session-stop-preview")]
    native_schedule_serial: std::sync::Arc<tokio::sync::Mutex<()>>,
    #[cfg(feature="concentrated-session-stop-preview")]
    native_subagent_runs: subagent_runtime::native::Runtime,
    inputs: live_inputs::Registry,
    stats: timings::Stats,
    search: search_cache::Cache,
    read_flight: singleflight::Singleflight<V, (u16, String)>,
    disk: files::Disk,
}

mod addon_merge_publish;
mod addon_tasks;
#[allow(dead_code)]
mod batch_endpoint;
#[allow(dead_code)]
mod health_ctrl;
mod native_routes;
mod route_bindings;
mod http_router;
mod kernel;
mod monitor;
#[allow(dead_code)]
mod singleflight;
mod supervisor;
mod symbol_parse;
mod symbol_worker;
mod symbols;
mod turn_control;
mod turn_live;
#[allow(dead_code)]
mod write_batcher;
use http_router::app_router;

include!("http_dispatch.rs");

#[cfg(all(test, windows))]
mod provider_protocol_tests;

// plan-20261217-kernel：合成回环应通过同一组核心服务，只有出站传输的本地测试证书不同。
fn assemble(
    db: Db,
    settings: config::Config,
    mut engine: generation::Engine,
    isolated: bool,
) -> std::result::Result<App, Box<dyn std::error::Error>> {
    let writable = db.writable();
    let sessions = db.session_book();
    if isolated && writable {engine.wire.account_db=Some(db.clone());}
    Ok(App {
        isolated,
        guarded_initial_provider_key: false,
        accounts: Default::default(),
        kiro: Default::default(),
        ta3: engine.wire.ta3_accounts.clone(),
        antigravity: Default::default(),
        trae: Default::default(),
        workbuddy: Default::default(),
        codex_models: Default::default(),
        supervisor: Default::default(),
        settings,
        db,
        engine,
        rooms: Default::default(),
        external_member: Default::default(),
        native_relay: Default::default(),
        native_relay_owner: None,
        template_source: None,
        workflow: Default::default(),
        approvals: Default::default(),
        fetches: Default::default(),
        extensions: extensions::Catalog::init()?,
        hub: ws::Hub::with_sessions(sessions),
        jobs: Default::default(),
        steps: Default::default(),
        #[cfg(feature="concentrated-session-stop-preview")]
        native_schedule_serial: Default::default(),
        #[cfg(feature="concentrated-session-stop-preview")]
        native_subagent_runs: Default::default(),
        inputs: Default::default(),
        stats: Default::default(),
        search: search_cache::Cache::new(writable),
        read_flight: singleflight::Singleflight::default(),
        disk: Default::default(),
    })
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args==["--collab-profile-check"]||args==["--collab-profile-copy"]{
        let root=PathBuf::from(env::var_os("CHATCODER_DESKTOP_PROFILE").ok_or("缺少资料目录")?);
        println!("{}",desktop_profile::collab_profile::select(&root,args==["--collab-profile-copy"])?);
        return Ok(())
    }
    let upgrade_mode = args == ["--upgrade-to-profile"] || args == ["--upgrade-to-profile", "--reseal-keys"];
    if upgrade_mode || args == ["--supplement-accounts"] {
        let (Some(src), Some(dst)) = (
            env::var_os("CHATCODER_SQLITE"),
            env::var_os("CHATCODER_UPGRADE_PROFILE_DIR"),
        ) else {
            eprintln!("{}", json!({"ok":false,"error":"missing_upgrade_env"}));
            std::process::exit(2);
        };
        let req = profile_upgrade::UpgradeRequest {
            source_db: PathBuf::from(src),
            target_profile_dir: PathBuf::from(dst),
        };
        if args == ["--supplement-accounts"] {
            match profile_upgrade::supplement(&req) {
                Ok(receipt)=>{println!("{}",serde_json::to_string(&receipt)?);return Ok(());}
                Err(code)=>{eprintln!("{}",json!({"ok":false,"error":code}));std::process::exit(2);}
            }
        }
        let reseal = args.iter().any(|a| a == "--reseal-keys");
        match profile_upgrade::upgrade_to_new_profile_with_options(&req, reseal) {
            Ok(receipt) => {
                println!("{}", serde_json::to_string_pretty(&receipt)?);
                return Ok(());
            }
            Err(code) => {
                eprintln!("{}", json!({"ok":false,"error":code}));
                std::process::exit(2);
            }
        }
    }
    if args
        .iter()
        .any(|a| matches!(a.as_str(), "--schema-check" | "--upgrade-schema" | "--backup-db" | "--restore-db")
            || schema_copy::is_recovery_verify_arg(a))
    {
        if schema_copy::cli(&args) {
            return Ok(());
        }
        std::process::exit(2)
    }
    if args == ["--symbol-worker"] {
        std::process::exit(if symbol_worker::run() { 0 } else { 1 })
    }
    // Local startup choice only; no client may enable or disable a domain via HTTP.
    let mut args = args;
    let mut usage_enabled = true;
    let mut browser_enabled = true;
    let mut symbol_index_enabled = true;
    let mut memory_metadata_enabled = true;
    args.retain(|arg| match arg.as_str() {
        "--disable-plugin=usage" => { usage_enabled = false; false }
        "--disable-plugin=browser_metadata" => { browser_enabled = false; false }
        "--disable-plugin=symbol_index" => { symbol_index_enabled = false; false }
        "--disable-plugin=memory_metadata" => { memory_metadata_enabled = false; false }
        _ => true,
    });
    let registry = if !memory_metadata_enabled {
        kernel::Registry::with_domain_options(usage_enabled, browser_enabled, symbol_index_enabled, false)?
    } else if usage_enabled && browser_enabled && symbol_index_enabled { kernel::Registry::builtin()? }
        else if symbol_index_enabled { kernel::Registry::with_domains(usage_enabled, browser_enabled)? }
        else { kernel::Registry::with_async_domains(usage_enabled, browser_enabled, false)? };
    if args == ["--routes"] || args == ["--contracts"] {
        println!("{}", registry.report(args == ["--contracts"]));
        return Ok(());
    }
    if args == ["--help"] {
        println!(
            "CHATCODER_SQLITE=<文件> SERVER_PORT=<端口|0> chatcoder-server-rs [--init-empty|--writable] [--add-indexes] [--disable-plugin=usage] [--disable-plugin=browser_metadata] [--disable-plugin=symbol_index] [--disable-plugin=memory_metadata]；不指定参数为只读模式。独立 --schema-check 仅检查结构；独立 --upgrade-schema 需要 CHATCODER_SQLITE_UPGRADE_TARGET 指向同目录不存在的副本。独立 --upgrade-to-profile 使用只读源库 CHATCODER_SQLITE 与全新空白目录 CHATCODER_UPGRADE_PROFILE_DIR 执行 Copy-on-Upgrade 隔离升级。--backup-db/--restore-db 仅离线：显式 CHATCODER_SQLITE 源和 CHATCODER_SQLITE_RECOVERY_TARGET 全新本地文件；恢复另需 CHATCODER_SQLITE_BACKUP_SHA256，不覆盖原库。独立 --verify-recovery-copy 使用显式源、原备份 SHA-256 和私有目录内的全新工作路径；临时复制整份后只读核对，异常可残留，不发布、不采用桌面档案。"
        );
        return Ok(());
    }
    let mut create = false;
    let mut writable = false;
    let mut index = false;
    for option in &args {
        match option.as_str() {
            "--init-empty" => {
                create = true;
                writable = true
            }
            "--writable" => writable = true,
            #[cfg(feature = "bench-replay")]
            "--bench-replay" => {}
            "--add-indexes" => index = true,
            s => return Err(format!("未知选项：{s}").into()),
        }
    }
    #[cfg(feature = "bench-replay")]
    let replay = args.iter().any(|arg| arg == "--bench-replay");
    #[cfg(feature = "bench-replay")]
    if replay && !create {
        return Err("回放必须使用新数据库".into());
    }
    if index && !writable {
        return Err("增加索引需要显式选择写入模式".into());
    }
    // Only the product path may consume the optional host credential.
    #[cfg(windows)]
    let shutdown_verifier = project_source_probe::take_shutdown_verifier();
    let path = PathBuf::from(
        env::var_os("CHATCODER_SQLITE").ok_or("未配置 CHATCODER_SQLITE，拒绝猜测用户数据库")?,
    );
    let profile = desktop_profile::Profile::open(&path, create, writable, index)?;
    // 在开始服务前核对一次可选安装文件。不可用时仍可启动非 Git 功能。
    let _ = desktop_git::current();
    if profile.desktop { let _ = codex_account::available(); }
    let file = std::path::absolute(path)?;
    let port = env::var("SERVER_PORT")
        .or_else(|_| env::var("CHATCODER_PORT"))
        .unwrap_or_else(|_| "0".into())
        .parse::<u16>()?;
    let bind = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    addon_tasks::set_port(bind.local_addr()?.port());
    let settings = config::Config::new(&file, writable);
    let guard = profile.guard(bind.local_addr()?.port());
    let db = Db::start_scoped(file, create, writable, index, create || guard.is_some())?;
    profile.seal(&db.path, create)?;
    let mut state = assemble(db, settings, generation::Engine::init()?, guard.is_some())?;
    // Set only for the real Windows desktop profile whose Guard below will
    // authorize this exact service, never for a bare init-empty/fixture.
    state.guarded_initial_provider_key = cfg!(windows) && guard.is_some();
    #[cfg(feature = "bench-replay")]
    if replay {
        replay::setup(state.clone()).await?
    }
    generation::recover(&state)
        .await
        .map_err(|_| "无法恢复本机轮次和计划状态，已停止启动")?;
    step_retry::recover(&state)
        .await
        .map_err(|_| "无法恢复只读步骤状态，已停止启动")?;
    workflow_entry::recover(&state)
        .await
        .map_err(|_| "无法恢复工作流状态，已停止启动")?;
    if writable {room_multi::v2::recover(&state).await.map_err(|_|"无法核对新版协作任务")?;}
    codex_room::recover(&state).await.map_err(|_|"无法核对协作轮次，已停止启动")?;
    let (relay_owner, _project_db_witness) = room_runtime::recover_cold(&state).await;
    state.native_relay_owner = relay_owner;
    // Same already witnessed physical SQLite writer; no new startup I/O,
    // project selection, device capability or authorization material.
    if state.isolated && state.db.session_book().tracked() {
        state.template_source = _project_db_witness.map(templates::source_guard::Table::new);
    }
    #[cfg(windows)]
    let desktop_pipe = project_source_probe::prepare(&state, _project_db_witness, profile.desktop, shutdown_verifier);
    #[cfg(windows)]
    let native_workbench = workflow_entry::start_native_workbench(&state, profile.desktop).await;
    let symbol_index = registry.installed(symbols::PLUGIN.id)
        .then(|| symbols::start_runtime(state.db.clone(), state.hub.clone()));
    if writable && profile.desktop && state.isolated {
        if ta3::Accounts::reconcile_labels(&state.db).await.is_err(){
            eprintln!("Ta+3 本机登录标记未能核对，已保留账号");
        }
        let (ta3,db)=(state.ta3.clone(),state.db.clone());
        tokio::spawn(async move {ta3.repair_catalogues(db).await;});
        if state.db.run(true,addon_builtins::seed).await.is_err(){
            eprintln!("未能补全内置技能与连接器，请检查独立档案。");
        }
    }
    desktop_info::warm_start();
    // plan-r0108-13：启动低频空闲维护（每 10 分钟 SQLite WAL 收缩 + 每分钟淘汰 5 分钟空闲 WS 冷通道）。
    state.db.start_maintenance(state.supervisor.clone());
    state.hub.start_idle_reaper(state.supervisor.clone());
    let scheduler = writable.then(|| schedule::start_scheduler(state.clone()));
    let supervisor = state.supervisor.clone();
    let jobs = state.jobs.clone();
    let generations = state.engine.lifecycle.clone();
    let native_relay = state.native_relay.clone();
    let external_member = state.external_member.clone();
    let workflow_workers = state.workflow.worker_lifecycle.clone();
    let step_workers = state.steps.worker_lifecycle();
    let app = app_router(state, profile.desktop, guard, &registry);
    let ready = json!({"event":"ready","port":bind.local_addr()?.port(),"pid":std::process::id(),"engine":"rust","writable":writable});
    #[cfg(windows)]
    let ready = {
        let mut ready = ready;
        if let Some(workbench)=native_workbench {ready["native_workbench"]=workbench;}
        if let Some(pipe)=desktop_pipe.as_ref() {
            if pipe.project_probe {ready["project_source_probe"]=1.into();}
            if pipe.shutdown.is_some() {ready["host_shutdown"]=1.into();}
        }
        ready
    };
    println!("{ready}");
    #[cfg(windows)]
    let host_shutdown = desktop_pipe.and_then(|pipe|{
        let _=pipe.start.send(());
        pipe.shutdown
    });
    let (shutdown, requested) = tokio::sync::oneshot::channel();
    let cleanup = tokio::spawn(async move {
        if let Ok((trigger, drain, generated, relay, workflow, steps, external, host_written)) = requested.await {
            let wait_host_receipt = async move {
                if let Some(written)=host_written {
                    // An idle backend may finish before the detached pipe
                    // thread flushes. Give only an actual host request a
                    // bounded opportunity to deliver its seal receipt.
                    let _=tokio::time::timeout(std::time::Duration::from_millis(500),written).await;
                }
            };
            let report_index = async move {
                if let Some(drain) = drain {
                    let mut report = symbols::Drain::wait(drain).await;
                    report["event"] = json!("symbol_index.shutdown");
                    report["trigger"] = json!(trigger);
                    eprintln!("{report}");
                }
            };
            let report_generation = async move {
                let mut report = generation_lifecycle::Drain::wait(generated).await;
                report["trigger"] = json!(trigger);
                eprintln!("{report}");
            };
            let report_native_relay = async move {
                let mut report = room_relay_lifecycle::Drain::wait(relay).await;
                report["trigger"] = json!(trigger);
                eprintln!("{report}");
            };
            let report_external_member = async move {
                let mut report = external_member_lifecycle::Drain::wait(external).await;
                report["trigger"] = json!(trigger);
                eprintln!("{report}");
            };
            let report_workflow = async move {
                let mut report = workflow_pool::WorkerDrain::wait(workflow).await;
                report["trigger"] = json!(trigger);
                eprintln!("{report}");
            };
            let report_steps = async move {
                let mut report = step_retry::WorkerDrain::wait(steps).await;
                report["trigger"] = json!(trigger);
                eprintln!("{report}");
            };
            // The desktop probe and the independent worker observers run concurrently.
            tokio::join!(
                desktop_info::shutdown(),
                desktop_models::shutdown(),
                // plan-r0108-13：服务优雅退出时卸载常驻语音识别器与 DLL 句柄。
                async { sherpa_resident::evict_resident(); },
                wait_host_receipt,
                report_index,
                report_generation,
                report_native_relay,
                report_external_member,
                report_workflow,
                report_steps,
            );
        }
    });
    let result = axum::serve(bind, app)
        .with_graceful_shutdown(async move {
            let console = async {
                if tokio::signal::ctrl_c().await.is_ok() { "ctrl_c" } else { "signal_unavailable" }
            };
            #[cfg(windows)]
            let (trigger, host_sealed) = tokio::select! {
                trigger=console => (trigger,None),
                sealed=project_source_probe::wait_shutdown(host_shutdown) => ("desktop_host",Some(sealed)),
            };
            #[cfg(not(windows))]
            let trigger = console.await;
            supervisor.close();
            let generated = generations.seal();
            let relay = native_relay.seal();
            let external = external_member.seal();
            jobs.stop_all();
            schedule::stop_scheduler(scheduler);
            let drain = symbol_index.map(symbols::Runtime::begin_shutdown);
            let workflow = workflow_workers.seal();
            let steps = step_workers.seal();
            #[cfg(windows)]
            let host_written=host_sealed.and_then(|request|{
                request.sealed.send(()).ok().map(|()|request.written)
            });
            #[cfg(not(windows))]
            let host_written:Option<tokio::sync::oneshot::Receiver<bool>>=None;
            let _ = shutdown.send((trigger, drain, generated, relay, workflow, steps, external, host_written));
            // Stop accepting connections now; cleanup continues independently.
        })
        .await;
    if result.is_ok() {
        let _ = cleanup.await;
    } else {
        cleanup.abort();
    }
    result?;
    Ok(())
}
include!("main_tests.rs");
