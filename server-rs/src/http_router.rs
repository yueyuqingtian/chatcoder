//! plan-20261216-85：集中处理请求体预算、来源限制及统计，不把业务逻辑留在入口。
use super::*;

fn timing_routes(bindings: &[route_bindings::Binding]) -> Vec<(&'static str, Method)> {
    let mut routes = Vec::new();
    for binding in bindings {
        let route = binding.route;
        if route.methods == "WS" {
            continue;
        }
        for verb in route.methods.split_ascii_whitespace() {
            let method = Method::from_bytes(verb.as_bytes()).expect("registered HTTP method");
            if method == Method::GET {
                // Axum also dispatches implicit HEAD to GET; Stats records the real method.
                routes.push((route.path, Method::HEAD));
            }
            // Method aliases and special wildcard bindings keep the original canonical path.
            routes.push((route.path, method));
        }
    }
    routes
}

pub(super) fn app_router(
    state: App,
    desktop: bool,
    guard: Option<desktop_profile::Guard>,
    registry: &kernel::Registry,
) -> Router {
    let mut router = Router::new();
    let bindings = route_bindings::bindings(registry);
    let batch_routes = std::sync::Arc::new(
        bindings
            .iter()
            .filter(|b| b.route.methods != "WS")
            .filter(|b| {
                batch_endpoint::DEFAULT_ALLOWLIST
                    .iter()
                    .any(|entry| entry.template == b.route.path)
            })
            .filter(|b| b.route.methods.split_ascii_whitespace().any(|m| m == "GET"))
            .map(|b| (b.route.path, b.route))
            .collect::<HashMap<&'static str, kernel::Route>>(),
    );
    let batch_cfg = std::sync::Arc::new(batch_endpoint::BatchConfig::default());
    let has_guard = guard.is_some();
    state.stats.install_http_routes(timing_routes(&bindings));
    for route_bindings::Binding {
        route,
        actual,
        extra,
    } in bindings
    {
        let kernel::Route { methods, path, .. } = route;
        if methods == "WS" {
            if path == voice_stream::ROUTE {
                router = router.route(path, get(voice_stream::ws_audio_stream));
            } else {
                router = router.route(path, get(ws::upgrade));
            }
            continue;
        }
        let filter = methods
            .split_ascii_whitespace()
            .map(|m| MethodFilter::try_from(Method::from_bytes(m.as_bytes()).unwrap()).unwrap())
            .reduce(|a, b| a.or(b))
            .unwrap();
        let archive = addon_tasks::accepts_upload(path);
        let merging = path == kernel::MERGE;
        let host = state.supervisor.clone();
        let batch_routes = batch_routes.clone();
        let batch_cfg = batch_cfg.clone();
        let context = axum::middleware::from_fn(move |req, next| {
            let host = host.clone();
            async move { host.serve(route, req, next).await }
        });
        if route.group == kernel::Group::Transfer {
            let service = on(
                filter,
                move |State(app): State<App>,
                      Path(ids): Path<HashMap<String, String>>,
                      Query(query): Query<HashMap<String, String>>,
                      req: axum::extract::Request| async move {
                    let started = Instant::now();
                    let method = req.method().clone();
                    let i = Input {
                        route: path,
                        method: method.to_string(),
                        ids,
                        query,
                        body: V::Null,
                    };
                    let response = if merging {
                        merge_preview::confirm::receive(&app, i, req)
                            .await
                            .into_response()
                    } else if archive {
                        addon_tasks::upload(&app, i, req).await.into_response()
                    } else {
                        preview::handle(&app, i, req).await.into_response()
                    };
                    app.stats
                        .response(&method, path, started.elapsed(), false, response)
                },
            );
            router = router.route(
                path,
                service
                    .layer(axum::extract::DefaultBodyLimit::max(route.body))
                    .layer(context),
            );
            continue;
        }
        let actual = if path == "/api/settings/rules/{scope}/{key}" {
            "/api/settings/rules/{scope}/{*key}"
        } else {
            actual
        };
        router = router.route(
            actual,
            on(
                filter,
                move |State(app): State<App>,
                      method: Method,
                      Path(ids): Path<HashMap<String, String>>,
                      Query(query): Query<HashMap<String, String>>,
                      axum::extract::OriginalUri(original_uri): axum::extract::OriginalUri,
                      headers: axum::http::HeaderMap,
                      data: Bytes| async move {
                    let started = Instant::now();
                    // Check before snapshot selection/cache invalidation and SQL; the renderer cannot
                    // grant itself a scope. HEAD and percent-decoded query keys follow the same guard.
                    let scoped = path == "/api/profiles/sessions/{session_id}/profile"
                        || (path == "/api/profiles" && query.contains_key("session_id")
                            && (method == Method::GET || method == Method::HEAD));
                    if scoped && !registry::scoped_caller(&headers) {
                        let response = fail(403, "缺少有效的宿主项目操作授权").into_response();
                        return app.stats.response(&method,path,started.elapsed(),false,response);
                    }
                    let guarded_template=templates::source_guard::wants_read(&method,path,&query);
                    // 普通历史回执只走实际 GET 和直连 Guard，不进入旧详情分发、HEAD 或合批。
                    let history_page = method == Method::GET && path == rooms::HISTORY_ROUTE
                        && rooms::history_page::requested(&query);
                    let opt_in = !scoped && !guarded_template && !history_page && method == Method::GET
                        && headers
                            .get("x-chatcoder-snapshot")
                            .is_some_and(|h| h == "1");
                    // 显式刷新清理旧代，后台在途快照不能覆盖本次强读。
                    let refresh = !scoped && !guarded_template && !history_page && method == Method::GET
                        && headers
                            .get("x-chatcoder-snapshot")
                            .is_some_and(|h| h == "refresh");
                    let committed_read = path == crate::worktree_file_read::ROUTE && method == Method::POST;
                    let mutation = !scoped && !committed_read && (refresh || (method != Method::GET && method != Method::HEAD));
                    if mutation {
                        if refresh || method == Method::DELETE || path.starts_with("/api/archive/")
                        {
                            app.search.clear();
                        }
                        app.disk.clear()
                    }
                    let mut ids = ids;
                    if let Some((key, name)) = extra {
                        ids.insert(key.into(), name.into());
                    }
                    let result = if history_page {
                        if !has_guard {
                            Err(fail(403, "普通协作历史核对需要桌面工作台"))
                        } else {
                            match Query::<Vec<(String, String)>>::try_from_uri(&original_uri) {
                                Ok(Query(pairs)) if pairs.len() == query.len() && data.is_empty() => {
                                    let input = Input {
                                        route: path,
                                        method: method.to_string(),
                                        ids,
                                        query,
                                        body: V::Null,
                                    };
                                    rooms::history_page::handle(&app, input).await
                                        .map(|out| axum::Json(out).into_response())
                                }
                                _ => Err(fail(422, "普通协作历史分页参数无效")),
                            }
                        }
                    } else if path == batch_endpoint::BATCH_ROUTE && method == Method::POST {
                        let caller = batch_endpoint::CallerScope {
                            request_id: supervisor::active()
                                .map(|ctx| ctx.id.to_string())
                                .unwrap_or_else(|| "batch".into()),
                            origin_allowed: desktop_info::allowed_origin(&headers, desktop),
                            desktop_authenticated: has_guard,
                            scoped_authorized: registry::scoped_caller(&headers),
                            granted_capabilities: Default::default(),
                        };
                        let exec = std::sync::Arc::new(AppBatchExecutor {
                            app: app.clone(),
                            routes: batch_routes.clone(),
                        });
                        Ok(batch_endpoint::handle_batch_http(&data, caller, &batch_cfg, exec).await)
                    } else if desktop_info::needs_host(path)
                        && !desktop_info::allowed_origin(&headers, desktop)
                    {
                        Err(fail(403, "请从本机工作台操作"))
                    } else {
                        dispatch(&app, route, &method, ids, query, data, opt_in).await
                    };
                    if mutation {
                        if refresh || method == Method::DELETE || path.starts_with("/api/archive/")
                        {
                            app.search.clear();
                        }
                        app.disk.clear()
                    }
                    let mut response = result.into_response();
                    if history_page {
                        response.headers_mut().insert(
                            axum::http::header::CACHE_CONTROL,
                            axum::http::HeaderValue::from_static("no-store"),
                        );
                    }
                    app.stats
                        .response(&method, path, started.elapsed(), opt_in, response)
                },
            )
            .layer(axum::extract::DefaultBodyLimit::max(route.body))
            .layer(context),
        );
    }
    let origins = if desktop {
        vec![HeaderValue::from_static("chatcoder-ui://workspace")]
    } else {
        vec![
            HeaderValue::from_static("http://localhost:5173"),
            HeaderValue::from_static("http://127.0.0.1:5173"),
        ]
    };
    if desktop && guard.is_none() {
        router = router.layer(axum::middleware::from_fn(
            |request: axum::extract::Request, next: axum::middleware::Next| async move {
                if request
                    .headers()
                    .get(axum::http::header::ORIGIN)
                    .is_some_and(|origin| origin.as_bytes() != b"chatcoder-ui://workspace")
                {
                    return fail(403, "此离线试验只允许桌面界面").into_response();
                }
                next.run(request).await
            },
        ));
    }
    let mut allowed = vec![
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderName::from_static("x-chatcoder-snapshot"),
    ];
    if guard.is_some() {
        allowed.push(axum::http::HeaderName::from_static("x-chatcoder-desktop"));
    }
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_headers(allowed)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::PUT,
            Method::DELETE,
        ]);
    let router = router
        .fallback(|| async { fail(404, "Not Found") })
        .method_not_allowed_fallback(|| async { fail(405, "Method Not Allowed") })
        .layer(cors)
        .with_state(state);
    if let Some(auth) = guard {
        router.layer(axum::middleware::from_fn(move |req, next| {
            auth.clone().serve(req, next)
        }))
    } else {
        router
    }
}

struct AppBatchExecutor {
    app: App,
    routes: std::sync::Arc<HashMap<&'static str, kernel::Route>>,
}

impl batch_endpoint::BatchExecutor for AppBatchExecutor {
    fn execute(
        &self,
        req: batch_endpoint::AuthorizedSubRequest,
        _caller: batch_endpoint::CallerScope,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = batch_endpoint::SubExecutionOutput> + Send>,
    > {
        let app = self.app.clone();
        let route = self.routes.get(req.template).copied();
        Box::pin(async move {
            let Some(route) = route else {
                return batch_endpoint::SubExecutionOutput::failure(
                    404,
                    "route_unavailable",
                    "子请求路由未注册",
                );
            };
            let method = match req.method.as_str() {
                "HEAD" => Method::HEAD,
                _ => Method::GET,
            };
            let ids: HashMap<String, String> = req.ids.into_iter().collect();
            let query: HashMap<String, String> = req.query.into_iter().collect();
            let response = match dispatch(&app, route, &method, ids, query, Bytes::new(), false).await {
                Ok(resp) => resp,
                Err(fault) => fault.into_response(),
            };
            let status = response.status().as_u16();
            let bytes = match axum::body::to_bytes(response.into_body(), 4 * 1024 * 1024).await {
                Ok(b) => b,
                Err(_) => {
                    return batch_endpoint::SubExecutionOutput::failure(
                        502,
                        "subresponse_too_large",
                        "子请求响应超出上限",
                    );
                }
            };
            let body = if method == Method::HEAD || bytes.is_empty() {
                V::Null
            } else {
                serde_json::from_slice(&bytes)
                    .unwrap_or_else(|_| V::String(String::from_utf8_lossy(&bytes).into_owned()))
            };
            if (200..300).contains(&status) {
                batch_endpoint::SubExecutionOutput {
                    status,
                    body,
                    error: None,
                    retry_after_ms: None,
                }
            } else {
                let code = body["error"]["code"]
                    .as_str()
                    .unwrap_or("subrequest_failed")
                    .to_owned();
                let msg = body["error"]["message"]
                    .as_str()
                    .unwrap_or("子请求执行失败")
                    .to_owned();
                batch_endpoint::SubExecutionOutput {
                    status,
                    body: V::Null,
                    error: Some(batch_endpoint::BatchSubError { code, message: msg }),
                    retry_after_ms: None,
                }
            }
        })
    }
}

#[cfg(test)]
mod timing_registration_tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn coverage_is_keyed_by_registered_template_and_real_http_method() {
        for mask in 0..16 {
            let r = kernel::Registry::with_domain_options(
                mask & 1 != 0, mask & 2 != 0, mask & 4 != 0, mask & 8 != 0,
            ).unwrap();
            let bindings = route_bindings::bindings(&r);
            let keys: HashSet<_> = timing_routes(&bindings).into_iter().collect();
            assert!(keys.contains(&("/api/health", Method::GET)));
            assert!(keys.contains(&("/api/health", Method::HEAD)));
            assert!(!keys.contains(&("/api/health", Method::OPTIONS)));
            assert!(keys.contains(&("/api/exec-policy/{rule_id}", Method::PATCH)));
            assert!(!keys.contains(&("/api/exec-policy/tools", Method::PATCH)));
            assert!(keys.contains(&("/api/settings/rules/{scope}/{key}", Method::PUT)));
            assert!(!keys.contains(&("/api/settings/rules/{scope}/{*key}", Method::PUT)));
            assert_eq!(keys.contains(&("/api/usage/records", Method::HEAD)), mask & 1 != 0);
            assert!(!keys.iter().any(|(path, _)| path.starts_with("/ws/")));
        }
    }
}
