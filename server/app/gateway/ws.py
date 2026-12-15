"""WebSocket 实时通道 + 连接管理（v2 协议）。

服务端 → 客户端事件见 packages/shared（turn/agent/thinking/token/tool/usage/approval/error 等）。
客户端 → 服务端：approval.response / terminal.input / cancel / sync.request。
全局通道（/ws/global）另承载内置浏览器宿主协议：browser.host.hello / browser.request / browser.response
（plan-20261015-browser-agent，见 orchestration/browser/bridge.py）。

v2.1（对齐 zcode 方案 3.2）：每条广播事件带会话级单调 seq + 环形缓冲区，
客户端重连后发 sync.request(last_seq) 补发断线期间丢失的事件。
"""
import asyncio
import json
import logging
import time
from collections import defaultdict, deque
from collections.abc import Callable

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from starlette.websockets import WebSocketState
from app.gateway.ws_sender import SocketSender

logger = logging.getLogger(__name__)

ws_router = APIRouter()

# 断线补偿缓冲区容量（per session）
_EVENT_BUFFER_SIZE = 500

# v967: 高频流式增量事件不入补偿缓冲、不占 seq——避免挤占 500 条环形缓冲，
# 使 sync.request 断线补偿对关键事件（message.created/turn.*/task.updated/done 类）有效。
# 这些增量由 done 事件（带 full_text）与前端切回刷新消息兜底，不影响最终一致性。
# plan-75-332: approval.explain.delta 同样属高频流式增量（逐字推送的解释文本），
# 不入缓冲不占 seq；其终态由 approval.explain.done 承担。
_STREAM_NO_BUFFER_EVENTS = frozenset({
    "token.delta", "thinking.delta", "approval.explain.delta",
})

# 转发到全局通道的清单条目上限（与服务端 todo_write 的 12 项限制一致，防御异常数据）
_TODO_FORWARD_MAX = 12

# v37: 全局通道转发的事件白名单——仅转发「跨会话可见」的状态类事件。
# 高频流式事件（token/thinking/tool）绝不转发，避免全局连接被长任务淹没。
# v44: 增补 turn.started / subagent.pending / subagent.wakeup——侧栏需要感知
# 「后台会话子代理跑完后唤醒轮接管」这类运行态恢复信号；此前只有 session.completed
# 单向摘除没有恢复源，子代理流程后非聚焦会话的转圈会永久缺失。
# v45 (plan-73-323)：为桌面宠物的多任务卡片增补 5 个**低频、非流式**事件——
#   每张任务卡需要「步骤进度 / 当前动作 / 最近结果 / 等待审批 / 失败」：
#   todo.updated（清单）、tool.call 与 tool.result（每次工具调用各一条）、
#   approval.request、turn.failed（每次各一条）。它们量级很小
#   （单任务 10 分钟约几十条、payload 均为小对象），不改变全局通道的低频性质；
#   高频增量（token.delta / thinking.delta / tool.output）仍不转发。
# v46 (plan-354-1739)：增补 approval.response——用户回答提问/处理审批后，宠物卡片
#   需要据此从「等待确认」恢复为「执行中」。此前只有 approval.request 单向到达全局
#   通道，答完题后没有任何恢复信号，浮窗会一直卡在「等待回答」（用户实测）。
_GLOBAL_FORWARD_EVENTS = frozenset({
    "session.completed",
    "session.updated",
    "turn.started",
    "turn.completed",
    "turn.updated",
    "turn.failed",
    "todo.updated",
    "tool.call",
    "tool.result",
    "approval.request",
    "approval.response",
    "subagent.pending",
    "subagent.wakeup",
    # plan-20261022-release-ci：邮箱唤醒（子会话提问 / 子会话全部结束 / 后台命令完成）拉起的新一轮——
    # 侧栏要在「唤醒轮创建 → turn.started」之间就把会话标成运行中，非当前会话同样需要
    "session.wakeup",
    "message.created",
    # 工作流进度（侧栏会话标记）：只携带状态摘要，详情仍由工作流自身的会话通道提供
    "workflow.run.updated",
    # 工作流结束 → 主代理被唤醒之间的待唤醒状态（plan-20261014-actions-wait）：
    # 侧栏转圈要在这段空档里保持，非当前会话同样需要感知；低频、载荷极小
    "workflow.wakeup",
    # plan-549-2281：子会话创建事件（subsession.created）已删除——创建能力已下线，
    # 不再有任何代码会发出该事件；存量子会话由左栏一次性重建（/sessions/subsession-index）拉取。
})


class ConnectionManager:
    """管理每个 session 的 WebSocket 连接。"""

    def __init__(self) -> None:
        self._conns: dict[int, set[WebSocket]] = defaultdict(set)
        # plan-20261213-5：协作里的内部会话只向所属房间推送，避免常规侧栏误报。
        self.room_listeners: dict[int, Callable[[dict], None]] = {}
        # v37: 全局连接（不分会话）——侧栏需要感知「非当前会话」的运行状态与时间
        self._global_conns: set[WebSocket] = set()
        # v2.1: 会话级事件序号计数器（内存，进程重启归零——重启后客户端重建状态即可）
        self._seqs: dict[int, int] = defaultdict(int)
        # v2.1: 会话级事件环形缓冲区（断线补偿补发源）
        self._buffers: dict[int, deque] = defaultdict(lambda: deque(maxlen=_EVENT_BUFFER_SIZE))
        self._senders: dict[WebSocket, SocketSender] = {}

    def _drop(self, ws: WebSocket) -> None:
        sender = self._senders.pop(ws, None)
        if sender and sender.task is not asyncio.current_task():
            sender.close()
        self._global_conns.discard(ws)
        for sid, conns in list(self._conns.items()):
            conns.discard(ws)
            if not conns:
                self._conns.pop(sid, None)

    def send(self, ws: WebSocket, event: dict | str, meta: dict | None = None) -> None:
        sender = self._senders.get(ws)
        if sender is None:
            sender = SocketSender(ws, lambda: self._drop(ws))
            self._senders[ws] = sender
        sender.put(event if isinstance(event, str) else json.dumps(event, ensure_ascii=False),
                   meta if isinstance(event, str) else event)

    def snapshot(self) -> dict:
        return {"connections": len(self._senders), "senders": [s.snapshot() for s in self._senders.values()]}

    async def send_replay(self, ws: WebSocket, event: dict) -> None:
        if ws not in self._senders:
            self._senders[ws] = SocketSender(ws, lambda: self._drop(ws))
        await self._senders[ws].put_replay(json.dumps(event, ensure_ascii=False))

    async def connect(self, session_id: int, ws: WebSocket) -> None:
        await ws.accept()
        self._conns[session_id].add(ws)

    def disconnect(self, session_id: int, ws: WebSocket) -> None:
        self._drop(ws)

    def connect_global(self, ws: WebSocket) -> None:
        """v37: 登记全局连接（侧栏跨会话状态通道）。"""
        self._global_conns.add(ws)

    def disconnect_global(self, ws: WebSocket) -> None:
        self._drop(ws)

    async def broadcast_global(self, event: dict) -> None:
        """v37: 向全部全局连接广播；发送失败的连接直接剔除。

        失败静默——全局通道只服务侧栏展示，不得影响业务主流程。
        """
        if not self._global_conns:
            return
        try:
            raw = json.dumps(event, ensure_ascii=False)
        except (TypeError, ValueError):
            logger.warning("[ws] 全局事件序列化失败: %r", event.get("event"))
            return
        for ws in list(self._global_conns):
            self.send(ws, raw)

    async def _forward_global(self, session_id: int, event: dict) -> None:
        """v37: 白名单事件转发到全局通道，payload 注入 session_id 供前端定位会话。

        v45 (plan-73-323)：增补 5 个低频事件（见 _GLOBAL_FORWARD_EVENTS 注释），
        并对清单做**防御性裁剪**——服务端 todo_write 已限制 12 项，此处再截一刀，
        保证异常数据不会撑爆全局通道（全局通道只服务展示，不得影响主流程）。
        """
        name = event.get("event")
        if name not in _GLOBAL_FORWARD_EVENTS:
            return
        payload = event.get("payload")
        merged = {**(payload if isinstance(payload, dict) else {}), "session_id": session_id}
        if name == "message.created" and isinstance(merged.get("msg"), dict):
            msg = merged["msg"]
            merged["msg"] = {key: msg.get(key) for key in (
                "id", "session_id", "turn_id", "thread_id", "sender_type", "msg_type", "created_at")}
        if name == "todo.updated":
            todos = merged.get("todos")
            if isinstance(todos, list) and len(todos) > _TODO_FORWARD_MAX:
                merged["todos"] = todos[:_TODO_FORWARD_MAX]
        try:
            await self.broadcast_global({"event": name, "payload": merged})
        except Exception:
            logger.debug("[ws] 全局通道转发失败(非阻塞): %s", name, exc_info=True)

    def next_seq(self, session_id: int) -> int:
        self._seqs[session_id] += 1
        return self._seqs[session_id]

    async def broadcast(self, session_id: int, event: dict) -> None:
        listener = self.room_listeners.get(session_id)
        if listener:
            listener(event)
            return
        # v2.1.1: 事件契约校验——事件名必须登记在 schemas 镜像表；
        # payload 宽松校验失败仅告警（不阻断广播，避免影响主流程）。
        from app.gateway.schemas import WS_EVENT_PAYLOAD_MODELS, WsEventPayload
        _name = event.get("event")
        _model = WS_EVENT_PAYLOAD_MODELS.get(_name)
        if _model is None:
            logger.warning("[ws] 未登记的事件名被广播: %r", _name)
        else:
            try:
                _model.model_validate(event.get("payload") or {})
            except Exception as e:
                # 注意：这里必须把异常本身传给 %s——此前只传了 _name，
                # 格式化失败会再抛 TypeError（掩盖真正的校验错误）。
                logger.warning("[ws] 事件 %s payload 校验失败: %s", _name, e, exc_info=True)
        # v2.1: 注入会话级单调 seq 并写入补偿缓冲区（仅对可重放事件计数）
        # v967: 高频流式增量事件（token/thinking delta）不入缓冲、不占 seq——
        #       防止 500 条环形缓冲被增量挤占，保证关键事件可被 sync.request 补发。
        # plan-20261023-ownerfix：会话通道的 payload 也必须带 session_id。
        #   前端多处「按 payload.session_id 复核会话归属」的兜底之前实际一直拿到 0
        #   （只有全局通道 _forward_global 会注入），切换瞬间的迟到事件因此被放行，
        #   表现为新会话的右侧进程/计划卡显示上一个会话的内容。
        _payload = event.get("payload")
        if isinstance(_payload, dict) and _payload.get("session_id") is None:
            _payload["session_id"] = session_id
        if event.get("event") not in _STREAM_NO_BUFFER_EVENTS and "seq" not in event:
            event["seq"] = self.next_seq(session_id)
            self._buffers[session_id].append(event)
        raw = json.dumps(event, ensure_ascii=False)
        for ws in list(self._conns.get(session_id, set())):
            self.send(ws, raw, event)
        # v37: 白名单事件同步转发到全局通道（侧栏感知非当前会话的状态变化）
        await self._forward_global(session_id, event)

    def replay_since(self, session_id: int, last_seq: int) -> list[dict]:
        """取 seq > last_seq 的缓冲事件（断线补偿）。"""
        return [ev for ev in self._buffers[session_id] if ev.get("seq", 0) > last_seq]


manager = ConnectionManager()


@ws_router.websocket("/ws/global")
async def ws_global_endpoint(ws: WebSocket) -> None:
    """v37: 全局状态通道——侧向栏感知「非当前会话」的运行状态与最新活动时间。

    会话级通道只给聚焦会话派发事件，后台会话结束后侧栏无从得知，
    运行标记只能靠整表刷新修正。本通道转发白名单内的状态类事件
    （session.completed / session.updated / turn.* / message.created），
    payload 统一注入 session_id；除浏览器宿主协议（plan-20261015-browser-agent）
    与微应用宿主桥上行（plan-693-2868）外不接收任何业务指令，仅维持心跳。
    """
    await ws.accept()
    manager.connect_global(ws)
    from app.orchestration import microapp_host
    from app.orchestration.browser.bridge import bridge as browser_bridge
    # plan-693-2868（docs/app1/11-host-bridge-protocol.md §7）：微应用宿主桥的上行也走全局通道。
    # 下面这句粗过滤是**字符串**判断，必须同时放行 microapp. 前缀——漏改这里会表现为
    # 「页面请求发出去了，但后端永远收不到」：消息被 continue 静默丢掉，没有任何日志可查。
    try:
        while True:
            raw = await ws.receive_text()
            # plan-20261015-browser-agent：桌面端经全局通道登记为内置浏览器宿主并回传执行结果
            # （全局通道常驻，后台会话里的 AI 也能用浏览器）；其余消息仍只是心跳。
            if "browser." not in raw and "microapp." not in raw:
                continue
            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                continue
            event = data.get("event")
            payload = data.get("payload") or {}
            if event == "browser.response":
                browser_bridge.resolve(payload)
            elif event == "browser.host.hello":
                await browser_bridge.register(ws, payload)
            elif event == "browser.host.bye":
                browser_bridge.unregister(ws)
            elif event == microapp_host.EVENT_REQUEST:
                # 页面发起的宿主操作：不阻塞接收循环（exec.start 要起进程、fs.read 要读盘），
                # 回执与流式推送都写回**发起请求的这条连接**（按 reqId 配对，契约 §4 / §5）。
                microapp_host.spawn_request(payload, lambda ev, _ws=ws: manager.send(_ws, ev))

    except WebSocketDisconnect:
        manager.disconnect_global(ws)
        browser_bridge.unregister(ws)
    except Exception:
        logger.debug("[ws] 全局连接异常关闭", exc_info=True)
        manager.disconnect_global(ws)
        browser_bridge.unregister(ws)


@ws_router.websocket("/ws/sessions/{session_id}")
async def ws_endpoint(ws: WebSocket, session_id: int) -> None:
    await manager.connect(session_id, ws)
    try:
        while True:
            raw = await ws.receive_text()
            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                manager.send(ws, {"event": "error", "payload": {"code": "bad_json", "message": "invalid json"}})
                continue

            event = data.get("event")
            payload = data.get("payload", {})

            if event == "approval.response":
                approval_id = payload.get("approval_id")
                approved = bool(payload.get("approved"))
                resolved = False
                # 审批所属会话：0 表示查不到归属（已结束 / 超时），此时退回连接会话
                _owner_sid = 0
                if approval_id:
                    from app.orchestration.approval import approval_manager
                    # 会话隔离：审批 / 提问只能由**所属会话**的连接作答。
                    # 此前任意会话都能 resolve 任意 approvalId，且回执广播到提交方会话——
                    # 在 B 会话答 A 会话的提问时，A 会话的前端条目永远收不到回执，
                    # 卡片不消失、反复回到第 1 题。这里直接拒绝并回 ack 说明原因。
                    _detail = approval_manager.get_detail(str(approval_id)) or {}
                    _owner_sid = int(_detail.get("session_id") or 0)
                    if _owner_sid and _owner_sid != session_id:
                        logger.warning(
                            "[approval] 拒绝跨会话作答 approval=%s 来源会话=%s 提交会话=%s",
                            approval_id, _owner_sid, session_id,
                        )
                        manager.send(ws, {
                            "event": "ack",
                            "payload": {
                                "ref": approval_id, "resolved": False,
                                "error": "session_mismatch",
                            },
                        })
                        continue
                    is_question = _detail.get("kind") == "question"
                    if approved and is_question:
                        from app.orchestration.tools.ask_user import validate_question_reply
                        from app.services.attachment_service import run_attachment_io

                        try:
                            answer, attachments = await run_attachment_io(
                                validate_question_reply, _detail["questions"],
                                payload.get("answer"), payload.get("answer_attachments"),
                            )
                        except ValueError as exc:
                            manager.send(ws, {
                                "event": "ack", "payload": {
                                    "ref": approval_id, "resolved": False, "error": str(exc),
                                },
                            })
                            continue
                        resolved = approval_manager.resolve(approval_id, True, answer, attachments)
                    else:
                        resolved = approval_manager.resolve(approval_id, approved)
                    # v2.2 (对齐 zcode 3.12): 审批卡"始终允许"→ 生成工具级 exec_policy 规则
                    # v3.0 (plan-88): remember_scope 区分会话级/全局（global 规则 session_id=None）
                    if resolved and approved and not is_question and payload.get("remember"):
                        scope = "global" if payload.get("remember_scope") == "global" else "session"
                        await _remember_approval(approval_id, _owner_sid or session_id, scope)
                manager.send(ws, {
                    "event": "ack", "payload": {
                        "ref": approval_id, "resolved": resolved,
                        **({} if resolved else {"error": "此提问或审批已结束，请刷新待处理项。"}),
                    },
                })
                if not resolved:
                    continue
                # 回执广播到审批所属会话（不是提交方连接），保证发起会话的 UI 能关掉卡片，
                # 并把 session_id 放进 payload 供多通道按会话过滤。
                _broadcast_sid = _owner_sid or session_id
                await manager.broadcast(_broadcast_sid, {
                    "event": "approval.response",
                    "payload": {"approval_id": approval_id, "approved": approved, "session_id": _broadcast_sid},
                })

            elif event == "approval.explain":
                # plan-75-332: 审批卡「解释」——异步生成说明并流式推送，不阻塞 ws 读取循环
                # （解释是辅助能力，耗时不可控，绝不能卡住审批回执的接收）。
                approval_id = payload.get("approval_id")
                if approval_id:
                    asyncio.create_task(_run_explain(str(approval_id)))

            elif event == "cancel":
                turn_id = payload.get("turn_id")
                if turn_id:
                    # 延迟导入，避免 ws <-> engine <-> agent_loop 顶层循环导入
                    from app.orchestration import engine
                    # plan-365-1790: WS 停止入口此前无留痕——与 REST 同口径记录来源，
                    # 便于在“任务突然停止”时区分是前端发送的 WS 指令还是 HTTP 请求。
                    logger.warning(
                        "[cancel] WS 收到停止请求 turn=%s session=%s", turn_id, session_id,
                    )
                    ok = await engine.cancel_turn(int(turn_id), source="ws")
                    manager.send(ws, {"event": "ack", "payload": {"ref": f"cancel:{turn_id}", "ok": ok}})

            elif event == "sync.request":
                # v2.1: 断线补偿——重放 seq > last_seq 的缓冲事件
                last_seq = int(payload.get("last_seq") or 0)
                missed = manager.replay_since(session_id, last_seq)
                for ev in missed:
                    await manager.send_replay(ws, ev)
                await manager.send_replay(ws, {
                    "event": "sync.response",
                    "seq": 0,  # 不占序号：纯确认帧
                    "payload": {"last_seq": last_seq, "count": len(missed), "current_seq": manager._seqs[session_id],
                                "reset_required": bool(last_seq and (last_seq > manager._seqs[session_id]
                                    or (manager._buffers[session_id] and last_seq < manager._buffers[session_id][0].get("seq", 0) - 1)))},
                })

            elif event == "terminal.input":
                # 转发给同会话其他客户端（面板与 agent 协作预留）
                await manager.broadcast(session_id, data)

    except (WebSocketDisconnect, ConnectionError, asyncio.TimeoutError):
        pass
    finally:
        manager.disconnect(session_id, ws)


@ws_router.websocket("/ws/collaboration")
async def ws_collaboration_global(ws: WebSocket) -> None:
    """plan-20261213-collab-overhaul：协作模式全局状态通道，实时推送房间运行态/等待态/增删改变化。"""
    from app.services.collaboration import runtime as collab_runtime

    await ws.accept()
    collab_runtime.subscribe_global(ws)
    try:
        while True:
            await ws.receive_text()
    except (WebSocketDisconnect, ConnectionError, asyncio.TimeoutError):
        pass
    finally:
        collab_runtime.unsubscribe_global(ws)
        manager._drop(ws)


@ws_router.websocket("/ws/collaboration/{room_id}")
async def ws_collaboration_room(ws: WebSocket, room_id: int) -> None:
    """plan-20261213-collab-overhaul：协作房间实时流通道，推送思考/工具/上下文/回复增量。"""
    from app.services.collaboration import runtime as collab_runtime

    await ws.accept()
    collab_runtime.subscribe_room(room_id, ws)
    run = collab_runtime.active.get(room_id)
    if run:
        manager.send(ws, {"event": "round.snapshot", "payload": run.snapshot()})
    try:
        while True:
            await ws.receive_text()
    except (WebSocketDisconnect, ConnectionError, asyncio.TimeoutError):
        pass
    finally:
        collab_runtime.unsubscribe_room(room_id, ws)
        manager._drop(ws)


async def _run_explain(approval_id: str) -> None:
    """执行一次审批解释（plan-75-332）。

    自行开数据库会话：ws_endpoint 不持有 db 依赖，而解释服务需要读会话行
    （取 model_id）。异常已在服务内部转成 approval.explain.error，这里只做
    会话生命周期的收尾，保证不会有未处理的异常泄漏到事件循环。
    """
    from app.persistence.database import async_session_factory
    from app.services import approval_explain_service

    try:
        async with async_session_factory() as db:
            await approval_explain_service.explain_approval(db, approval_id)
    except Exception:
        logger.warning("[ws] 审批解释执行异常 %s", approval_id, exc_info=True)


async def _remember_approval(approval_id: str, session_id: int,
                             scope: str = "session") -> None:
    """v2.2 (对齐 zcode 3.12): 审批卡"始终允许"→ 生成工具级 exec_policy 规则。

    从 approval_manager 取 pending 的 detail（含 tool/session_id），
    写 allow 规则：scope=session → 会话级（session_id 绑定）；
    scope=global → 全局规则（session_id=None）。失败仅告警不阻断。
    """
    try:
        from app.orchestration.approval import approval_manager
        from app.persistence.database import async_session_factory
        from app.services import exec_policy_service

        detail = approval_manager.get_detail(approval_id)
        if not detail:
            return
        tool_name = detail.get("tool", "")
        if not tool_name:
            return
        async with async_session_factory() as db:
            await exec_policy_service.create_rule(
                db, command_pattern=f"(tool){tool_name}", decision="allow",
                session_id=None if scope == "global" else (detail.get("session_id") or session_id),
                justification="审批卡“始终允许”自动生成" if scope == "global" else "审批卡“当前会话允许”自动生成",
                tool_name=tool_name,
            )
            await db.commit()
        logger.info("[ws] 审批始终允许已生成规则: tool=%s scope=%s", tool_name, scope)
    except Exception:
        logger.warning("[ws] 始终允许规则生成失败(非阻塞)", exc_info=True)
