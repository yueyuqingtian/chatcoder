//! plan-20261219-full-parity / plan-r0108-13：Rust 本地多步智能体工具执行循环。
//! 复刻老版 agent_loop 核心契约：多工具并发累积 -> 策略/审批（支持记住授权）-> 执行落盘 ->
//! turn_snapshots 变更追踪 -> tool.call / tool.output / tool.result WS 实时广播 -> 续推下一轮直至收尾。
#[path = "agent_loop_support.rs"]
mod support;
#[path = "agent_loop_control.rs"]
mod control;

pub use support::ToolBatch;
pub(crate) use support::{merge_usage, repair_tool_args};

use crate::{
    App,
    agent_tools::{self, PolicyVerdict, ToolContext},
    questions::DriveEnd,
    store::*,
    wire::{Feed, Reply, SendEnd, Transport},
};
use crate::agent_compact::budget;
use std::time::Instant;
use support::{
    ActorCfg, DESKTOP_RULE, OverlayGuard, add_note, agent_tools_out_err, agent_tools_out_ok,
    apply_subagent_reminder, args_preview, build_subagent_reminder, compact_visual_history,
    drain_injected, load_actor_cfg, preview,
};
use tokio::sync::{OwnedSemaphorePermit, watch};

#[allow(clippy::too_many_arguments)]
pub(crate) async fn drive_agent(
    app: &App,
    wire: &Transport,
    ctx: &ToolContext,
    mut request: V,
    reply: &mut Reply,
    feed: &Feed,
    tid: i64,
    _permit: OwnedSemaphorePermit,
    seal: &watch::Receiver<bool>,
    provider_polled: &mut bool,
    mut history_rows: usize,
    mut history_ids: Vec<Vec<i64>>,
    main_model_id: i64,
) -> Result<DriveEnd> {
    reply.set_agent_tools(true);
    // plan-20261219-full-parity / plan-fix24-11：智能体与工作流模式同享已启用 MCP 动态工具 schema（最多 48 个）。
    let mcp_binding = if matches!(ctx.mode.as_str(), "agent" | "workflow")
        && let Some(arr) = request["tools"].as_array_mut()
    {
        let builtins = crate::addon_builtins::schemas(&app.db).await;
        let slots = 48usize.saturating_sub(builtins.len());
        arr.extend(builtins.into_iter().take(48));
        Some(crate::mcp_runtime::load_catalog(&app.db).await.offer(arr, slots))
    } else { None };
    let mut recorded_fixed=None;
    let request_model_is_deepseek = request["model"].as_str().is_some_and(|s| s.to_ascii_lowercase().contains("deepseek"));
    let (session,agent)=(ctx.sid,feed.agent);
    let window=if feed.room.is_some(){0}else{
        app.db.run(false,move|c|budget::resolve_session_window(c,session,Some(agent))).await? as u64
    };
    let mut prior_usage = V::Null;
    let mut compact_tracker = if feed.room.is_some() {
        crate::agent_compact::llm::Tracker::default()
    } else {
        crate::agent_compact::llm::Tracker::seed(app, ctx.sid, window as usize).await
    };
    let mut first_overall: Option<i64> = None;
    let mut step_index = 0usize;
    let mut ta3_step = 0usize;
    // plan-r0108-2 / plan-r0108-4：RAII 守卫确保电脑操控退出时必发 desktop.overlay(end)。
    let mut overlay_guard = OverlayGuard { hub: app.hub.clone(), sid: ctx.sid, tid, active: false, has_reply: false };
    let has_desktop_tool = feed.room.is_none()
        && request["tools"].as_array().is_some_and(|list| {
            list.iter().any(|s| s["function"]["name"].as_str().is_some_and(|n| n == "desktop_observe" || n == "desktop_control"))
        });
    let mut handed_back=false;
    if has_desktop_tool && let Some(msgs) = request["messages"].as_array_mut() {
        if let Some(first) = msgs.first_mut()
            && first["role"] == "system"
            && let Some(existing) = first["content"].as_str()
        {
            first["content"] = json!(format!("{existing}\n\n{DESKTOP_RULE}"));
        } else {
            msgs.insert(0, json!({"role": "system", "content": DESKTOP_RULE}));
        }
    }
    let actor_id = crate::global::limits().desktop_actor_model_id;
    let mut local_actor_pending: bool = feed.room.is_none()
        && has_desktop_tool
        && reply.ta3.is_none()
        && reply.external.is_none()
        && actor_id == 0
        && crate::desktop_models::active_enabled_tier().is_some();
    let mut actor_cfg: Option<ActorCfg> = if feed.room.is_none()
        && has_desktop_tool
        && reply.ta3.is_none()
        && reply.external.is_none()
        && actor_id > 0
    {
        load_actor_cfg(app, wire, ctx.sid, tid, feed.agent, actor_id).await
    } else {
        None
    };
    let can_focus=feed.room.is_none() && reply.ta3.is_none() && reply.external.is_none() &&
        (has_desktop_tool || control::offered(&request,"browser_snapshot"));
    let mut focus=if can_focus{control::State::initial(&request)}else{control::State::default()};
    let effort=if can_focus{app.db.run(false,move |c|Ok(control::fast_effort(c,main_model_id))).await?}else{None};
    let has_subagent_tool = feed.room.is_none()
        && request["tools"].as_array().is_some_and(|list| {
            list.iter()
                .any(|s| s["function"]["name"].as_str() == Some("spawn_subagent"))
        });
    loop {
        if app.supervisor.is_closing() || *seal.borrow() {
            return Ok(DriveEnd::HostClosing);
        }
        // plan-20261219-full-parity：每步模型调用前吸纳运行中注入的用户补充消息。
        // plan-ui02-1 协作与主会话的编号可相同，不消费会话输入或审批。
        let injected = if feed.room.is_some() {
            let bound = ctx.clone();
            app.db.run(false, move |c| crate::room_runtime::room_tools::verify(c, &bound)).await?;
            Vec::new()
        } else { drain_injected(app.inputs.drain(ctx.sid, tid, false).await, &mut reply.dialogue,&mut history_ids) };
        let had_injected = !injected.is_empty();
        if had_injected
            && let Some(msgs) = request["messages"].as_array_mut()
        {
            msgs.extend(injected);
        }
        let note_start=reply.dialogue.notes.len();
        let step_start_text = reply.text.len();
        let step_start_thinking = reply.thinking.len();
        reply.next_step();
        reply.first = None;
        let closing_flag = || app.supervisor.is_closing() || *seal.borrow();
        let ta3_request = reply.ta3.is_some();
        let mut outbound = request.clone();
        // plan-1223-parity-fixes-1：首步与子代理运行期间注入实时并发额度提醒（对齐老版 loop_request.py）。
        if had_injected { focus.interrupt(); }
        let mut fast=can_focus && focus.prepare(&mut outbound,effort);
        let subagent_reminder = if has_subagent_tool && !fast {
            let r = build_subagent_reminder(app, ctx.sid, step_index).await;
            apply_subagent_reminder(&mut outbound, &r, ta3_request);
            r
        } else { None };
        if !ta3_request
            && step_index > 0
            && fast
            && crate::global::limits().desktop_actor_model_id == 0
            && actor_cfg.is_none()
            && local_actor_pending
        {
            local_actor_pending = false;
            // plan-r0108-10：仅在真实进入连续操控步骤时才按需拉起本机 llama-server.exe，普通聊天零显存占用。
            if let Ok((tier_name, url, win)) = crate::desktop_models::ensure_running().await {
                actor_cfg = Some(ActorCfg {
                    id: 0,
                    name: tier_name,
                    provider: "local-desktop".into(),
                    format: crate::protocol::Format::Chat,
                    binding: None,
                    local_url: Some(url),
                    window: win,
                    effort: None,
                });
            }
        }
        let mut use_actor = !ta3_request
            && step_index > 0
            && fast
            && actor_cfg.as_ref().is_some_and(|a| crate::global::limits().desktop_actor_model_id == a.id);
        let mut active_window = if use_actor {
            actor_cfg.as_ref().map(|a| a.window).filter(|&w| w > 0).unwrap_or(window)
        } else {
            window
        };
        let apply_step_opts = |out: &mut V, fast_mode:bool| {
            if ta3_request { crate::ta3_compat::outbound(out); }
            else if fast_mode { focus.prepare(out,effort); }
        };
        if ta3_request { crate::ta3_compat::outbound(&mut outbound); }
        let mut send_budget = budget::window(Some(active_window as i64));
        let ratio = crate::global::limits().compact_ratio;
        let main_budget = budget::window(Some(window as i64));
        // plan-core4-1228：快模型和主模型统一按实际可见工具估算，协作房间不得写入同号会话。
        let mut est_raw=budget::request_cost(&outbound);
        let mut used_tokens = compact_tracker.used_tokens(est_raw);
        // 小窗口快模型装不下时优先回退主模型，避免误触发整会话压缩。
        if use_actor && main_budget > send_budget && used_tokens >= budget::threshold(send_budget, ratio) {
            use_actor = false;
            active_window = window;
            send_budget = main_budget;
            est_raw = budget::request_cost(&outbound);
            used_tokens = compact_tracker.used_tokens(est_raw);
        }
        // plan-compact-ai-1226：步前达阈值（如 90%）时真实调用 AI 模型生成结构化摘要并广播状态，绝不静默腰斩历史。
        if feed.room.is_none()
            && send_budget > 0
            && used_tokens >= budget::threshold(send_budget, ratio)
            && compact_tracker.can_auto_compact()
        {
            match crate::agent_compact::llm::compact_now(
                app, feed, ctx.sid, tid, main_model_id, send_budget, used_tokens, "pressure", false,
                &mut request, &mut history_rows, &mut history_ids, &mut compact_tracker, Some(reply), &closing_flag,
            ).await {
                Ok(crate::agent_compact::llm::CompactOutcome::HostClosing) => return Ok(DriveEnd::HostClosing),
                Ok(crate::agent_compact::llm::CompactOutcome::Compacted) => {
                    if prior_usage.is_object() {
                        prior_usage["last_prompt_tokens"] = json!(0);
                    }
                    outbound = request.clone();
                    apply_subagent_reminder(&mut outbound, &subagent_reminder, ta3_request);
                    apply_step_opts(&mut outbound, fast);
                    est_raw = budget::request_cost(&outbound);
                    used_tokens = est_raw;
                }
                Ok(crate::agent_compact::llm::CompactOutcome::Skipped) | Err(_) => {}
            }
        }
        if est_raw > send_budget {
            let mut relieved = 0usize;
            if let Some(msgs) = outbound["messages"].as_array_mut() {
                relieved += compact_visual_history(msgs, 1, 1);
                relieved += budget::compact_tool_history(msgs, false);
            }
            if relieved > 0 {
                est_raw = budget::request_cost(&outbound);
                feed.emit("compact.tools", json!({"session_id":ctx.sid,"turn_id":tid,"scope":"tool_history"}));
            }
            if est_raw > send_budget && feed.room.is_none() {
                let msg = format!("本轮请求估算约 {used_tokens} tokens，超过模型窗口 {send_budget} tokens，且自动压缩未成功（未丢弃原历史）。请手动压缩、精简输入或新开会话。");
                return Err(fail(413, msg));
            }
        }
        let mut est_sent = est_raw;
        let send_end = {
            let mut overflow_retries = 0u8;
            let mut actor_retried = false;
            loop {
                let mut active_use_actor = use_actor && !actor_retried && fast
                    && actor_cfg.as_ref().is_some_and(|a| crate::global::limits().desktop_actor_model_id == a.id);
                let saved_transport = if active_use_actor && let Some(actor) = actor_cfg.as_ref() {
                    if actor.local_url.is_some() {
                        crate::desktop_models::touch_used();
                    }
                    let prev_model = outbound["model"].clone();
                    let prev_effort=outbound.as_object_mut().and_then(|o|o.remove("reasoning_effort"));
                    if let Some(level)=actor.effort{outbound["reasoning_effort"]=json!(level);}
                    outbound["model"] = json!(actor.name);

                    let prev = reply.swap_transport(actor.format, actor.binding.clone().map(|b| (b, app.db.clone(), tid)));
                    let prev_local = reply.swap_local_url(actor.local_url.clone());
                    let prev_usage = reply.meter.as_mut().map(|meter| meter.swap_model(actor.id, actor.name.clone(), actor.provider.clone()));
                    Some((prev.0, prev.1, prev_local, prev_model, prev_usage, prev_effort))
                } else {
                    active_use_actor = false;
                    None
                };
                if feed.room.is_none(){
                    let fixed=budget::fixed_overhead(&outbound);
                    if recorded_fixed!=Some(fixed){
                        app.db.run(true,move |c|budget::record_fixed_overhead(c,session,fixed)).await?;
                        recorded_fixed=Some(fixed);
                    }
                }
                if fast {reply.deferred_start=Some((step_start_text,step_start_thinking));}
                reply.ta3_step = ta3_request.then_some(ta3_step);
                let mut res = {
                    #[cfg(windows)]
                    if has_desktop_tool {
                        crate::desktop_info::tools::set_active_model(
                            ctx.sid,
                            outbound["model"].as_str().unwrap_or(""),
                        );
                    }
                    if closing_flag() {
                        Ok(SendEnd::HostClosing)
                    } else {
                        // A cancelled in-flight poll has unknown delivery, even on the first step.
                        *provider_polled = true;
                        wire.send_with_admission(&outbound, reply, feed, closing_flag).await
                    }
                };
                let need_planner=fast && matches!(&res,Ok(SendEnd::Complete)) && !control::actions_only(reply,&outbound);
                if fast {
                    if matches!(&res,Ok(SendEnd::Complete)) && !need_planner {
                        reply.deferred_start=None;
                        for (event,fragment) in [("thinking.delta",&reply.thinking[step_start_thinking..]),("token.delta",&reply.text[step_start_text..])]{
                            if !fragment.is_empty(){feed.emit(event,json!({"agent_id":feed.agent,"delta":fragment}));}
                        }
                    }else{
                        reply.discard_deferred();
                        if need_planner {res=Err(fail(409,"操控已转回主模型进行规划或验收"));}
                    }
                }
                if let Some((orig_fmt,orig_binding,orig_local,orig_model,orig_usage,orig_effort))=saved_transport{
                    if let Some(level)=orig_effort{outbound["reasoning_effort"]=level;}
                    else if let Some(obj)=outbound.as_object_mut(){obj.remove("reasoning_effort");}
                    if let (Some(meter), Some((mid,name,provider))) = (&mut reply.meter, orig_usage) {
                        meter.swap_model(mid,name,provider);
                    }
                    let _ = reply.swap_local_url(orig_local);
                    let _ = reply.swap_transport(orig_fmt, orig_binding);
                    outbound["model"] = orig_model;
                }
                match res {
                    Ok(end) => break Ok(end),
                    Err(err) if (active_use_actor || need_planner ||
                        (fast && matches!(err.0.as_u16(),400|422) && err.1["message"].as_str().is_some_and(|s|s.contains("reasoning")||s.contains("minimal"))))
                        && !closing_flag() => {
                        // plan-core4-1228：非动作响应从未派发工具，只重做规划，不能重复已经执行的操作。
                        if need_planner && reply.usage.is_object(){prior_usage=merge_usage(&prior_usage,&reply.usage);}
                        if active_use_actor && !need_planner{actor_cfg=None;}
                        reply.usage=V::Null;
                        reply.first=None;
                        actor_retried=true;
                        fast=false;
                        send_budget=main_budget;
                        outbound=request.clone();
                        apply_subagent_reminder(&mut outbound,&subagent_reminder,ta3_request);
                        apply_step_opts(&mut outbound,false);
                        if budget::request_cost(&outbound)>send_budget && let Some(msgs)=outbound["messages"].as_array_mut(){
                            compact_visual_history(msgs,1,1);
                            budget::compact_tool_history(msgs,true);
                        }
                        est_sent=budget::request_cost(&outbound);
                        if est_sent>send_budget{
                            break Err(fail(413,"主模型完整规划请求超过窗口，请压缩历史后继续。未派发操控动作。"));
                        }
                        reply.next_step();
                        continue;
                    }
                    Err(err) if overflow_retries < 2
                        && crate::wire::is_context_overflow(err.0.as_u16(), err.1["message"].as_str().unwrap_or(""))
                        && !closing_flag() =>
                    {
                        // plan-compact-ai-1226：超窗重试禁止静默 halve_history；先折叠旧画面/工具输出，仍需缩容则走应急 AI 摘要压缩。
                        overflow_retries += 1;
                        let mut recovered = false;
                        if overflow_retries == 1 && let Some(msgs) = outbound["messages"].as_array_mut() {
                            let relieved = compact_visual_history(msgs, 1, 1) + budget::compact_tool_history(msgs, true);
                            if relieved > 0 {
                                est_sent = budget::request_cost(&outbound);
                                feed.emit("compact.tools", json!({"session_id":ctx.sid,"turn_id":tid,"scope":"overflow_tool_relief"}));
                                recovered = true;
                            }
                        }
                        if !recovered && feed.room.is_none() && compact_tracker.can_auto_compact() {
                            match crate::agent_compact::llm::compact_now(
                                app, feed, ctx.sid, tid, main_model_id, main_budget, est_raw.max(main_budget),
                                "context-overflow", true, &mut request, &mut history_rows, &mut history_ids,
                                &mut compact_tracker, Some(reply), &closing_flag,
                            ).await {
                                Ok(crate::agent_compact::llm::CompactOutcome::HostClosing) => return Ok(DriveEnd::HostClosing),
                                Ok(crate::agent_compact::llm::CompactOutcome::Compacted) => {
                                    if prior_usage.is_object() {
                                        prior_usage["last_prompt_tokens"] = json!(0);
                                    }
                                    outbound = request.clone();
                                    apply_subagent_reminder(&mut outbound, &subagent_reminder, ta3_request);
                                    apply_step_opts(&mut outbound, fast);
                                    est_sent = budget::request_cost(&outbound);
                                    recovered = true;
                                }
                                Ok(crate::agent_compact::llm::CompactOutcome::Skipped) | Err(_) => {}
                            }
                        }
                        if !recovered { break Err(err); }
                        if ta3_request {
                            // 上游已返回 413/超窗说明前次 admit 已写入审计表，压缩重发必须顺延权威 step。
                            ta3_step += 1;
                            reply.ta3_step = Some(ta3_step);
                        }
                        reply.text.truncate(step_start_text);
                        reply.thinking.truncate(step_start_thinking);
                        reply.next_step();
                    }
                    Err(err) => break Err(err),
                }
            }
        };
        if let Ok(SendEnd::HostClosing) = send_end {
            return Ok(DriveEnd::HostClosing);
        }
        send_end?;
        if let Some(p) = reply.usage["prompt_tokens"].as_u64().filter(|&n| n > 0) {
            compact_tracker.observe(est_sent, p as usize);
            reply.last_est_raw_tokens=est_sent;reply.compact_reset=false;
        }
        if !reply.batch.ready && !reply.thinking.is_empty() {
            feed.emit("thinking.done", json!({"agent_id": feed.agent, "turn_id": tid, "full_text": reply.thinking}));
        }
        let call_first = reply.first;
        if first_overall.is_none() {
            first_overall = call_first;
        }
        if !reply.batch.ready || reply.batch.items.is_empty() {
            // plan-1223-parity-fixes-1：最终模型回复流式期间注入的直接发送消息不得丢弃，关门前再 drain 一次续跑。
            if feed.room.is_none() {
                let late = app.inputs.drain(ctx.sid, tid, true).await;
                if !late.is_empty() {
                    reply.dialogue.notes.extend(crate::turn_live::drain_notes(ctx.sid, tid));
                    step_index += 1;
                    ta3_step += 1;
                    prior_usage = merge_usage(&prior_usage, &reply.usage);
                    reply.usage = V::Null;
                    reply.seal_view_step(step_start_text, step_start_thinking);
                    let step_text = reply.text[step_start_text..].to_owned();
                    let step_thinking = &reply.thinking[step_start_thinking..];
                    if !step_thinking.is_empty() {
                        add_note(&mut reply.dialogue, "thinking", json!({"text": step_thinking}));
                    }
                    if !step_text.is_empty() {
                        add_note(&mut reply.dialogue, "text", json!({"text": step_text}));
                    }
                    if !step_text.is_empty(){crate::agent_compact::live::track_step(&mut history_ids,&reply.dialogue.notes,note_start,0,0);}
                    focus.interrupt();
                    let late_clean = drain_injected(late, &mut reply.dialogue,&mut history_ids);
                    if let Some(msgs) = request["messages"].as_array_mut() {
                        if !step_text.is_empty() {
                            msgs.push(json!({"role": "assistant", "content": step_text}));
                        }
                        msgs.extend(late_clean);
                    }
                    continue;
                }
            }
            if !reply.text.is_empty() {
                feed.emit("token.done", json!({"agent_id": feed.agent, "turn_id": tid, "full_text": reply.text}));
            }
            if overlay_guard.active {
                let final_reply = reply.text[step_start_text..].trim();
                if !final_reply.is_empty() {
                    overlay_guard.has_reply = true;
                    app.hub.publish(ctx.sid, "desktop.overlay", json!({"session_id":ctx.sid,"turn_id":tid,"phase":"reply","text":final_reply}));
                }
            }
            if prior_usage.is_object() {
                reply.usage = merge_usage(&prior_usage, &reply.usage);
            }
            if reply.first.is_none() {
                reply.first = first_overall;
            }
            crate::agent_context::run_hooks(app, ctx, feed, "turn_end", "", &json!({"session_id": ctx.sid, "turn_id": tid})).await;
            return Ok(DriveEnd::Complete);
        }
        step_index += 1;
        ta3_step += 1;
        prior_usage = merge_usage(&prior_usage, &reply.usage);
        reply.usage = V::Null;
        if feed.room.is_none() {
            reply.dialogue.notes.extend(crate::turn_live::drain_notes(ctx.sid, tid));
        }
        reply.seal_view_step(step_start_text, step_start_thinking);
        let step_text = reply.text[step_start_text..].to_owned();
        // plan-mid1-1 续答和用量统计仍需整轮文本，落库只截取本步新增部分，工具前后的正文不能合并。
        let step_thinking = &reply.thinking[step_start_thinking..];
        if !step_thinking.is_empty() {
            add_note(&mut reply.dialogue, "thinking", json!({"text":step_thinking}));
        }
        if !step_text.is_empty() {
            add_note(&mut reply.dialogue, "text", json!({"text":step_text}));
            if overlay_guard.active {
                app.hub.publish(ctx.sid, "desktop.overlay", json!({"session_id":ctx.sid,"turn_id":tid,"phase":"reply","text":step_text.trim()}));
            }
        }
        // JS 字符串按 UTF-16 切片，不能把 Rust 字节偏移传给中文和表情正文。
        let text_end = reply.text.encode_utf16().count();
        let thinking_end = reply.thinking.encode_utf16().count();
        let mut batch_calls = reply.batch.items.clone();
        if ta3_request {
            for call in &mut batch_calls {
                crate::ta3_compat::restore_call(&mut call.name, &mut call.args);
            }
        }
        batch_calls.sort_by_key(|c| c.index);
        reply.batch.reset();

        let assistant_tool_calls: Vec<V> = batch_calls
            .iter()
            .enumerate()
            .map(|(i, tc)| {
                let id = if tc.id.is_empty() {
                    format!("call_{tid}_{step_index}_{i}")
                } else {
                    tc.id.clone()
                };
                let mut obj = json!({
                    "id": id,
                    "type": "function",
                    "function": {"name": tc.name, "arguments": if tc.args.is_empty() { "{}" } else { &tc.args }},
                });
                if let Some(sig) = &tc.thought_signature {
                    obj["thought_signature"] = json!(sig);
                }
                obj
            })
            .collect();
        let mut assistant_msg = json!({
            "role": "assistant",
            "content": if step_text.is_empty() { V::String(String::new()) } else { V::String(step_text) },
            "tool_calls": assistant_tool_calls,
        });
        if let Some(msgs) = request["messages"].as_array_mut() {
            // plan-ui02-1 DeepSeek 的工具续答需要当前步骤的推理字段，避免重复拼接先前步骤。
            if reply.thinking.len() > step_start_thinking && request_model_is_deepseek {
                assistant_msg["reasoning_content"] = json!(&reply.thinking[step_start_thinking..]);
            }
            msgs.push(assistant_msg);
        }
        let mut tool_messages = Vec::with_capacity(batch_calls.len());
        let mut question_media=Vec::new();
        let mut control_step=control::Step::default();
        let mut skip_controls=false;
        for (i, tc) in batch_calls.into_iter().enumerate() {
            if app.supervisor.is_closing() || *seal.borrow() {
                return Ok(DriveEnd::HostClosing);
            }
            let call_id = assistant_tool_calls[i]["id"].as_str().unwrap_or("call_0").to_owned();
            let call_key = format!("t{tid}:s{step_index}:{i}:{}", tc.name);
            let parsed_args: V = repair_tool_args(&tc.args);
            let args_prev = args_preview(&tc.name, &parsed_args);
            let call_body = json!({
                "tool": tc.name,
                "call_key": call_key,
                "agent_name": "Main",
                "args": parsed_args,
                "args_preview": args_prev,
            });
            add_note(&mut reply.dialogue, "tool_call", call_body.clone());
            let mut ws_call = json!({
                "agent_id": feed.agent,
                "turn_id": tid,
                "call_key": call_key,
                "tool": tc.name,
                "args_preview": args_prev,
                "text_end": text_end,
                "thinking_end": thinking_end,
            });
            if parsed_args.is_object() {
                let raw_len = parsed_args.to_string().len();
                if raw_len <= 4096 {
                    ws_call["args"] = parsed_args.clone();
                } else if let Some(cmd) = parsed_args["command"].as_str().or_else(|| parsed_args["cmd"].as_str()) {
                    ws_call["args"] = json!({"command": preview(cmd, 600), "cwd": parsed_args["cwd"]});
                }
            }
            feed.emit("tool.call", ws_call);
            let t0 = Instant::now();
            // plan-mid1-1 只允许本次请求实际提供的工具进入审批和执行路径。
            let offered=control::offered(&request,&tc.name) && (!fast || control::offered(&outbound,&tc.name));
            // plan-core4-1228：同一条模型回复可能携带多组动作，前组失败后不能绕开批内中止继续下一组。
            let controlling=tc.name.starts_with("desktop_")||tc.name.starts_with("browser_");
            let mut outcome = if controlling && (skip_controls || handed_back) {
                agent_tools_out_err("上一步中止或用户已接管，未继续派发后续动作")
            } else if !offered {
                agent_tools_out_err("本轮没有启用该工具")
            } else if !parsed_args.is_object()||parsed_args.get("_raw").is_some(){
                agent_tools_out_err("工具参数不是有效的 JSON 对象")
            } else if feed.room.is_some() {
                let bound = ctx.clone();
                let name = tc.name.clone();
                let args = parsed_args.clone();
                let verdict = app.db.run(false, move |c| {
                    crate::room_runtime::room_tools::verify(c, &bound)?;
                    if !crate::room_runtime::room_tools::allowed(&bound, &name, &args) {
                        return Ok(PolicyVerdict::Deny);
                    }
                    agent_tools::evaluate_policy(c, &bound, &name, &args)
                }).await?;
                if verdict == PolicyVerdict::Allow {
                    agent_tools::execute_tool(app, ctx, &tc.name, &parsed_args, mcp_binding.as_ref()).await
                } else {
                    agent_tools_out_err("协作只允许读取策略放行的项目内目录与文件")
                }
            } else if tc.name == "ask_user_question" && overlay_guard.active {
                // plan-r0108-4：电脑操控期间硬拦截阻断提问工具，改为屏幕悬浮窗+语音播报非阻断提示，避免用户不在软件窗口导致流程死锁。
                let mut spoken = Vec::new();
                if let Some(arr) = parsed_args["questions"].as_array() {
                    for q in arr.iter().take(2) {
                        if let Some(t) = q["question"].as_str().filter(|s| !s.trim().is_empty()) {
                            spoken.push(t.trim().to_owned());
                        }
                        if let Some(opts) = q["options"].as_array() {
                            let labels: Vec<String> = opts.iter().take(4).filter_map(|o| {
                                o.as_str().or_else(|| o["label"].as_str()).map(str::to_owned)
                            }).collect();
                            if !labels.is_empty() {
                                spoken.push(format!("可选：{}", labels.join("、")));
                            }
                        }
                    }
                }
                let text = if spoken.is_empty() {
                    "我想和你确认一下下一步怎么操作，请直接说话告诉我。".to_owned()
                } else {
                    spoken.join(" ")
                };
                overlay_guard.has_reply = true;
                app.hub.publish(ctx.sid, "desktop.overlay", json!({
                    "session_id": ctx.sid, "turn_id": tid, "phase": "reply", "text": text
                }));
                agent_tools_out_ok("【已改为屏幕非阻断提示】电脑操控期间禁止调用 ask_user_question 阻断流程，你的问题已通过屏幕悬浮窗与语音播报传达给用户。请立即用一句简短自然语言结束本步并等待用户通过实时语音或消息回复，不要再次调用 ask_user_question。".to_string())
            } else if tc.name == "ask_user_question" {
                match crate::questions::normalize_args(&parsed_args) {
                    Ok(qs) => match app.approvals.ask_bound(&app.db,&app.hub, ctx.sid,tid,feed.agent,json!(qs)).await {
                        Ok(Some(mut ans)) => {
                            question_media.extend(crate::questions::take_media(&mut ans));
                            agent_tools_out_ok(ans.to_string())
                        }
                        Ok(None) => agent_tools_out_err("用户跳过或拒绝了该问题"),
                        Err(e) => agent_tools_out_err(e.1["message"].as_str().unwrap_or("提问中断")),
                    },
                    Err(e) => agent_tools_out_err(e.1["message"].as_str().unwrap_or("提问格式无效")),
                }
            } else {
                let eval_ctx = ctx.clone();
                let tname = tc.name.clone();
                let targs = parsed_args.clone();
                let verdict = app
                    .db
                    .run(false, move |c| agent_tools::evaluate_policy(c, &eval_ctx, &tname, &targs))
                    .await;
                match verdict {
                    Err(_) => agent_tools_out_err("无法读取执行策略，本次未运行工具，请检查数据库状态后重试"),
                    Ok(PolicyVerdict::Deny) => agent_tools_out_err(format!("当前模式或安全策略已拒绝调用工具 {}", tc.name)),
                    Ok(PolicyVerdict::Ask) => {
                        let summary = agent_tools::tool_summary(&tc.name, &parsed_args);
                        let risk = if matches!(tc.name.as_str(), "terminal_exec" | "desktop_control") { "high" } else { "medium" };
                        match app
                            .approvals
                            .ask_tool_call(&app.hub, ctx.sid, &tc.name, &parsed_args, &summary, risk)
                            .await
                        {
                            Ok(dec) if dec.approved => {
                                if dec.remember {
                                    let sid = ctx.sid;
                                    let tname = tc.name.clone();
                                    let pat = agent_tools::target_pattern(&tc.name, &parsed_args);
                                    let is_global = dec.remember_scope == "global";
                                    let stored = app.db.run(true, move |c| agent_tools::remember_rule(c, sid, &tname, &pat, "allow", is_global)).await.is_ok();
                                    feed.emit("approval.remembered",json!({"turn_id":tid,"session_id":sid,"tool":tc.name,
                                        "scope":dec.remember_scope,"approved":true,"saved":stored}));
                                }
                                crate::agent_context::run_hooks(app, ctx, feed, "pre_tool_use", &tc.name, &parsed_args).await;
                                let r = if matches!(tc.name.as_str(),"spawn_subagent"|"resume_subagent") {
                                    crate::subagent_runtime::execute_from_parent(app,ctx,&tc.name,&parsed_args,&request,reply).await
                                } else { agent_tools::execute_tool(app, ctx, &tc.name, &parsed_args, mcp_binding.as_ref()).await };
                                crate::agent_context::run_hooks(app, ctx, feed, "post_tool_use", &tc.name, &json!({"ok": r.ok})).await;
                                r
                            }
                            Ok(_) => agent_tools_out_err("用户拒绝了此次工具调用"),
                            Err(e) => agent_tools_out_err(e.1["message"].as_str().unwrap_or("审批已关闭")),
                        }
                    }
                    Ok(PolicyVerdict::Allow) => {
                        crate::agent_context::run_hooks(app, ctx, feed, "pre_tool_use", &tc.name, &parsed_args).await;
                        let r = if matches!(tc.name.as_str(),"spawn_subagent"|"resume_subagent") {
                                    crate::subagent_runtime::execute_from_parent(app,ctx,&tc.name,&parsed_args,&request,reply).await
                                } else { agent_tools::execute_tool(app, ctx, &tc.name, &parsed_args, mcp_binding.as_ref()).await };
                        crate::agent_context::run_hooks(app, ctx, feed, "post_tool_use", &tc.name, &json!({"ok": r.ok})).await;
                        r
                    }
                }
            };
            let elapsed_ms = t0.elapsed().as_millis() as u64;
            let recorded=if let Some(change) = outcome.file_change.clone() {
                let mut all_changes = vec![change];
                all_changes.extend(outcome.extra_file_changes.clone());
                let sid = ctx.sid;
                let ck = call_key.clone();
                let tn = tc.name.clone();
                let batch = all_changes.clone();
                let stored=app.db.run(true,move|c|{
                    for ch in &batch {
                        agent_tools::record_snapshot_change(c,sid,tid,&ck,&tn,ch)?;
                    }
                    Ok(())
                }).await.is_ok();
                let status=if stored {"recorded"} else {"unconfirmed"};
                for ch in &all_changes {
                    feed.emit("file.change",json!({"session_id":sid,"turn_id":tid,"call_key":call_key,"path":ch.rel_path,
                        "action":if ch.is_new {"created"} else {"modified"},"change_recorded":stored,"record_status":status}));
                }
                Some((stored,status))
            } else { None };
            if controlling {
                handed_back |= outcome.data["user_took_over"]==true;
                skip_controls |= !outcome.ok || outcome.data["aborted"]==true || outcome.data["outcome_unknown"]==true;
            }
            control_step.record(&tc.name,outcome.ok,&outcome.data,&outcome.output);
            if tc.name.starts_with("desktop_"){overlay_guard.active=true;}
            if let Some(media)=control::extract_visual(&tc.name,outcome.ok,&mut outcome.data){
                question_media.push(media);
            }
            let model_text = if outcome.ok {
                outcome.output.clone()
            } else if !outcome.error.is_empty() {
                outcome.error.clone()
            } else {
                "工具执行失败".to_owned()
            };
            let out_prev = preview(&model_text, 4000);
            let mut result_body = json!({
                "tool": tc.name,
                "call_key": call_key,
                "agent_name": "Main",
                "ok": outcome.ok,
                "output": outcome.output,
                "error": outcome.error,
                "duration_ms": elapsed_ms,
                "data": outcome.data,
            });
            if let Some(stat) = &outcome.change_stat {
                result_body["change_stat"] = stat.clone();
            }
            if let Some((stored,status))=recorded{
                result_body["change_recorded"]=json!(stored);result_body["record_status"]=json!(status);
            }
            add_note(&mut reply.dialogue, "tool_result", result_body);
            if feed.room.is_none() {
                reply.dialogue.notes.extend(crate::turn_live::drain_notes(ctx.sid, tid));
            }
            let mut ws_res = json!({
                "agent_id": feed.agent,
                "turn_id": tid,
                "call_key": call_key,
                "tool": tc.name,
                "ok": outcome.ok,
                "duration_ms": elapsed_ms,
                "output_preview": out_prev,
            });
            if let Some(stat) = &outcome.change_stat {
                ws_res["change_stat"] = stat.clone();
            }
            if let Some(rc) = outcome.data.get("returncode") {
                ws_res["returncode"] = rc.clone();
            }
            if let Some(note) = outcome.data.get("exit_note") {
                ws_res["exit_note"] = note.clone();
            }
            if let Some((stored,status))=recorded{
                ws_res["change_recorded"]=json!(stored);ws_res["record_status"]=json!(status);
            }
            feed.emit("tool.result", ws_res);
            tool_messages.push(json!({
                "role": "tool",
                "tool_call_id": call_id,
                "name": tc.name,
                "content": model_text,
            }));
        }
        focus.finish(control_step);
        if let Some(msgs) = request["messages"].as_array_mut() {
            if feed.room.is_none(){crate::agent_compact::live::track_step(&mut history_ids,&reply.dialogue.notes,note_start,tool_messages.len(),question_media.len());}
            msgs.extend(tool_messages);
            msgs.extend(question_media);
            // plan-core4-1228：前七帧只追加，第八帧一次性折叠最早六帧。
            compact_visual_history(msgs,8,2);
        }
    }
}
