async fn dispatch(
    app: &App,
    route: kernel::Route,
    method: &Method,
    ids: HashMap<String, String>,
    query: HashMap<String, String>,
    data: Bytes,
    opt_in: bool,
) -> Result<Response> {
    let path = route.path;
    let legacy_room_history = method == Method::GET && path == rooms::HISTORY_ROUTE;
    let guarded_template_read = templates::source_guard::wants_read(method,path,&query);
    // Use the actual method before dispatch normalizes HEAD to GET.
    let terminal_gate_read = method == Method::GET && path == workflows::PROGRAM_ROUTE
        && query.get(workflows::TERMINAL_GATE_ACTIONS_OPT_IN).is_some_and(|value| value == "1");
    if path == worktree_file_read::ROUTE && method == Method::POST {
        let result = worktree_file_read::handle(app, ids.get("worktree_project_id").map(String::as_str), &data).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(result)).into_response());
    }
    if let Some(entry) = route.sql {
        let write = method != Method::GET && method != Method::HEAD;
        let verb = if method == Method::HEAD { "GET" } else { method.as_str() };
        if !route.methods.split_ascii_whitespace().any(|m| m == verb) {
            return Err(fail(405, "Method Not Allowed"));
        }
        let run = (if write { entry.write } else { entry.read })
            .ok_or_else(|| fail(405, "Method Not Allowed"))?;
        let input = Input { route: path, method: verb.into(), ids, query,
            body: if data.is_empty() { V::Null } else {
                serde_json::from_slice(&data).map_err(|_| fail(422, "无法解析请求体"))?
            } };
        return app.db.run_then(write, move |c| run(c, &input),
            |value| axum::Json(value).into_response()).await;
    }
    if monitor::ROUTES
        .iter()
        .any(|(_, template)| path == *template)
    {
        return Ok(axum::Json(monitor::handle(app, path)).into_response());
    }
    if path == "/api/approvals/pending" {
        return Ok(axum::Json(app.approvals.list()).into_response());
    }
    let writable = method != Method::GET && method != Method::HEAD;
    if !writable
        && (path.starts_with("/api/git/")
            || matches!(
                path,
                "/api/projects/{project_id}/worktrees"
                    | "/api/projects/worktrees/{worktree_project_id}/repos"
            ))
    {
        if let Some(pin) = desktop_git::current() {
            pin?;
        }
    }
    let method = if method == Method::HEAD {
        "GET".into()
    } else {
        method.to_string()
    };
    if writable
        && matches!(
            path,
            "/api/projects/{project_id}/worktrees"
                | "/api/sessions/{session_id}/worktree"
                | "/api/projects/worktrees/{worktree_project_id}"
                | "/api/projects/worktrees/cleanup-stale"
                | "/api/projects/worktrees/{worktree_project_id}/commit"
        )
    {
        if !app.db.writable() {
            return Err(fail(403, "当前数据库为只读"));
        }
        let body = if data.is_empty() {
            V::Null
        } else {
            serde_json::from_slice(&data).map_err(|_| fail(422, "无法解析请求体"))?
        };
        let i = Input {
            route: path,
            method,
            ids,
            query,
            body,
        };
        if path == "/api/projects/worktrees/{worktree_project_id}/commit" {
            return Ok(
                axum::Json(merge_preview::confirm::local_commit::handle(app, i).await?)
                    .into_response(),
            );
        }
        if i.method == "DELETE" || path == "/api/projects/worktrees/cleanup-stale" {
            return Ok(axum::Json(worktree_retire::handle(app, i).await?).into_response());
        }
        return Ok(axum::Json(worktree_create::handle(app, i).await?).into_response());
    }
    if writable && path.starts_with("/api/projects/{project_id}/files/") {
        let body = serde_json::from_slice(&data).map_err(|_| fail(422, "无法解析请求体"))?;
        let i = Input {
            route: path,
            method,
            ids,
            query,
            body,
        };
        return Ok(axum::Json(entries::handle(&app.db, i).await?).into_response());
    }
    if matches!(
        path,
        "/api/git/sync" | "/api/git/sync/cancel" | "/api/git/sync/progress"
    ) {
        let body = if writable {
            serde_json::from_slice(&data).map_err(|_| fail(422, "无法解析请求体"))?
        } else {
            V::Null
        };
        let i = Input {
            route: path,
            method,
            ids,
            query,
            body,
        };
        return Ok(axum::Json(git_sync::handle(app, i).await?).into_response());
    }
    if writable && path.starts_with("/api/git/") {
        if !app.db.writable() {
            return Err(fail(403, "当前数据库为只读"));
        }
        let body = serde_json::from_slice(&data).map_err(|_| fail(422, "无法解析请求体"))?;
        let mut i = Input {
            route: path,
            method,
            ids,
            query: HashMap::new(),
            body,
        };
        for key in ["project_id", "session_id"] {
            if let Some(value) = i.number(key)? {
                i.query.insert(key.to_owned(), value.to_string());
            }
        }
        if !i.query.contains_key("project_id") {
            return Err(input::invalid("body", "project_id", "missing", i.body));
        }
        if let Some(repo) = i.text("repo")?.map(str::to_owned) {
            i.query.insert("repo".into(), repo);
        }
        return Ok(axum::Json(app.disk.run(&app.db, i, false).await?).into_response());
    }
    if path.starts_with("/api/git/")
        || path.starts_with("/api/projects/{project_id}/")
        || (path.starts_with("/api/projects/worktrees/") && !path.contains("/merge/"))
    {
        let input = Input {
            route: path,
            method,
            ids,
            query,
            body: V::Null,
        };
        if path.ends_with("/worktrees") || path.starts_with("/api/projects/worktrees/") {
            return Ok(axum::Json(worktree_read::handle(&app.db, &input).await?).into_response());
        }
        return Ok(axum::Json(app.disk.run(&app.db, input, opt_in).await?).into_response());
    }
    let mut input = Input {
        route: path,
        method,
        ids,
        query,
        body: if data.is_empty() {
            V::Null
        } else {
            serde_json::from_slice(&data).map_err(|_| fail(422, "无法解析请求体"))?
        },
    };
    if app.guarded_initial_provider_key && path == "/api/providers" && input.method == "POST" {
        if let Some(key) = providers::take_initial_key(&mut input, app.guarded_initial_provider_key)? {
            drop(data);
            return app.db.run_then(true,
                move |c| providers::create_with_initial_key(c, &input, key),
                |value| ([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(value)).into_response()
            ).await;
        }
    }
    if let Some(run) = route.turn_control {
        if input.method != "POST" {
            return Err(fail(405, "Method Not Allowed"));
        }
        let host = generation::turn_control_host(app);
        return Ok(axum::Json(run(host, input).await?).into_response());
    }
    if let Some(run) = route.async_entry {
        if !route.methods.split_ascii_whitespace().any(|verb| verb == input.method.as_str()) {
            return Err(fail(405, "Method Not Allowed"));
        }
        let host = kernel::AsyncHost { db: &app.db, hub: &app.hub, isolated: app.isolated };
        return Ok(axum::Json(run(host, input).await?).into_response());
    }
    let stats = app.stats.clone();
    if ta3::ROUTES.iter().any(|(method,template)| *template==path && input.method==*method){
        let data=ta3::handle(app,input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(data)).into_response());
    }
    if antigravity::ROUTES.iter().any(|(method,template)| *template==path && input.method==*method){
        let data=antigravity::handle(app,input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(data)).into_response());
    }
    if trae::ROUTES.iter().any(|(method,template)| *template==path && input.method==*method){
        let data=trae::handle(app,input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(data)).into_response());
    }
    if workbuddy::ROUTES.iter().any(|(method,template)| *template==path && input.method==*method){
        let data=workbuddy::handle(app,input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(data)).into_response());
    }
    if kiro::ROUTES.iter().any(|(method,template)| *template==path && input.method==*method){
        let data=kiro::handle(app,input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(data)).into_response());
    }
    if desktop_accounts::ROUTES.iter().any(|(methods,template)|*template==path && input.method==*methods){
        let data=desktop_accounts::handle(app,input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(data)).into_response());
    }
    if path.starts_with("/api/audio/") {
        let data = voice_stt::handle_with_app(app, &input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL, "no-store")], axum::Json(data)).into_response());
    }
    if path.starts_with("/api/desktop/models/") {
        let data = desktop_models::handle(&input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL, "no-store")], axum::Json(data)).into_response());
    }
    if path == "/api/collaboration/accounts" && input.method == "GET" && app.isolated && app.db.writable() && input.flag("refresh")? && !input.flag("snapshot")? {
        let data = desktop_accounts::refresh_all(app, input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(data)).into_response());
    }
    if probes::ROUTES.iter().any(|(_,template)| *template==path) {
        return Ok(axum::Json(probes::handle(app,input).await?).into_response());
    }
    if app.isolated && matches!((input.method.as_str(),path),("POST","/api/db/connections")|("PATCH","/api/db/connections/{conn_id}")){
        return Ok(axum::Json(app.db.run(true,move|c|db_probe::save(c,input)).await?).into_response());
    }
    if credentials::ROUTES
        .iter()
        .any(|(_, template)| *template == path)
    {
        return credentials::handle(app, input).await;
    }
    if matches!(
        path,
        "/api/projects/worktrees/{worktree_project_id}/merge/ai"
            | "/api/projects/worktrees/{worktree_project_id}/merge/ai-all"
    ) {
        return Ok(axum::Json(merge_preview::advice::handle(app, &input).await?).into_response());
    }
    if matches!(
        path,
        "/api/projects/worktrees/{worktree_project_id}/merge/preview"
            | "/api/projects/worktrees/{worktree_project_id}/merge/file"
    ) {
        return Ok(axum::Json(merge_preview::handle(&app.db, &input).await?).into_response());
    }
    if path == reviews_saved_call::ROUTE {
        let mut response = match reviews_saved_call::handle(&app.db, &input).await {
            Ok(value) => axum::Json(value).into_response(),
            Err(fault) => fault.into_response(),
        };
        response.headers_mut().insert(axum::http::header::CACHE_CONTROL,
            axum::http::HeaderValue::from_static("no-store"));
        return Ok(response);
    }
    if matches!(
        path,
        "/api/turns/{turn_id}/changes" | "/api/turns/{turn_id}/changes/diff"
    ) {
        return Ok(axum::Json(reviews::read(&app.db, input).await?).into_response());
    }
    if matches!(
        path,
        "/api/turns/{turn_id}/rollback_preview" | "/api/turns/{turn_id}/rollback"
    ) {
        return Ok(axum::Json(undo::handle(app, input).await?).into_response());
    }
    if path == "/api/turns/{turn_id}/revert_files" {
        return Ok(axum::Json(file_revert::handle(app, input).await?).into_response());
    }
    if path == "/api/turns/sessions/{session_id}/messages" {
        return messages::full(&app.db, &input).await;
    }
    if path == "/api/archive/purge"
        || input.method == "DELETE"
            && matches!(
                path,
                "/api/projects/{project_id}" | "/api/sessions/{session_id}"
            )
    {
        return Ok(axum::Json(archive::handle(app, input).await?).into_response());
    }
    if matches!(
        path,
        "/api/sessions/{session_id}/bg-processes"
            | "/api/sessions/{session_id}/bg-processes/{shell_id}/stop"
    ) {
        return Ok(axum::Json(symbols::session_jobs::handle(app, input).await?).into_response());
    }
    if matches!(
        path,
        "/api/turns/{turn_id}/tasks/{task_id}/retry"
            | "/api/turns/sessions/{session_id}/subagents/{agent_id}/cancel"
    ) {
        return Ok(axum::Json(step_retry::handle(app, input).await?).into_response());
    }
    if path == "/api/workflows/pool" {
        let mut current = app.workflow.snapshot();
        current["programs"]=app.db.run(false, |c|{
            Ok(c.prepare_cached("SELECT count(*) FILTER(WHERE status!='paused'),count(*) FILTER(WHERE status='paused')
                FROM workflow_runs WHERE status IN ('running','waiting_human','paused') AND kind='program'")?
                .query_row([],|r|Ok(json!({"running":r.get::<_,i64>(0)?,"paused":r.get::<_,i64>(1)?})))?)
        }).await?;
        return Ok(axum::Json(current).into_response());
    }
    if let Some(command) = route.workflow_command {
        if input.method != "POST" {
            return Err(fail(405, "Method Not Allowed"));
        }
        let programs = workflow_pool::StopPort::new(&app.workflow);
        let control = workflow_ctrl::ControlHost { db: &app.db, programs: &programs, hub: &app.hub };
        let answer = match command {
            kernel::WorkflowCommand::Gate(run) => run(workflow_entry::gate_host(app), input).await?,
            kernel::WorkflowCommand::Resume(run) => run(app, input).await?,
            kernel::WorkflowCommand::Start(run) => run(app, input).await?,
            kernel::WorkflowCommand::Note(run) => run(app, input).await?,
            kernel::WorkflowCommand::Retry(run) => run(app, input).await?,
            kernel::WorkflowCommand::Pause(run) | kernel::WorkflowCommand::Cancel(run) => run(control, input).await?,
            kernel::WorkflowCommand::SessionStop(run) => run(workflow_ctrl::SessionStopHost {
                control, jobs: &app.jobs, steps: &app.steps,
            }, input).await?,
            kernel::WorkflowCommand::ReplaceDraftFlow(run) => run(drafts::ReplaceHost {
                db: &app.db,
                serial: &app.workflow.serial,
                hub: &app.hub,
            }, input).await?,
        };
        return Ok(axum::Json(answer).into_response());
    }
    if path.ends_with("/workflows/draft")
        || path == "/api/workflows/templates/{key}" && input.method == "PATCH"
    {
        return Ok(axum::Json(drafts::save(&app.db, input).await?).into_response());
    }
    if addon_tasks::ROUTES.iter().any(|(_, p)| *p == path) {
        return Ok(axum::Json(addon_tasks::handle(app, input).await?).into_response());
    }
    if path.starts_with("/api/market/") || path.starts_with("/api/plugins/") {
        return Ok(axum::Json(market::handle(&app.db, input).await?).into_response());
    }
    if path.starts_with("/api/microapps") {
        return Ok(axum::Json(microapps::handle(input).await?).into_response());
    }
    if path == "/api/diagnostics/context" {
        return Ok(axum::Json(wire_trace::read(&input)?).into_response());
    }
    if matches!(path, "/api/utils/browse-dirs" | "/api/utils/resolve-dir") {
        return Ok(axum::Json(folders::handle(&app.db, input).await?).into_response());
    }
    if matches!(
        path,
        "/api/update-check"
            | "/api/desktop/status"
            | "/api/desktop/probe"
            | "/api/utils/pick-directory"
            | "/api/utils/open-path"
    ) {
        return Ok(axum::Json(desktop_info::handle(&input, &app.db).await?).into_response());
    }
    if path.starts_with("/api/collaboration/") {
        return Ok(axum::Json(rooms::handle(app, input, legacy_room_history).await?).into_response());
    }
    if path.starts_with("/api/settings/")
        || path.starts_with("/api/permission-profiles")
        || path.starts_with("/api/skills/repos")
        || path == "/api/utils/scan-rules-docs"
    {
        return Ok(axum::Json(app.settings.handle(input).await?).into_response());
    }
    if path.ends_with("/products") {
        return Ok(
            axum::Json(products::products(&app.db, input.id("session_id")?).await?).into_response(),
        );
    }
    if path.starts_with("/api/skills") || path.starts_with("/api/mcp-servers") {
        return catalog::response(app, input).await;
    }
    if path.contains("/drift") {
        return Ok(axum::Json(scope::report(&app.db, input).await?).into_response());
    }
    if path == "/api/scheduled-tasks/{task_id}/run" {
        return Ok(axum::Json(schedule::manual(app, input.id("task_id")?).await?).into_response());
    }
    // plan-20261217-kernel：凭据只进供应商保管库，本地 HTTP 模型不附带凭据。
    // 拒绝发生在写事务之前。保留 null、缺省和主动清空三种旧语义。
    if app.isolated
        && writable
        && matches!(path, "/api/models" | "/api/models/{model_id}")
        && !input.body["api_key"].is_null()
        && input.body["api_key"].as_str() != Some("")
    {
        return Err(fail(409, "独立桌面不保存模型密钥，请留空"));
    }
    if app.isolated
        && !writable
        && path == "/api/models"
        && input.body.is_null()
        && input.query.get("desktop").is_some_and(|v| v == "1")
    {
        let wire = app.engine.wire.clone();
        return app
            .db
            .run(false, move |c| {
                let items = registry::desktop_models(c, &wire)?;
                Ok((
                    [(axum::http::header::CACHE_CONTROL, "no-store")],
                    axum::Json(items),
                )
                    .into_response())
            })
            .await;
    }
    if path==agent_compact::manual::ROUTE && input.method=="POST" {
        let answer=agent_compact::manual::run(app,input.id("session_id")?).await?;
        return Ok(axum::Json(answer).into_response());
    }
    if path=="/api/sessions/{session_id}/compactions/{compaction_id}/messages"
        && !writable && !input.query.is_empty() {
        let result=compact::read::http(&app.db,&input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(result)).into_response());
    }
    if path == "/api/turns/sessions/{session_id}/messages/search" {
        return app.search.response(&app.db, input).await;
    }
    if path=="/api/profiles/sessions/{session_id}/profile" {
        return Ok(axum::Json(registry::switch(app,input).await?).into_response());
    }
    if path == session_goal::PATH {
        return session_goal::response(app,input,writable).await;
    }
    if guarded_template_read {
        let out=templates::source_guard::read(app,input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(out)).into_response());
    }
    if terminal_gate_read {
        // The established guarded template read above wins if both flags are
        // supplied; do not alter its digest, witness or response.
        return app.db.run_sessions_then(false, move |c, book, _| {
            workflows::handle_with_actions(c, &input, book)
        }, |out| ([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(out)).into_response()).await;
    }
    if path==templates::source_guard::SAVE_PATH && input.method=="POST"
        && input.body.get(templates::source_guard::ENVELOPE).is_some() {
        let out=templates::source_guard::save_guarded(app,input).await?;
        return Ok(([(axum::http::header::CACHE_CONTROL,"no-store")],axum::Json(out)).into_response());
    }
    let desktop=app.isolated;
    let coalesce = !writable
        && (matches!(
            path,
            "/api/projects"
                | "/api/sessions"
                | "/api/models"
                | "/api/providers"
                | "/api/sessions/unread"
        ) || (path == "/api/profiles" && !input.query.contains_key("session_id")));
    if coalesce {
        let epoch = app.db.write_epoch();
        let scope = format!("e{epoch}:d{desktop}:o{opt_in}:m{}", input.method);
        let key = singleflight::SingleflightKey::new(path, scope, &input.query);
        let db = app.db.clone();
        let res = app
            .read_flight
            .execute(key, move || async move {
                db.run_sessions_then(
                    false,
                    move |c, book, delta| sql_request(c, &input, desktop, book, delta),
                    |answer| answer,
                )
                .await
                .map_err(|f| {
                    (
                        f.0.as_u16(),
                        f.1["message"].as_str().unwrap_or("请求失败").to_owned(),
                    )
                })
            })
            .await;
        return match res {
            Ok(outcome) => Ok((axum::http::StatusCode::OK, axum::Json(outcome.value)).into_response()),
            Err(singleflight::CoalesceError::Inner((status, msg))) => Err(fail(status, msg)),
            Err(singleflight::CoalesceError::CapacityExceeded) => {
                Err(fail(503, "并发读取已达上限，请稍后重试"))
            }
            Err(
                singleflight::CoalesceError::LeaderPanicked
                | singleflight::CoalesceError::ChannelClosed,
            ) => Err(fail(500, "并发读取异常中断")),
        };
    }
    app.db.run_sessions_then(writable,move|c,book,delta|{
        let start=Instant::now();
        let ok=axum::http::StatusCode::OK;
        let answer=sql_request(c,&input,desktop,book,delta)?;
        let status=if path=="/api/subagents" && input.method=="POST"{
            axum::http::StatusCode::CREATED
        }else{ok};
        if path.ends_with("/messages/page"){
            stats.page(answer["items"].as_array().map_or(0,Vec::len),start.elapsed());
        }
        Ok((status,answer))
    }, |(status,answer)| (status,axum::Json(answer)).into_response()).await
}
fn sql_request(c: &Connection, i: &Input, desktop:bool, book: &session_life::SessionBook, delta: &mut session_life::SessionDelta) -> Result {
    match i.route.split('/').nth(2) {
        Some("workflows") if i.route.contains("/template") => templates::handle(c, i),
        Some("workflows") => workflows::handle(c, i),
        Some("sessions") if i.route.ends_with("/mention-candidates") => mentions::candidates(c, i),
        Some("sessions") if i.route.ends_with("/workflows") => workflows::handle(c, i),
        Some("suggestions") => knowledge::suggestions(c, i),
        Some("sessions") if i.route.ends_with("/suggestions/latest") => {
            knowledge::suggestions(c, i)
        }
        Some("sessions") if i.route.contains("/compactions") => compact::handle(c, i),
        Some("scheduled-tasks") => schedule::handle(c, i),
        Some("providers") => providers::handle(c, i,desktop),
        Some("desktop") => recipes::handle(c, i),
        Some("db") => panel_db::handle(c, i),
        Some("models") => registry::models(c, i),
        Some("runtime" | "subagents") => team::handle(c, i),
        Some("profiles") => registry::profiles(c, i),
        Some("hooks") => registry::hooks(c, i),
        Some("turns") if i.route.ends_with("/revert_lock") => {
            products::revert_lock(c, i.id("session_id")?)
        }
        Some("turns") if i.route.ends_with("/subagents") => threads::list(c, i),
        Some("turns") if i.route.ends_with("/reviews") => reviews::mark(c, i),
        Some("turns") => turns::handle(c, i),
        _ => sessions::handle(c, i, book, delta),
    }
}
