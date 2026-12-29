// plan-20261219-native-master：L1-BE-004 WS 发送循环与微窗合批集成。
// 原则：控制帧零延迟保序直通，高频增量（token.delta / thinking.delta / tool.output）
// 在 8–16ms 微窗内合并冲刷；慢订阅者队列有界溢出时发送 sync.response(reset_required: true)。

enum Incoming {
    Wake,
    Flush,
    Bridge(String),
    Frame(std::result::Result<Frame, broadcast::error::RecvError>),
    Text(Option<std::result::Result<Message, axum::Error>>),
}

/// 从 `{"event":"...",...}` 帧头零分配提取事件名；无法解析时视作控制帧直通，确保安全保序。
fn frame_event(raw: &str) -> &str {
    const PREFIX: &str = r#"{"event":""#;
    let Some(rest) = raw.strip_prefix(PREFIX) else {
        return "control";
    };
    rest.split_once('"').map_or("control", |(name, _)| name)
}

/// 识别轻量保活心跳帧，允许 `/ws/global` 与 `/ws/rooms` 等无 `sid` 通道直接回复 pong。
fn is_ping_event(raw: &str) -> bool {
    serde_json::from_str::<V>(raw)
        .ok()
        .and_then(|v| v["event"].as_str().map(|ev| ev == "ping"))
        .unwrap_or(false)
}

async fn await_live(
    supervisor: &crate::supervisor::Supervisor, closing: &mut watch::Receiver<bool>,
    scope: &SocketAuthority, wake: &mut LifeWatch,
) -> bool {
    loop {
        if supervisor.is_closing() || *closing.borrow() { return false; }
        match phase(scope.life.as_deref()) {
            Phase::Live => return true,
            Phase::Retired => return false,
            Phase::Quiesce => tokio::select! {
                biased;
                _ = closing.changed() => return false,
                changed = life_changed(wake) => if !changed {return false},
            },
        }
    }
}

async fn flush_deltas(
    socket: &mut WebSocket,
    host: &crate::supervisor::Supervisor,
    closing: &mut watch::Receiver<bool>,
    scope: &SocketAuthority,
    deltas: Vec<crate::ws_batch::PendingDelta>,
    delta_lives: &mut VecDeque<Life>,
) -> bool {
    for delta in deltas {
        let life = delta_lives.pop_front().flatten();
        if send(socket, host, closing, scope, life.as_deref(), &delta.raw).await == SendResult::Close {
            return false;
        }
    }
    true
}

// 冷恢复观察通道不下发队列、审批、运行中回复或工具；也不处理客户端应用命令。
async fn serve_room_observation(
    mut socket: WebSocket, app: App, scope: SocketAuthority, mut rx: broadcast::Receiver<Frame>,
    proof: crate::rooms::open_receipt::Proof,
) {
    let host = &app.supervisor;
    let mut closing = host.subscribe();
    let mut wake = scope.life.as_deref().map(SessionLife::subscribe);
    if proof.verify_current(&app).is_err() ||
        !send_local(&mut socket,host,&mut closing,&scope,&proof.frame("room.observation.ready")).await {
        return;
    }
    loop {
        if !await_live(host,&mut closing,&scope,&mut wake).await { return; }
        let changed = tokio::select! {
            biased;
            _ = closing.changed() => return,
            alive = life_changed(&mut wake) => { if !alive { return; } false },
            msg = socket.recv() => {
                if matches!(msg, None | Some(Err(_)) | Some(Ok(Message::Close(_)))) { return; }
                false
            },
            frame = rx.recv() => match frame {
                Ok(frame) => matches!(frame_event(&frame.raw), "round.snapshot" | "room.updated"),
                Err(broadcast::error::RecvError::Lagged(_)) => true,
                Err(broadcast::error::RecvError::Closed) => return,
            },
        };
        if changed && !send_local(&mut socket,host,&mut closing,&scope,&proof.frame("room.observation.changed")).await {
            return;
        }
    }
}

async fn serve(
    mut socket: WebSocket, app: App, scope: SocketAuthority,
    sid: Option<i64>, mut rx: broadcast::Receiver<Frame>,
) {
    let host = &app.supervisor;
    let mut closing = host.subscribe();
    let owner = scope.life.as_deref();
    let mut wake = owner.map(SessionLife::subscribe);
    let mut synced = 0;
    let mut batcher = crate::ws_batch::WsMicroBatcher::default();
    let mut delta_lives: VecDeque<Life> = VecDeque::new();
    let mut last_dropped = 0u64;
    let (bridge_tx, mut bridge_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let mut browser_host_id: Option<u64> = None;
    // plan-20261219-full-parity：订阅协作房间频道时立即补发当前活跃轮次快照，避免刚进入房间时漏看进度。
    if let Some(rid) = scope.key.strip_prefix('r').and_then(|s| s.parse::<i64>().ok())
        && let Some(active) = app.rooms.get(rid)
    {
        let snap = active.current();
        let frame = json!({"event": "round.snapshot", "payload": snap}).to_string();
        if !send_local(&mut socket, host, &mut closing, &scope, &frame).await {
            return;
        }
    }
    // 会话频道订阅时补发运行中回合快照（正文/思考/工具事件 + live_rev 水位）。
    if let Some(sid) = sid
        && let Some(snap) = crate::turn_live::snapshot(sid)
    {
        let run = snap["turn_id"].as_i64().unwrap_or(0);
        let check = app
            .db
            .run(false, move |c| {
                Ok(c.query_row(
                    "SELECT EXISTS(SELECT 1 FROM turns WHERE id=? AND session_id=? AND status='running')",
                    [run, sid],
                    |r| r.get::<_, bool>(0),
                )?)
            })
            .await;
        match check {
            Ok(true) => {
                // 重新取最新快照，覆盖 DB 查询期间新产生的工具调用与增量。
                let fresh = crate::turn_live::snapshot(sid).unwrap_or(snap);
                let frame = json!({"event": "session.live", "payload": fresh}).to_string();
                if !send_local(&mut socket, host, &mut closing, &scope, &frame).await {
                    return;
                }
            }
            Ok(false) => {
                crate::turn_live::clear(sid, Some(run));
            }
            // plan-1223-parity-fixes-1：多会话并发读写下的短暂 DB 错误不得清空运行中快照。
            Err(_) => {
                let frame = json!({"event": "session.live", "payload": snap}).to_string();
                if !send_local(&mut socket, host, &mut closing, &scope, &frame).await {
                    return;
                }
            }
        }
    }
    loop {
        if host.is_closing() || *closing.borrow() || phase(owner) == Phase::Retired { break; }
        let deadline = batcher.next_deadline();
        let incoming = {
            let read = socket.recv();
            tokio::pin!(read);
            let guarded = poll_fn(|cx| {
                match poll_with_life(owner, cx, |cx| {
                    if host.is_closing() {
                        return Poll::Ready(None);
                    }
                    // Tungstenite may also flush automatic Pong/Close during read.
                    read.as_mut().poll(cx)
                }) {
                    LifePoll::Transport(result) => result,
                    LifePoll::Waiting => Poll::Pending,
                    LifePoll::Retired => Poll::Ready(None),
                }
            });
            let flush_wait = async {
                match deadline {
                    Some(at) => tokio::time::sleep_until(tokio::time::Instant::from_std(at)).await,
                    None => pending::<()>().await,
                }
            };
            let ordinary = async {
                tokio::select! {
                    frame = rx.recv() => Incoming::Frame(frame),
                    Some(raw) = bridge_rx.recv() => Incoming::Bridge(raw),
                    message = guarded => Incoming::Text(message),
                    _ = flush_wait => Incoming::Flush,
                }
            };
            tokio::select! {
                biased;
                _ = closing.changed() => break,
                changed = life_changed(&mut wake) => if changed {Incoming::Wake} else {break},
                incoming = ordinary => incoming,
            }
        };
        match incoming {
            Incoming::Wake => continue,
            Incoming::Bridge(raw) => {
                if !send_local(&mut socket, host, &mut closing, &scope, &raw).await {
                    break;
                }
            }
            Incoming::Flush => {
                if let Some(deltas) = batcher.poll_flush(Instant::now())
                    && !flush_deltas(&mut socket, host, &mut closing, &scope, deltas, &mut delta_lives).await
                {
                    break;
                }
            }
            Incoming::Frame(frame) => {
                let frame = match frame {
                    Ok(f) => f,
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // plan-1223-parity-fixes-1：通道滞后时通知重同步并补发最新 session.live，不直接掐断连接。
                        if !send_local(
                            &mut socket,
                            host,
                            &mut closing,
                            &scope,
                            r#"{"event":"sync.response","payload":{"reset_required":true,"reason":"channel_lagged"}}"#,
                        )
                        .await
                        {
                            break;
                        }
                        if let Some(sid) = sid
                            && let Some(snap) = crate::turn_live::snapshot(sid)
                            && !send_local(
                                &mut socket,
                                host,
                                &mut closing,
                                &scope,
                                &json!({"event": "session.live", "payload": snap}).to_string(),
                            )
                            .await
                        {
                            break;
                        }
                        continue;
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                };
                if frame.seq != 0 && frame.seq <= synced {
                    continue;
                }
                let event = frame_event(&frame.raw);
                let action = batcher.push(frame.seq, event, (*frame.raw).to_owned(), Instant::now());
                let cur_dropped = batcher.dropped_deltas();
                if cur_dropped > last_dropped {
                    for _ in 0..(cur_dropped - last_dropped) {
                        delta_lives.pop_front();
                    }
                    last_dropped = cur_dropped;
                }
                let send_ok = match action {
                    crate::ws_batch::OutboundAction::Buffered => {
                        delta_lives.push_back(frame.life);
                        true
                    }
                    crate::ws_batch::OutboundAction::FlushDeltas(deltas) => {
                        delta_lives.push_back(frame.life);
                        flush_deltas(&mut socket, host, &mut closing, &scope, deltas, &mut delta_lives).await
                    }
                    crate::ws_batch::OutboundAction::FlushThenControl { deltas, control_raw, .. } => {
                        flush_deltas(&mut socket, host, &mut closing, &scope, deltas, &mut delta_lives).await
                            && send(&mut socket, host, &mut closing, &scope, frame.life.as_deref(), &control_raw).await != SendResult::Close
                    }
                };
                if !send_ok {
                    break;
                }
                if batcher.take_needs_resync() {
                    // plan-1223-subagent-pop-1：微窗合批仅淘汰高频增量（控制帧与 message.created 零丢失直通），
                    // 改为非破坏性通知并补发 session.live，避免客户端误重置已配对的工具调用。
                    if !send_local(
                        &mut socket,
                        host,
                        &mut closing,
                        &scope,
                        r#"{"event":"sync.response","payload":{"reset_required":false,"reason":"slow_subscriber_delta"}}"#,
                    )
                    .await
                    {
                        break;
                    }
                    if let Some(sid) = sid
                        && let Some(snap) = crate::turn_live::snapshot(sid)
                        && !send_local(
                            &mut socket,
                            host,
                            &mut closing,
                            &scope,
                            &json!({"event": "session.live", "payload": snap}).to_string(),
                        )
                        .await
                    {
                        break;
                    }
                }
            }
            Incoming::Text(frame) => {
                let Some(Ok(frame)) = frame else { break };
                let raw = match frame { Message::Close(_) => break, Message::Text(s) => s, _ => continue };
                // plan-20261219-full-parity：全局与房间通道同样需响应 ping 保活与 approval.explain 风险解释。
                if is_ping_event(&raw) {
                    if !send_local(
                        &mut socket,
                        host,
                        &mut closing,
                        &scope,
                        r#"{"event":"pong","payload":{}}"#,
                    )
                    .await
                    {
                        break;
                    }
                    continue;
                }
                if let Ok(peek) = serde_json::from_str::<V>(&raw) {
                    let ev = peek["event"].as_str().unwrap_or_default();
                    let pl = &peek["payload"];
                    if ev == "approval.explain" {
                        let aid = pl["approval_id"].as_str().unwrap_or_default().to_owned();
                        let snap = app.approvals.snapshot(&aid).filter(|(owner, _, _)| sid.is_none() || *owner == sid.unwrap());
                        let mut explanation = snap
                            .as_ref()
                            .map(|(_, tool, detail)| crate::agent_tools::format_policy_explanation(tool, detail))
                            .unwrap_or_else(|| {
                                json!({"approval_id": aid, "risk": "unknown", "summary": "未找到对应的待审批请求或已过期。", "advice": "请刷新待审批列表核对。"})
                            });
                        explanation["source"] = json!("rule");
                        let dedicated_model_id = crate::global::limits().approval_explain_model_id;
                        let dedicated_effort = crate::global::approval_explain_effort();
                        let mut used_model = false;
                        let mut fallback_note = "";
                        if let Some((owner_sid, tool_name, detail)) = snap.clone() {
                            // plan-r0108-4 / plan-r0108-14：专用模型优先，否则回落当前会话/运行中代理模型，统一支持 BYOK、Ta+3 与外部账号。
                            let detail_effort = detail["reasoning_effort"].as_str().unwrap_or("").trim().to_owned();
                            let detail_model_id = detail["model_id"].as_i64().unwrap_or(0);
                            let explain_effort = if !dedicated_effort.is_empty() { dedicated_effort } else { detail_effort };
                            if let Some(resolved) = crate::aux_model::resolve(&app, owner_sid, dedicated_model_id, detail_model_id).await {
                                let model_name = resolved.model_name.clone();
                                let prompt = {
                                    let mut lines = vec![format!("被审批的工具：{tool_name}")];
                                    if let Some(lbl) = detail["summary"].as_str().filter(|s| !s.is_empty()) {
                                        lines.push(format!("动作概述：{lbl}"));
                                    }
                                    if let Some(risk) = detail["risk"].as_str().filter(|s| !s.is_empty()) {
                                        lines.push(format!("系统识别风险：{risk}"));
                                    }
                                    lines.push(format!("调用参数：{}", detail["args"]));
                                    lines.push("\n请按系统要求输出要点。".into());
                                    lines.join("\n")
                                };
                                let mut req = json!({
                                    "model": model_name,
                                    "stream": true,
                                    "max_tokens": 2048,
                                    "messages": [
                                        {"role": "system", "content": "你是开发工具里的命令与文件操作解释器。用户正在决定是否批准一个操作，请用简明中文说明这个操作「要做什么、会影响什么、有什么风险」。要求：1. 只输出 2~4 条要点，每条一行，以「- 」开头，不要标题、编号或代码块；2. 每条不超过 60 字；3. 第 1 条说用途，中间说影响范围，最后一条说明风险等级与后果；4. 只依据事实推断，不要编造路径或参数，不要输出建议用户如何操作的话。"},
                                        {"role": "user", "content": prompt},
                                    ],
                                });
                                if !explain_effort.is_empty() && !resolved.api_format.eq_ignore_ascii_case("ta3") {
                                    req["reasoning_effort"] = json!(explain_effort);
                                }
                                let (mut reply, feed) = crate::aux_model::build_reply(&app, owner_sid, &resolved);
                                let send = tokio::time::timeout(
                                    std::time::Duration::from_secs(30),
                                    app.engine.wire.send_with_admission(&req, &mut reply, &feed, || app.supervisor.is_closing()),
                                ).await;
                                if !reply.text.trim().is_empty() {
                                    used_model = true;
                                    let model_text = reply.text.trim().to_owned();
                                    explanation["source"] = json!("model");
                                    explanation["model_name"] = json!(model_name);
                                    if !explain_effort.is_empty() {
                                        explanation["reasoning_effort"] = json!(explain_effort);
                                    }
                                    explanation["summary"] = json!(model_text);
                                    explanation["advice"] = json!("");
                                    let _ = send_local(
                                        &mut socket,
                                        host,
                                        &mut closing,
                                        &scope,
                                        &json!({"event":"approval.explain.delta","payload":{"approval_id":aid,"delta":model_text,"source":"model","model_name":model_name}}).to_string(),
                                    ).await;
                                } else {
                                    fallback_note = if send.is_err() {
                                        "模型解释超时，已回落规则说明。"
                                    } else {
                                        if let Ok(Err(ref e)) = send {
                                            eprintln!("[approval.explain] 模型 {model_name} 调用失败: {}", e.1["message"].as_str().unwrap_or("unknown"));
                                        }
                                        "模型未返回解释正文，已回落规则说明。"
                                    };
                                }
                            } else {
                                fallback_note = "未找到可用的专用或会话模型，已回落规则说明。";
                            }
                        }
                        if !used_model {
                            if !fallback_note.is_empty() {
                                explanation["note"] = json!(fallback_note);
                            }
                            let delta_text = format!(
                                "{}\n{}",
                                explanation["summary"].as_str().unwrap_or(""),
                                explanation["advice"].as_str().unwrap_or("")
                            );
                            let _ = send_local(
                                &mut socket,
                                host,
                                &mut closing,
                                &scope,
                                &json!({"event":"approval.explain.delta","payload":{"approval_id":aid,"delta":delta_text,"source":"rule"}}).to_string(),
                            ).await;
                        }
                        let _ = send_local(
                            &mut socket,
                            host,
                            &mut closing,
                            &scope,
                            &json!({"event":"approval.explain.done","payload":{"approval_id":aid,"explanation":explanation}}).to_string(),
                        ).await;
                        if !send_local(
                            &mut socket,
                            host,
                            &mut closing,
                            &scope,
                            &json!({"event":"approval.explain","payload":{"approval_id":aid,"explanation":explanation}}).to_string(),
                        )
                        .await
                        {
                            break;
                        }
                        continue;
                    }
                    if ev == "browser.host.hello" && sid.is_none() {
                        if let Some(old) = browser_host_id.take() {
                            crate::browser_bridge::global().unregister(old);
                        }
                        let (cid, _hid) = crate::browser_bridge::global().register(pl, bridge_tx.clone());
                        browser_host_id = Some(cid);
                        continue;
                    }
                    if ev == "browser.response" && sid.is_none() {
                        let _ = crate::browser_bridge::global().resolve(pl);
                        continue;
                    }
                    if ev.starts_with("browser.") {
                        let req_id = pl["request_id"].as_str().unwrap_or_default();
                        let connected = crate::browser_bridge::global().has_host();
                        if !send_local(
                            &mut socket,
                            host,
                            &mut closing,
                            &scope,
                            &json!({"event":"ack","payload":{"ref":req_id,"event":ev,"ok":false,"error":if connected{"浏览器指令需经服务端工具发起"}else{"当前内置浏览器代理未连接或不支持远程指令"}}}).to_string(),
                        )
                        .await
                        {
                            break;
                        }
                        continue;
                    }
                }
                let Some(sid) = sid else { continue };
                if !await_live(host, &mut closing, &scope, &mut wake).await { break; }
                let Ok(v) = serde_json::from_str::<V>(&raw) else {
                    if !send_local(&mut socket, host, &mut closing, &scope,
                        r#"{"event":"error","payload":{"code":"bad_json","message":"invalid json"}}"#).await
                    { break; }
                    continue;
                };
                let p = &v["payload"];
                match v["event"].as_str().unwrap_or_default() {
                    "sync.request" => {
                        let Some((events, seq, reply)) = app.hub.sync_cursor(&scope, p["last_seq"].as_u64(), p.get("cursor_generation"))
                        else { break };
                        synced = seq;
                        let reset_only = events.is_empty() && reply["payload"]["reset_required"] == true;
                        for frame in events {
                            if send(&mut socket, host, &mut closing, &scope, frame.life.as_deref(), &frame.raw).await != SendResult::Sent {
                                return;
                            }
                        }
                        if !send_local(&mut socket, host, &mut closing, &scope, &reply.to_string()).await {break;}
                        // plan-1223-parity-fixes-1：握手/reset 将 synced 推至当前 seq 后立即补发一次最新 session.live，
                        // 消除订阅至 sync.request 间隙中 tool.call/tool.result 被 frame.seq<=synced 过滤的黑洞。
                        if reset_only
                            && let Some(snap) = crate::turn_live::snapshot(sid)
                            && !send_local(
                                &mut socket,
                                host,
                                &mut closing,
                                &scope,
                                &json!({"event": "session.live", "payload": snap}).to_string(),
                            )
                            .await
                        {
                            break;
                        }
                    }
                    "approval.response" => {
                        let Some(ack) = app.approvals.resolve_ws(&app.db, &app.hub, &scope, sid, p).await else { break };
                        if !send_local(&mut socket, host, &mut closing, &scope, &json!({"event":"ack","payload":ack}).to_string()).await {break;}
                    }
                    "terminal.input" => app.hub.publish_terminal(&scope, sid, p.clone()),
                    "cancel" => if let Some(id) = p["turn_id"].as_i64() {
                        let ok = crate::generation::cancel_exact_ws(&app, scope.clone(), sid, id).await.unwrap_or(false);
                        if !send_local(&mut socket, host, &mut closing, &scope,
                            &json!({"event":"ack","payload":{"ref":format!("cancel:{id}"),"ok":ok}}).to_string()).await {break;}
                    },
                    _ => {}
                }
            }
        }
    }
    if let Some(cid) = browser_host_id.take() {
        crate::browser_bridge::global().unregister(cid);
    }
}
