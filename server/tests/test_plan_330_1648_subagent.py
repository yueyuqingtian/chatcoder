"""plan-330-1648：子代理体系整改单测。

覆盖点：
- M1 运行模式按类型锁定：子代理不继承会话 permission_mode；计划文档纠偏只对主代理。
- M2 模型 / 思考深度配置链：SubagentProfile.reasoning_effort 列 + API 出入参 + 迁移声明。
- M4 双向通信：主代理→子代理 inbox 注入、子代理→主代理上报、提问等待与超时。
- plan-541-2264：子代理派发一律后台异步，同步派发能力已整体下线（无 background 参数、
  spawn() 不再接受 is_blocking、report_to_leader 的 wait 对所有子代理开放）。
- M5-a 落库时序：spawn 的 TOOL_CALL 在工具执行前落库并排空（卡片位置正确的充要条件）。
- M7 保活：未送达通知阻止 manager 被销毁。
"""
import ast
import inspect
from pathlib import Path

from app.orchestration import agent_loop as agent_loop_mod
from app.orchestration import subagent as subagent_mod
from app.orchestration.subagent import SubagentHandle, SubagentManager
from app.orchestration.subagent_tools import (
    SUBAGENT_OWN_TOOLS,
    SUBAGENT_TOOL_NAMES,
    SUBAGENT_TOOL_SCHEMAS,
    append_subagent_tools,
)

_ORCH = Path(__file__).resolve().parent.parent / "app" / "orchestration"


def _names(schemas: list[dict]) -> list[str]:
    return [s["function"]["name"] for s in schemas]


# ── M4: 工具可见性（主代理 vs 子代理）─────────────────────────

def test_send_to_subagent_visible_to_main_only():
    """send_to_subagent 属主代理工具；report_to_leader 属子代理工具（主代理不可见）。"""
    assert "send_to_subagent" in _names(SUBAGENT_TOOL_SCHEMAS)
    assert "report_to_leader" not in _names(SUBAGENT_TOOL_SCHEMAS)
    assert "report_to_leader" in _names(SUBAGENT_OWN_TOOLS)
    # 权限面板/白名单识别：两者都在工具名集合内（配置可被识别，不出现"配了不生效"）
    assert {"send_to_subagent", "report_to_leader"} <= SUBAGENT_TOOL_NAMES


def test_append_subagent_tools_includes_send_to_subagent():
    out = append_subagent_tools([], None)
    names = _names(out)
    assert "spawn_subagent" in names
    assert "send_to_subagent" in names
    assert "report_to_leader" not in names  # 主代理绝不可见子代理专用工具


def test_append_subagent_tools_idempotent():
    out = append_subagent_tools(append_subagent_tools([], None), None)
    assert _names(out).count("send_to_subagent") == 1


def test_explore_only_schema_has_no_dispatch_switch():
    """只读/计划模式（plan-541-2264）：explore 隐藏（运行时强制只读），调度参数整体消失——
    只读版与普通版都不再有 background，模型拿不到任何阻塞派发的入口。"""
    out = append_subagent_tools([], None, explore_only=True)
    spawn = next(s for s in out if s["function"]["name"] == "spawn_subagent")
    props = spawn["function"]["parameters"]["properties"]
    assert "explore" not in props
    assert "background" not in props


# ── plan-541-2264: 同步派发整体下线（禁止回潮守护） ──────────


def test_synchronous_dispatch_path_is_gone():
    """plan-541-2264：只读子代理曾走 spawn_and_wait 同步阻塞（主 turn 被挂住直到子代理
    结束）。现在派发一律后台，源码层面不允许再出现同步分支与调度参数——回潮即失败。"""
    loop_text = "\n".join(inspect.getsource(fn) for fn in (
        agent_loop_mod.run_agent_loop, agent_loop_mod.dispatch_step, agent_loop_mod._run_subagent_tool,
    ))
    mgr_text = "\n".join(inspect.getsource(cls) for cls in SubagentManager.__mro__ if cls is not object)
    assert "spawn_and_wait" not in loop_text
    assert "spawn_and_wait" not in mgr_text
    assert "if explore and not background:" not in loop_text
    assert "args.get(\"background\"" not in loop_text
    assert "def spawn_and_wait" not in mgr_text
    # spawn() 不再接受 is_blocking：工作流等调用点传了会抛 TypeError
    assert "is_blocking" not in mgr_text
    assert "is_blocking" not in inspect.getsource(subagent_mod.SubagentManager.spawn)


def test_spawn_schema_has_no_background_param():
    """plan-541-2264：普通模式下 spawn_subagent 也不再暴露 background。"""
    out = append_subagent_tools([], None)
    spawn = next(s for s in out if s["function"]["name"] == "spawn_subagent")
    props = spawn["function"]["parameters"]["properties"]
    assert "background" not in props
    assert "explore" in props
    assert "task_title" in props and "task_description" in props


def test_continuation_paths_persist_step_text():
    """plan-64-289：两条「无工具调用 + 续跑」路径必须先把本步正文固化落库再 continue——
    否则该段正文只留在前端流式缓冲、被下一轮 token.done 覆盖（等待汇报消失/错位）。"""
    tree = ast.parse(inspect.getsource(agent_loop_mod.run_agent_loop))
    for condition in ("_wait_notes", "_route_note"):
        branch = next(n for n in ast.walk(tree) if isinstance(n, ast.If)
                      and ast.unparse(n.test) == condition)
        text = next(n for n in ast.walk(branch) if isinstance(n, ast.Await)
                    and ast.unparse(n.value).startswith("message_service.create_message(")
                    and "MsgType.TEXT.value" in ast.unparse(n.value)
                    and "response.content" in ast.unparse(n.value))
        assert isinstance(branch.body[-1], ast.Continue)
        assert text.lineno < branch.body[-1].lineno


# ── M1: 运行模式按类型锁定 ────────────────────────────────────

def test_run_agent_loop_accepts_mode_and_comm_channels():
    """run_agent_loop 必须提供"按类型锁定的运行模式"与"双向通信上下文"两个入口。"""
    sig = inspect.signature(agent_loop_mod.run_agent_loop)
    assert "subagent_mode" in sig.parameters
    assert sig.parameters["subagent_mode"].default is None
    assert "subagent_comm" in sig.parameters
    assert sig.parameters["subagent_comm"].default is None


def test_subagent_spawn_passes_mode_comm_and_inbox():
    """spawn 路径：按类型锁定模式 + 通信上下文 + 运行中指令注入通道，三者都要接上。"""
    text = (_ORCH / "subagent.py").read_text(encoding="utf-8")
    assert "subagent_mode=subagent_mode" in text
    assert "subagent_comm=" in text
    assert "injected_inputs_provider=" in text


def test_plan_correction_is_main_agent_only():
    """计划文档纠偏只对主代理生效——子代理不再被反复催写 ai/chatcoder-plan-*.md。

    plan-562-2318 M1：判据由「模式名等值」改为「判定档等值」（`_mode_kind(permission_mode) == "plan"`），
    自定义 kind=plan 模式也要命中。断言随之改为查判定档写法，语义不变。
    """
    text = (_ORCH / "agent_loop.py").read_text(encoding="utf-8")
    assert 'if (agent_kind == "main" and _mode_kind(permission_mode) == "plan"' in text


# ── M5-a: spawn 调用消息落库时序 ──────────────────────────────

def test_spawn_tool_call_persisted_before_dispatch():
    """spawn 的 TOOL_CALL 必须在 _run_subagent_tool 之前落库并排空（write-behind 屏障）。

    否则前端先收到 agent.started、却还没有调用消息，卡片只能走"未落位兜底"渲染
    —— 即用户反馈的"子代理卡片显示在 AI 文本上方"。
    """
    driver = ast.parse(inspect.getsource(agent_loop_mod.run_agent_loop))
    assert any(isinstance(n, ast.Await) and ast.unparse(n.value).startswith("dispatch_step(")
               for n in ast.walk(driver))
    tree = ast.parse(inspect.getsource(agent_loop_mod.dispatch_step))
    spawn = next(node for node in ast.walk(tree) if isinstance(node, ast.If)
                 and '"spawn_subagent"' in ast.unparse(node.test).replace("'", '"')
                 and "subagent_context" in ast.unparse(node.test)
                 and "_run_subagent_tool(" in ast.unparse(node))
    events = list(ast.walk(spawn))
    created = next(n for n in events if isinstance(n, ast.Await)
                   and ast.unparse(n.value).startswith("message_service.create_message(")
                   and "MsgType.TOOL_CALL.value" in ast.unparse(n.value))
    flushed = next(n for n in events if isinstance(n, ast.Await)
                   and ast.unparse(n.value).endswith(".flush()"))
    dispatch = next(n for n in events if isinstance(n, ast.Call)
                    and ast.unparse(n.func) == "_run_subagent_tool")
    assert created.lineno < flushed.lineno < dispatch.lineno
    # 运行时既支持直接等待，也支持先创建协程再进入团队串行派发区。
    assert any(isinstance(n, ast.Await) and n.lineno >= dispatch.lineno
               and (n.value is dispatch or ast.unparse(n.value) == "dispatch") for n in events)


# ── M2: 模型 / 思考深度配置链 ─────────────────────────────────

def test_subagent_profile_has_reasoning_effort_column():
    from app.persistence.models.subagent_profile import SubagentProfile

    assert "reasoning_effort" in SubagentProfile.__table__.columns


def test_profile_api_exposes_reasoning_effort():
    from app.gateway.routers.subagents import SubagentProfileIn, _to_out
    from app.persistence.models.subagent_profile import SubagentProfile

    p = SubagentProfile(name="explore", reasoning_effort="high")
    assert _to_out(p)["reasoning_effort"] == "high"
    assert SubagentProfileIn(name="x", reasoning_effort="low").reasoning_effort == "low"
    # 留空 = 跟随会话（前端"跟随会话"选项对应 None）
    assert SubagentProfileIn(name="x").reasoning_effort is None


def test_migrations_declare_reasoning_effort():
    from app.persistence import migrations

    table = getattr(migrations, "_MIGRATIONS", None) or getattr(migrations, "MIGRATIONS")
    assert ("subagent_profiles", "reasoning_effort", "VARCHAR(20)") in table


def test_spawn_resolution_prefers_profile_then_session():
    """解析链：设置（profile）优先 → 会话 → 主代理；effort 同链路（None 回落全局默认）。"""
    from app.orchestration.agent_team import Member, Team

    member = Member(1, "one", "配置", "", "agent", model_id=21, effort="high")
    models = {21: (True, ("high", "low")), 31: (True, ("low",))}
    team = Team((member,), models, frozenset({"agent"}))
    assert team.model_for(member, 31, "low") == (21, "high", False)
    # 档案指定的模型不可用：父模型及其支持的思考档位优先；越界档位回落默认。
    models[21] = (False, ())
    assert team.model_for(member, 31, "low") == (31, "low", True)
    assert team.model_for(member, 31, "invalid") == (31, None, True)
    dispatch = inspect.getsource(agent_loop_mod._run_subagent_tool)
    assert "team.model_for(" in dispatch
    assert 'subagent_context.get("model_id") or agent_model_id' in dispatch
    assert 'subagent_context.get("reasoning_effort")' in dispatch


# ── M4: 双向通信（manager 行为）───────────────────────────────

class _NeverDoneTask:
    """仅用于让 handle 看起来"仍在运行"（push_agent_input 的运行态判定）。"""

    def done(self) -> bool:
        return False


def _running_handle(mgr: SubagentManager, agent_id: int = 7) -> SubagentHandle:
    h = SubagentHandle(agent_id=agent_id, status="running")
    h.task = _NeverDoneTask()
    mgr._handles[agent_id] = h
    return h


def test_push_agent_input_requires_running_subagent():
    mgr = SubagentManager(session_id=1)
    assert mgr.push_agent_input(999, "hi") is False  # 不存在的子代理
    h = _running_handle(mgr, 7)
    assert mgr.push_agent_input(7, "narrow the scope") is True
    items = mgr.drain_agent_inputs(7)
    assert items and "narrow the scope" in items[0]["content"]
    assert mgr.drain_agent_inputs(7) == []  # 取走即清空，不重复注入
    h.status = "done"
    assert mgr.push_agent_input(7, "again") is False  # 已结束不可投递


async def test_report_to_leader_wait_allowed_for_every_subagent():
    """plan-541-2264：所有子代理都后台执行，不再有「同步子代理会被拒绝」的死锁防护——
    wait=true 一律放行，只在无人答复时按超时返回「按最佳判断继续」（不是报错拒绝）。"""
    comm = {"manager": None, "agent_id": 1}
    out = await agent_loop_mod._run_report_to_leader(
        comm, {"message": "which API?", "kind": "question", "wait": True, "timeout_s": 1},
        session_id=1, turn_id=1, thread_id=1, agent_id=1, agent_name="sub", db=None,
    )
    assert "cannot wait for a reply" not in out
    assert "No reply from the main agent" in out


# plan-549-2281 复盘清理：test_wait_for_reply_timeout_then_delivery 已随 wait_for_reply /
# _reply_waiters 机制删除（提问等待改由 subagent_comm 承担，见 test_subagent_comm.py；
# push_agent_input 只承担普通指令注入，不再有「唤醒等答复子代理」的语义）。


def test_notify_leader_uses_registered_callback():
    mgr = SubagentManager(session_id=1)
    seen: list[tuple[int, str, str]] = []
    mgr.set_leader_notify(lambda aid, msg, kind: seen.append((aid, msg, kind)))
    mgr.notify_leader(3, "halfway", "progress")
    assert seen == [(3, "halfway", "progress")]
    # 回调抛错不得影响子代理（静默降级）
    def _boom(aid, msg, kind):
        raise RuntimeError("boom")

    mgr.set_leader_notify(_boom)
    mgr.notify_leader(3, "again", "progress")  # 不抛异常即通过


# ── M7: 保活判定与失败可见 ────────────────────────────────────

# plan-549-2281 复盘清理：test_queue_leader_note_blocks_cleanup 已随 queue_leader_note
# 删除（进度上报改走邮箱落库，不再挂完成队列）；has_unclaimed_notes 的保活语义由
# 子代理完成通知（_enqueue_completion）继续承担，见下方 drain_completions 用例。


def test_completion_note_blocks_cleanup():
    """有未送达的完成通知 → has_unclaimed_notes 为真，engine 据此保活 manager（跨 turn 送达）。"""
    import types

    mgr = SubagentManager(session_id=1)
    assert mgr.has_unclaimed_notes() is False
    handle = types.SimpleNamespace(
        agent_id=1, status="done", task_title="T",
        findings="done: something", summary="", error="", resumable=False,
        files_touched=[], risks=[],
    )
    mgr._enqueue_completion(handle)
    assert mgr.has_unclaimed_notes() is True
    notes = mgr.drain_completions()
    assert notes and "已完成" in notes[0]
    assert mgr.has_unclaimed_notes() is False
    # plan-549-2281：用户可见的完成行（mailbox 落库成行）与模型注入文案分开——
    # 行文案不带工具调用话术，头部格式供前端 parseSubagentNotice 解析。
    row = subagent_mod.format_completion_row(handle)
    assert row.startswith("【子代理已完成 subagent#1「T」】")
    assert "collect_results" not in row


def test_cleanup_manager_if_idle_keeps_busy_manager():
    """M7: 仍有运行中子代理时保活 manager；空闲时才销毁（避免后台结果丢失）。"""
    from app.orchestration.engine import _cleanup_manager_if_idle

    session_id = 991001
    mgr = subagent_mod.get_subagent_manager(session_id)
    try:
        _running_handle(mgr, 501)
        _cleanup_manager_if_idle(session_id, mgr)
        assert subagent_mod.peek_subagent_manager(session_id) is mgr  # 忙碌 → 保留

        mgr._handles[501].status = "done"
        mgr._handles.pop(501)
        _cleanup_manager_if_idle(session_id, mgr)
        assert subagent_mod.peek_subagent_manager(session_id) is None  # 空闲 → 清理
    finally:
        subagent_mod.cleanup(session_id)


async def test_failed_broadcast_event_registered():
    """M7: 失败/取消要广播 subagent.failed（前端据此展示原因）。"""
    text = (_ORCH / "subagent.py").read_text(encoding="utf-8")
    assert '"subagent.failed"' in text
    assert "_broadcast_subagent_failed(" in text


async def test_turn_alive_allows_completed_and_running(monkeypatch):
    """所属轮次正常结束（completed）或运行中（running）时，后台子代理均允许继续运行。"""
    from app.orchestration.subagent import _turn_alive

    class _FakeResult:
        def __init__(self, val):
            self._val = val
        def scalar_one_or_none(self):
            return self._val

    class _FakeSession:
        def __init__(self, status):
            self.status = status
        async def __aenter__(self):
            return self
        async def __aexit__(self, exc_type, exc_val, exc_tb):
            pass
        async def execute(self, stmt):
            return _FakeResult(self.status)

    # 1. running 与 completed 必须存活
    monkeypatch.setattr("app.orchestration.subagent.async_session_factory", lambda: _FakeSession("running"))
    assert await _turn_alive(101) is True

    monkeypatch.setattr("app.orchestration.subagent.async_session_factory", lambda: _FakeSession("completed"))
    assert await _turn_alive(101) is True

    # 2. 中断 / 取消 / 回滚 / 失败 必须判定失活
    monkeypatch.setattr("app.orchestration.subagent.async_session_factory", lambda: _FakeSession("interrupted"))
    assert await _turn_alive(101) is False

    monkeypatch.setattr("app.orchestration.subagent.async_session_factory", lambda: _FakeSession("cancelled"))
    assert await _turn_alive(101) is False

    monkeypatch.setattr("app.orchestration.subagent.async_session_factory", lambda: _FakeSession("rolled_back"))
    assert await _turn_alive(101) is False

    monkeypatch.setattr("app.orchestration.subagent.async_session_factory", lambda: _FakeSession("failed"))
    assert await _turn_alive(101) is False
