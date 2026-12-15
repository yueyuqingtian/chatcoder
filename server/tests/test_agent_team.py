"""团队分工与档案的关键路径（plan-20261123-agent-team）。"""
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException
from sqlalchemy import event, select

from app.core.config import settings
from app.gateway.routers.subagents import (
    SubagentProfileIn, SubagentProfilePatch, create_profile, delete_profile, get_profile, update_profile,
)
from app.models.providers.ta3_tool_aliases import disguise_args, restore_args
from app.models.providers.ta3_tool_schemas import disguise_tools
from app.orchestration import agent_events, agent_loop, context_manager
from app.orchestration.agent_team import load_team
from app.orchestration.approval_policy import VERDICT_DENY, decide
from app.orchestration.subagent import SubagentHandle, SubagentManager
from app.orchestration.subagent_tools import apply_team_tools
from app.orchestration.tools.base import ToolContext
from app.persistence.database import async_session_factory, engine
from app.persistence.models.agent import Agent
from app.persistence.models.message import Session
from app.persistence.models.project import Project
from app.persistence.models.subagent_profile import SubagentProfile
from app.persistence.seed import _seed_subagent_profiles


@pytest.mark.parametrize("explore,execute", [(True, False), (False, True), (True, True), (False, False)])
async def test_dispatch_settings_share_tool_and_runtime_policy(monkeypatch, explore, execute):
    monkeypatch.setattr(settings, "subagent_enabled", True)
    monkeypatch.setattr(settings, "subagent_explore_enabled", explore)
    monkeypatch.setattr(settings, "subagent_execute_enabled", execute)
    custom = await create_profile(SubagentProfileIn(name="架构审阅", execution_mode="readonly"))
    async with async_session_factory() as db:
        await _seed_subagent_profiles(db)
        team = await load_team(db, "agent")
        plan = await load_team(db, "plan")
        workflow = await load_team(db, "workflow")
    assert bool(team.select(custom["id"], "readonly")) is explore
    if explore:
        assert "浏览器、桌面操控或拓展工具（含 MCP）" in team.notice()
    assert bool(team.select(None, "agent")) is execute
    assert team.select(custom["id"], "agent") is None
    assert plan.select(None, "agent") is None
    assert workflow.workflow_member(None, "agent")[0].key == "general"
    assert workflow.workflow_member(custom["name"], "readonly")[0].id == custom["id"]
    assert workflow.workflow_member(custom["name"], "agent")[1]
    schemas = apply_team_tools([], team, manage_existing=True)
    names = {schema["function"]["name"] for schema in schemas}
    assert ("spawn_subagent" in names) is (explore or execute)
    assert {"collect_results", "cancel_subagent"} <= names
    if explore or execute:
        native = next(schema["function"] for schema in disguise_tools(schemas)
                      if schema["function"]["name"] == "SubAgent")
        inputs = native["parameters"]["properties"]
        assert (custom["id"] in inputs["profile_id"]["enum"]) is explore
        assert ("agent" in inputs["mode"]["enum"]) is execute
        assert "purpose" not in inputs
    args = {"task_title": "审阅", "profile_id": custom["id"], "mode": "readonly"}
    assert restore_args("SubAgent", disguise_args("spawn_subagent", args))["profile_id"] == custom["id"]


async def test_first_plan_dispatch_accepts_numeric_string_profile_id(monkeypatch, workspace):
    monkeypatch.setattr(settings, "subagent_enabled", True)
    monkeypatch.setattr(settings, "subagent_explore_enabled", True)
    monkeypatch.setattr(settings, "subagent_execute_enabled", True)
    monkeypatch.setattr(agent_events, "broadcast", AsyncMock())
    monkeypatch.setattr(context_manager, "build_subagent_context", AsyncMock(return_value=SimpleNamespace(messages=[])))
    manager = Mock()
    manager.duplicate_of.return_value = None
    manager.pending_count.return_value = 0
    manager.spawn.return_value = 900

    async with async_session_factory() as db:
        await _seed_subagent_profiles(db)
        project = Project(name="测试项目", path=str(workspace))
        custom = SubagentProfile(name="architecture", display_name="架构审阅", execution_mode="readonly")
        disabled = SubagentProfile(name="disabled", execution_mode="readonly", is_active=False)
        db.add_all([project, custom, disabled])
        await db.flush()
        session = Session(project_id=project.id, permission_mode="plan", approval_mode="full")
        db.add(session)
        await db.commit()

        team = await load_team(db, "plan")
        explorer = team.builtin("readonly")
        executor = team.builtin("agent")
        context = {"manager": manager, "project": project, "session": session, "team": team,
                   "permission_mode": "plan", "approval_mode": "full"}

        async def dispatch(args):
            return await agent_loop._run_subagent_tool(
                db, tool_name="spawn_subagent", args=args, session_id=session.id, turn_id=1,
                agent=None, workspace=str(workspace), subagent_context=context,
            )

        builtin_args = {"task_title": "调查项目", "task_description": "读取项目结构", "mode": "readonly"}
        custom_args = {**builtin_args, "task_title": "审阅架构", "profile_id": f" {custom.id} "}
        wire_args = restore_args("SubAgent", disguise_args("spawn_subagent", custom_args))
        assert wire_args["profile_id"] == custom_args["profile_id"]
        for args, expected_id in (
            ({**builtin_args, "profile_id": str(explorer.id)}, explorer.id),
            (wire_args, custom.id),
            ({**builtin_args, "task_title": "整数编号", "profile_id": explorer.id}, explorer.id),
            ({**builtin_args, "task_title": "默认探索"}, explorer.id),
        ):
            result = await dispatch(args)
            assert "dispatched" in result, result
            spawn = manager.spawn.call_args.kwargs
            assert spawn["agent"].subagent_profile_id == expected_id
            assert spawn["subagent_mode"] == "readonly"
            assert spawn["context_snapshot"]["approval_mode"] == "full"

        for invalid in (True, float(explorer.id), "", "0", "-1", "1.0", "explore", "9" * 5000,
                        str(disabled.id), str(disabled.id + 1), str(executor.id)):
            result = await dispatch({**builtin_args, "task_title": "无效成员", "profile_id": invalid})
            assert result.startswith("Error:"), repr(invalid)
        result = await dispatch({**builtin_args, "mode": "agent", "profile_id": str(executor.id)})
        assert result.startswith("Error:")
        assert manager.spawn.call_count == 4
        agents = (await db.scalars(select(Agent).where(Agent.session_id == session.id).order_by(Agent.id))).all()
        assert [agent.subagent_profile_id for agent in agents] == [explorer.id, custom.id, explorer.id, explorer.id]
        assert agents[1].subagent_profile_name == "架构审阅"


async def test_team_profile_revision_restores_default_and_preserves_custom_prompt():
    async with async_session_factory() as db:
        await _seed_subagent_profiles(db)
        await db.commit()
        team = await load_team(db)
    member = team.builtin("readonly")
    first = await update_profile(member.id, SubagentProfilePatch(
        revision=0, name="仓库探索", system_prompt="自定义提示词" * 1500,
    ))
    assert first["display_name"] == "仓库探索"
    assert first["revision"] == 1
    with pytest.raises(HTTPException, match="409"):
        await update_profile(member.id, SubagentProfilePatch(revision=0, name="旧窗口"))
    with pytest.raises(HTTPException, match="422"):
        await update_profile(member.id, SubagentProfilePatch(revision=1, execution_mode="agent"))
    with pytest.raises(HTTPException, match="422"):
        await delete_profile(member.id)
    async with async_session_factory() as db:
        detail = await get_profile(member.id, db)
    for preview in detail["preview"].values():
        assert "自定义提示词" in preview
        assert "审批由主会话控制" in preview
    restored = await update_profile(member.id, SubagentProfilePatch(revision=1, reset="all"))
    assert restored["display_name"] == "探索智能体"
    assert restored["execution_mode"] == "readonly"


async def test_team_snapshot_does_not_query_for_each_dispatch():
    async with async_session_factory() as db:
        await _seed_subagent_profiles(db)
        await db.commit()

        statements = []
        def count_config_reads(conn, cursor, statement, parameters, context, executemany):
            if "subagent_profiles" in statement and statement.lstrip().upper().startswith("SELECT"):
                statements.append(statement)

        event.listen(engine.sync_engine, "before_cursor_execute", count_config_reads)
        try:
            team = await load_team(db)
            for count in (1, 4):
                for _ in range(count):
                    member = team.select(None, "agent")
                    assert member
                    team.model_for(member, None, None)
                assert len(statements) == 1
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", count_config_reads)


def test_readonly_team_cannot_read_outside_even_with_full_approval(workspace):
    ctx = ToolContext(str(workspace), 1, 1, 1, "探索智能体", permission_mode="readonly",
                      approval_mode="full", workspace_read_only=True)
    decision = decide("fs_read", {"path": "../outside.py"}, ctx)
    assert decision.verdict == VERDICT_DENY


def test_writing_members_serialize_overlapping_paths_and_verification():
    manager = SubagentManager(1)
    manager._handles[1] = SubagentHandle(agent_id=1, status="running", run_spec={
        "subagent_mode": "agent", "dispatch_scope": ["client/src"],
        "validation_resources": ["port:3000"],
    })
    assert manager.dispatch_conflict(("client/src/App.tsx",), ())
    assert manager.dispatch_conflict(("server/app/",), ("port:3000",))
    assert manager.dispatch_conflict((), ())
    assert manager.dispatch_conflict(("server/app/",), ("port:4000",)) is None
