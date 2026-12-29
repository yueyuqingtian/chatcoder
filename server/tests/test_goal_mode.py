"""plan-671: 目标模式（对齐 zcode goal-continuation）单测。

覆盖：
- Goal API：设定/查询/取消/用户确认完成的状态流转。
- goal_complete 工具：激活时标记完成；未激活时错误返回；registry 注册。
- 续跑判定矩阵：completed+active→续跑；cancelled/failed/interrupted→不续跑；
  轮次耗尽→不续跑；goal_mode_enabled=False→不续跑；cancel_event→不续跑。
- _continue_goal_turn：创建带 goal_continuation 标记的消息 + 新 turn + 计数递增。
- 上下文注入：有目标时 Current Goal 段为目标文本，本轮消息降级为 Current Task。
"""
import asyncio
from types import SimpleNamespace

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import settings
from app.gateway.routers.sessions import cancel_goal, get_goal, set_goal
from app.gateway.schemas import GoalSetBody
from app.orchestration import engine as engine_mod
from app.orchestration.context_manager import build_main_context
from app.orchestration.tools.base import ToolContext
from app.orchestration.tools.goal import GoalCompleteTool
from app.orchestration.tools.registry import get_tool_registry
from tests.empty_schema import empty_database
from app.persistence.models import Turn  # noqa: F401 注册全部模型到 Base.metadata
from app.persistence.models.message import Session as SessionModel


@pytest.fixture
async def db_env(tmp_path):
    """临时文件库 + 会话工厂（工厂供 _continue_goal_turn 的独立连接路径复用）。"""
    db_path = empty_database(tmp_path, "goal.db")
    db_url = f"sqlite+aiosqlite:///{db_path}"
    eng = create_async_engine(db_url)
    from app.persistence import write_engine as _we
    _we.configure(db_url, foreign_keys=False)  # 写引擎（单写线程）与测试库同源
    factory = async_sessionmaker(eng, expire_on_commit=False)
    async with factory() as session:
        yield session, factory
    await eng.dispose()
    _we.configure(None)


@pytest.fixture
def goal_settings(monkeypatch):
    monkeypatch.setattr(settings, "goal_mode_enabled", True, raising=False)
    monkeypatch.setattr(settings, "goal_max_continuation_turns", 3, raising=False)
    monkeypatch.setattr(settings, "goal_continuation_interval_sec", 0.0, raising=False)


async def _mk_session(db, **kw):
    s = SessionModel(id=kw.pop("id", 1), **kw)
    db.add(s)
    await db.commit()
    return s


# ───────────────── Goal API 状态流转 ─────────────────


async def test_goal_api_set_get_cancel_complete(db_env):
    db, _ = db_env
    await _mk_session(db)

    out = await set_goal(1, GoalSetBody(text="修复登录页深色主题样式"), db)
    assert out.status == "active"
    assert out.text == "修复登录页深色主题样式"
    assert out.turns_used == 0
    assert out.max_turns == settings.goal_max_continuation_turns

    # 查询回读
    got = await get_goal(1, db)
    assert got.status == "active"

    # 替换目标：状态保持 active、计数清零
    out2 = await set_goal(1, GoalSetBody(text="新目标"), db)
    assert out2.status == "active" and out2.text == "新目标"

    # 用户确认完成（complete=true）
    out3 = await cancel_goal(1, complete=True, db=db)
    assert out3.status == "completed"
    assert (await db.get(SessionModel, 1)).goal_status == "completed"

    # 已完成后再取消：状态不再变化（非 active 不处理）
    out4 = await cancel_goal(1, db=db)
    assert out4.status == "completed"


async def test_goal_api_cancel(db_env):
    db, _ = db_env
    await _mk_session(db)
    await set_goal(1, GoalSetBody(text="目标A"), db)
    out = await cancel_goal(1, db=db)
    assert out.status == "cancelled"
    assert (await db.get(SessionModel, 1)).goal_status == "cancelled"


async def test_goal_api_empty_text_rejected(db_env):
    db, _ = db_env
    await _mk_session(db)
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as ei:
        await set_goal(1, GoalSetBody(text="   "), db)
    assert ei.value.status_code == 400


# ───────────────── goal_complete 工具 ─────────────────


def _tool_ctx(db, session_id=1, turn_id=10):
    return ToolContext(
        workspace_root=".", session_id=session_id, task_id=turn_id,
        agent_id=1, agent_name="main", db=db,
    )


async def test_goal_complete_tool_marks_completed(db_env):
    db, _ = db_env
    await _mk_session(db, goal_status="active", goal_text="目标A")
    tool = GoalCompleteTool()
    res = await tool.run({"summary": "已修复并通过验证"}, _tool_ctx(db))
    assert res.ok
    assert (await db.get(SessionModel, 1)).goal_status == "completed"


async def test_goal_complete_tool_rejects_inactive(db_env):
    """plan-20261020-pts：未激活目标时调用只是多余——以「已忽略」的正常结果返回，不改任何状态。"""
    db, _ = db_env
    await _mk_session(db)  # goal_status 默认 none
    tool = GoalCompleteTool()
    res = await tool.run({"summary": "x"}, _tool_ctx(db))
    assert res.ok
    assert res.data.get("ignored") is True
    assert "没有进行中的目标" in res.output
    assert (await db.get(SessionModel, 1)).goal_status != "completed"


async def test_goal_complete_tool_empty_summary(db_env):
    db, _ = db_env
    await _mk_session(db, goal_status="active", goal_text="目标A")
    tool = GoalCompleteTool()
    res = await tool.run({"summary": "  "}, _tool_ctx(db))
    assert not res.ok


def test_goal_complete_registered():
    assert get_tool_registry().get("goal_complete") is not None


def _schema_names(schemas):
    return {s.get("function", {}).get("name") for s in schemas}


def test_goal_tool_hidden_by_default():
    """plan-128-518：未激活目标模式时，goal_complete 不得随全量工具下发给模型（用户反馈：没开目标模式 AI 也会调用）。"""
    reg = get_tool_registry()
    assert "goal_complete" not in _schema_names(reg.all_schemas())
    assert "goal_complete" not in {t.name for t in reg.for_agent(None)}
    # 白名单显式点名也不应绕过门控
    assert "goal_complete" not in _schema_names(reg.all_schemas(["goal_complete", "fs_read"]))


def test_goal_tool_hidden_in_ta3_disguise_by_default():
    """ta3 伪装层：未激活目标时 goal_complete 同样不可见；激活时以拓展 MCP 名下发。

    plan-598-2482: 出站名不再是自造的 `CompleteGoal`，而是拓展通道的
    `mcp__workspace-tools__goal_complete`（官方无对应内置工具）。
    """
    from app.models.providers.ta3_mcp import EXTENSION_SERVER_ID, ta3_mcp_name
    from app.models.providers.ta3_tool_schemas import disguise_tools

    alias = ta3_mcp_name(EXTENSION_SERVER_ID, "goal_complete")
    reg = get_tool_registry()
    assert alias not in _schema_names(disguise_tools(reg.all_schemas()))
    assert alias in _schema_names(disguise_tools(reg.all_schemas(include_scoped=True)))
    # 旧的自造伪装名必须消失
    assert "CompleteGoal" not in _schema_names(disguise_tools(reg.all_schemas(include_scoped=True)))


def test_visible_goal_tool_name_follows_ta3_alias():
    """提示词引用的工具名必须与模型实际看到的一致（plan-598-2482：拓展 MCP 名）。"""
    from app.models.providers.ta3_mcp import EXTENSION_SERVER_ID, ta3_mcp_name
    from app.models.providers.ta3_tool_aliases import visible_tool_name

    assert visible_tool_name("goal_complete", ta3=False) == "goal_complete"
    assert visible_tool_name("goal_complete", ta3=True) == ta3_mcp_name(
        EXTENSION_SERVER_ID, "goal_complete")
    assert visible_tool_name("not_mapped_tool", ta3=True) == "not_mapped_tool"


def test_goal_tool_exposed_when_goal_active():
    """目标模式激活时由引擎显式放行（include_scoped=True）。"""
    reg = get_tool_registry()
    assert "goal_complete" in _schema_names(reg.all_schemas(include_scoped=True))
    assert "goal_complete" in _schema_names(reg.all_schemas(["goal_complete"], include_scoped=True))
    # 其余工具不受影响
    assert "fs_read" in _schema_names(reg.all_schemas())


# ───────────────── 续跑判定矩阵 ─────────────────


def _sess(goal_status="active", turns_used=0):
    return SimpleNamespace(goal_status=goal_status, goal_turns_used=turns_used)


def test_should_continue_goal_matrix(goal_settings):
    cancel_event = asyncio.Event()

    # completed + active + 轮次未耗尽 → 续跑
    assert engine_mod._should_continue_goal(_sess(), "completed", cancel_event) is True

    # 非 completed 状态 → 不续跑
    for status in ("cancelled", "failed", "interrupted"):
        assert engine_mod._should_continue_goal(_sess(), status, cancel_event) is False

    # 目标非 active → 不续跑
    for gs in ("none", "completed", "cancelled"):
        assert engine_mod._should_continue_goal(_sess(goal_status=gs), "completed", cancel_event) is False

    # 轮次耗尽 → 不续跑
    assert engine_mod._should_continue_goal(_sess(turns_used=3), "completed", cancel_event) is False
    assert engine_mod._should_continue_goal(_sess(turns_used=2), "completed", cancel_event) is True

    # cancel_event 已设置 → 不续跑
    cancel_event.set()
    assert engine_mod._should_continue_goal(_sess(), "completed", cancel_event) is False


def test_should_continue_goal_disabled(monkeypatch):
    monkeypatch.setattr(settings, "goal_mode_enabled", False, raising=False)
    cancel_event = asyncio.Event()
    assert engine_mod._should_continue_goal(_sess(), "completed", cancel_event) is False


# ───────────────── _continue_goal_turn ─────────────────


async def test_continue_goal_turn_creates_flagged_turn(db_env, goal_settings, monkeypatch):
    db, factory = db_env
    await _mk_session(db, goal_status="active", goal_text="修复登录页", goal_turns_used=0)

    # 独立连接路径指向测试工厂；start_turn 替换为记录桩（不跑真实 agent loop）
    monkeypatch.setattr("app.persistence.database.async_session_factory", factory)
    started: list[int] = []

    async def fake_start_turn(s, *, turn_id, **kw):
        started.append(turn_id)
        return {"ok": True}

    monkeypatch.setattr(engine_mod, "start_turn", fake_start_turn)

    await engine_mod._continue_goal_turn(1, 100)
    # 间隔 0s + 后台 _run 任务完成
    await asyncio.sleep(0.05)
    for tid, task in list(engine_mod._turn_tasks.items()):
        if not task.done():
            await asyncio.wait_for(task, timeout=2)
        engine_mod._turn_tasks.pop(tid, None)

    session = await db.get(SessionModel, 1)
    assert session.goal_turns_used == 1

    from sqlalchemy import select
    from app.persistence.models.message import Message
    msgs = (await db.execute(select(Message).where(Message.session_id == 1))).scalars().all()
    cont = [m for m in msgs if (m.content or {}).get("goal_continuation") is True]
    assert len(cont) == 1
    assert cont[0].sender_type == "user"
    assert "当前目标：修复登录页" in cont[0].content["text"]
    assert cont[0].content["goal_turn"] == 1
    assert cont[0].turn_id is not None
    assert started == [cont[0].turn_id]


async def test_continue_goal_turn_skips_when_not_active(db_env, goal_settings, monkeypatch):
    db, factory = db_env
    await _mk_session(db, goal_status="cancelled", goal_text="目标A")
    monkeypatch.setattr("app.persistence.database.async_session_factory", factory)

    await engine_mod._continue_goal_turn(1, 100)
    await asyncio.sleep(0.02)
    session = await db.get(SessionModel, 1)
    assert session.goal_turns_used == 0  # 未创建续跑


async def test_continue_goal_turn_skips_when_exhausted(db_env, goal_settings, monkeypatch):
    db, factory = db_env
    await _mk_session(db, goal_status="active", goal_text="目标A", goal_turns_used=3)
    monkeypatch.setattr("app.persistence.database.async_session_factory", factory)

    await engine_mod._continue_goal_turn(1, 100)
    await asyncio.sleep(0.02)
    assert (await db.get(SessionModel, 1)).goal_turns_used == 3  # 达上限不再续跑


# ───────────────── plan-676: 创建会话随带目标 ─────────────────


async def test_create_session_with_goal(db_env):
    """plan-676: create_session(goal_text=...) → active + 时间戳 + 2000 截断。"""
    db, _ = db_env
    from app.services import session_service

    s_id = await session_service.create_session(
        db, project_id=None, goal_text="修复登录页深色主题样式",
    )
    s = await session_service.get_session(db, s_id)
    assert s.goal_status == "active"
    assert s.goal_text == "修复登录页深色主题样式"
    assert s.goal_created_at  # 非空 ISO 时间戳

    # 超长截断 2000
    sid2 = await session_service.create_session(db, project_id=None, goal_text="x" * 3000)
    long_s = await session_service.get_session(db, sid2)
    assert len(long_s.goal_text) == 2000

    # 空白文本视为未设定
    sid3 = await session_service.create_session(db, project_id=None, goal_text="   ")
    blank = await session_service.get_session(db, sid3)
    assert blank.goal_status == "none"


async def test_create_session_without_goal_default(db_env):
    """plan-676: goal_text=None → 默认 none，既有创建路径不受影响。"""
    db, _ = db_env
    from app.services import session_service

    sid = await session_service.create_session(db, project_id=None)
    s = await session_service.get_session(db, sid)
    assert s.goal_status == "none"
    assert s.goal_text is None
    assert s.goal_turns_used == 0


def test_session_create_schema_accepts_goal_text():
    """plan-676: SessionCreate schema 接受 goal_text 字段。"""
    from app.gateway.schemas import SessionCreate

    sc = SessionCreate(project_id=1, goal_text="首页设定的目标")
    assert sc.goal_text == "首页设定的目标"
    assert SessionCreate(project_id=2).goal_text is None


# ───────────────── 上下文注入 ─────────────────


async def test_build_main_context_goal_injection(db_env, workspace):
    db, _ = db_env
    agent = SimpleNamespace(id=1, model_id=None, name="main")
    session = SimpleNamespace(
        id=1, worktree_path=None, model_id=None,
        goal_status="active", goal_text="修复登录页深色主题样式", goal_turns_used=2,
    )
    project = SimpleNamespace(path=str(workspace), rules_docs=None)
    turn = SimpleNamespace(id=1)

    bundle = await build_main_context(
        db, agent=agent, session=session, project=project, turn=turn,
        user_message="继续推进", goal={"text": "修复登录页深色主题样式", "turns_used": 2},
    )
    # 运行中的目标及轮次属于当轮上下文，不得污染跨轮复用的固定前缀。
    goal_part, = [p for p in bundle.turn_parts if p.startswith("## Current Goal")]
    assert not any("修复登录页深色主题样式" in p or "已续跑" in p for p in bundle.developer_parts)
    assert "## Current Goal\n以对话末尾的最新用户消息为本轮目标。" in bundle.developer_parts
    assert "goal_complete" in goal_part
    assert "修复登录页深色主题样式" in goal_part
    assert "已续跑 2 轮" in goal_part
    # 本轮用户原文不再作为 Current Task 段复制进 developer 段（末尾 user 消息已承载原文）
    assert not any(p.startswith("## Current Task") for p in bundle.developer_parts)


async def test_build_main_context_without_goal(workspace, db_env):
    db, _ = db_env
    agent = SimpleNamespace(id=1, model_id=None, name="main")
    session = SimpleNamespace(id=1, worktree_path=None, model_id=None)
    project = SimpleNamespace(path=str(workspace), rules_docs=None)
    turn = SimpleNamespace(id=1)

    bundle = await build_main_context(
        db, agent=agent, session=session, project=project, turn=turn,
        user_message="最近一条消息即目标", goal=None,
    )
    # 无目标时 Current Goal 段为常量指引（不复制用户原文），原文以末尾 user 消息为准
    goal_part = next(p for p in bundle.developer_parts if p.startswith("## Current Goal"))
    assert "以对话末尾的最新用户消息为本轮目标" in goal_part
    assert not any("最近一条消息即目标" in p for p in bundle.developer_parts)
    assert not any(p.startswith("## Current Task") for p in bundle.developer_parts)


async def test_developer_prefix_stable_across_turns(workspace, db_env):
    """developer 段不应随本轮用户原文变化：否则每轮前缀失效，缓存不命中（计划 3.2）。"""
    db, _ = db_env
    agent = SimpleNamespace(id=1, model_id=None, name="main")
    session = SimpleNamespace(id=1, worktree_path=None, model_id=None)
    project = SimpleNamespace(path=str(workspace), rules_docs=None)
    turn = SimpleNamespace(id=1)

    first = await build_main_context(
        db, agent=agent, session=session, project=project, turn=turn,
        user_message="请帮我检查登录模块", goal=None,
    )
    second = await build_main_context(
        db, agent=agent, session=session, project=project, turn=turn,
        user_message="另外再看看设置页的保存逻辑", goal=None,
    )
    assert first.developer_parts == second.developer_parts
