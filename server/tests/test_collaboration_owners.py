"""角色编辑：只改合成房间的元数据，不启动协作软件、模型或真实会话。"""
import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.gateway.routers import collaboration as api
from app.persistence.database import orm_add
from app.persistence.models.project import Project


async def room(workspace, monkeypatch):
    async def fake(members):
        return [{"agent": m.agent, "model": m.model, "name": "本地", "effort": ""} for m in members]

    monkeypatch.setattr(api.catalog, "validate", fake)
    pid = await orm_add(Project, path=str(workspace), name="角色回执")
    value = await api.create(api.Create(
        project=pid,
        title="协作",
        members=[
            api.Member(agent="chatcoder", model="1", roles=["planner"]),
            api.Member(agent="codex", model="2", roles=["reviewer"]),
        ],
    ))
    assert value["roles_config"]["role_owners"] == {"planner": "chatcoder", "reviewer": "codex"}
    return value["id"]


def replacement(owners, **kwargs):
    return api.Edit(replace_role_owners=True,
                    roles_config=api.RolesConfigIn(role_owners=owners, **kwargs))


@pytest.mark.asyncio
async def test_explicit_empty_map_only_clears_nonplanner_roles(workspace, monkeypatch):
    rid = await room(workspace, monkeypatch)
    old = await api.edit(rid, api.Edit(roles_config=api.RolesConfigIn(role_owners={})))
    assert old["members"][1]["roles"] == ["reviewer"]
    result = await api.edit(rid, replacement({}))
    assert result["roles_config"]["role_owners"] == {"planner": "chatcoder"}
    assert result["members"][1]["roles"] == []
    again = await api.edit(rid, api.Edit(title="  另一个标题  "))
    assert again["title"] == "另一个标题"
    assert again["roles_config"] == result["roles_config"]
    assert again["members"] == result["members"]


@pytest.mark.asyncio
async def test_explicit_assignment_wins_over_member_compatibility(workspace, monkeypatch):
    rid = await room(workspace, monkeypatch)
    edit = replacement({"frontend": "chatcoder"}, planner_agent="codex", max_rework_rounds=0)
    edit.update = [api.Member(agent="codex", model="2", roles=["reviewer"])]
    result = await api.edit(rid, edit)
    assert result["roles_config"]["role_owners"] == {"planner": "codex", "frontend": "chatcoder"}
    assert result["roles_config"]["max_rework_rounds"] == 0
    assert [m["roles"] for m in result["members"]] == [["frontend"], ["planner"]]


@pytest.mark.asyncio
async def test_invalid_or_stale_replacement_never_clears_existing(workspace, monkeypatch):
    rid = await room(workspace, monkeypatch)
    for change in [
        api.Edit(replace_role_owners=True),
        api.Edit(replace_role_owners=True, roles_config=api.RolesConfigIn()),
        replacement({"unknown": "codex"}),
        replacement({"frontend": "antigravity"}),
        replacement({"planner": "chatcoder"}, planner_agent="codex"),
    ]:
        with pytest.raises(HTTPException) as exc:
            await api.edit(rid, change)
        assert exc.value.status_code == 422
    monkeypatch.setitem(api.runtime.room_queues, rid, [object()])
    with pytest.raises(HTTPException) as exc:
        await api.edit(rid, replacement({}))
    assert exc.value.status_code == 409
    monkeypatch.delitem(api.runtime.room_queues, rid)
    current = await api.edit(rid, api.Edit(title="核对"))
    assert current["roles_config"]["role_owners"] == {"planner": "chatcoder", "reviewer": "codex"}


def test_replacement_requires_real_boolean():
    for value in ("true", 1, None):
        with pytest.raises(ValidationError):
            api.Edit(replace_role_owners=value, roles_config=api.RolesConfigIn(role_owners={}))
