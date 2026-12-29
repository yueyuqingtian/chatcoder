"""协作角色与上下文：仅用合成会话和显式替身，无外部模型调用。"""
import json

import pytest
from fastapi import HTTPException

from app.gateway.routers import collaboration as api
from app.persistence.database import async_session_factory, orm_add
from app.persistence.models.message import Message, Session
from app.persistence.models.project import Project
from app.persistence.models.turn import Turn
from app.services.collaboration import catalog, runtime


async def _mock_discover(agent: str):
    return dict(models=[dict(id="m1", name=f"{agent}-m1", efforts=["medium"], default="medium")])


async def test_cross_session_mentions_and_context_injection(workspace, monkeypatch):
    monkeypatch.setattr(catalog, "discover", _mock_discover)
    project = await orm_add(Project, path=str(workspace), name="引用项目")

    # 创建常规会话（含正常消息、思考、已删除、已回滚及敏感密钥）
    chat_sid = await orm_add(Session, project_id=project, title="架构调研常规会话", status="active")
    ok_turn = await orm_add(Turn, session_id=chat_sid, status="completed")
    rb_turn = await orm_add(Turn, session_id=chat_sid, status="rolled_back")
    await orm_add(
        Message,
        session_id=chat_sid,
        turn_id=ok_turn,
        sender_type="user",
        msg_type="text",
        content={"text": "请评估 Redis 缓存方案，临时密钥 sk-1234567890abcdef1234567890"},
    )
    await orm_add(
        Message,
        session_id=chat_sid,
        turn_id=ok_turn,
        sender_type="agent",
        msg_type="thinking",
        content={"text": "内部思考不应泄露"},
    )
    await orm_add(
        Message,
        session_id=chat_sid,
        turn_id=ok_turn,
        sender_type="agent",
        msg_type="text",
        content={"text": "结论：优先采用本地 LRU + Redis 二级缓存。"},
    )
    await orm_add(
        Message,
        session_id=chat_sid,
        turn_id=rb_turn,
        sender_type="user",
        msg_type="text",
        content={"text": "已回滚内容不应出现"},
    )
    await orm_add(
        Message,
        session_id=chat_sid,
        turn_id=ok_turn,
        sender_type="user",
        msg_type="text",
        deleted=True,
        content={"text": "已删除内容不应出现"},
    )

    # 创建另一个协作会话与当前协作会话
    other_room = await api.create(
        api.Create(
            project=project,
            title="历史协作评审",
            members=[api.Member(agent="codex", model="m1")],
        )
    )

    async def seed_invoke(self, job, prompt):
        job.delta("历史协作结论：接口统一使用 snake_case。")

    monkeypatch.setattr(runtime.Run, "invoke", seed_invoke)
    await api.send(other_room["id"], api.Send(prompt="统一接口命名规范"))
    await runtime.active[other_room["id"]].task

    cur_room = await api.create(
        api.Create(
            project=project,
            title="当前开发会话",
            members=[api.Member(agent="codex", model="m1"), api.Member(agent="chatcoder", model="m1")],
        )
    )

    # 检索候选列表
    async with async_session_factory() as db:
        cands = await api.session_candidates(
            room_id=cur_room["id"], project_id=project, limit=30, db=db
        )
    kinds_ids = {(c["kind"], c["id"]) for c in cands}
    assert ("chat", chat_sid) in kinds_ids
    assert ("collaboration", other_room["id"]) in kinds_ids
    assert ("collaboration", cur_room["id"]) not in kinds_ids

    # 不能引用自己
    with pytest.raises(HTTPException) as self_err:
        await api.send(
            cur_room["id"],
            api.Send(
                prompt="测试",
                session_refs=[api.SessionRef(kind="collaboration", id=cur_room["id"])],
            ),
        )
    assert self_err.value.status_code == 422

    # 正常引用两个会话，校验外部 Agent 收到脱敏摘要且排除思考/回滚/删除，原生 ChatCoder 拿到 session ref
    seen = {}

    async def capture_invoke(self, job, prompt):
        seen[job.agent] = (prompt, getattr(job, "native_resources", None))
        job.delta(f"{job.agent} 已读取")

    monkeypatch.setattr(runtime.Run, "invoke", capture_invoke)
    await api.send(
        cur_room["id"],
        api.Send(
            prompt="结合历史调研完成实现",
            session_refs=[
                api.SessionRef(kind="chat", id=chat_sid),
                api.SessionRef(kind="collaboration", id=other_room["id"]),
            ],
        ),
    )
    await runtime.active[cur_room["id"]].task

    codex_prompt = seen["codex"][0]
    assert "优先采用本地 LRU + Redis 二级缓存" in codex_prompt
    assert "接口统一使用 snake_case" in codex_prompt
    assert "[已脱敏]" in codex_prompt
    assert "sk-1234567890abcdef1234567890" not in codex_prompt
    assert "内部思考不应泄露" not in codex_prompt
    assert "已回滚内容不应出现" not in codex_prompt
    assert "已删除内容不应出现" not in codex_prompt

    cc_native = seen["chatcoder"][1]
    assert any(r["kind"] == "session" and r["value"] == str(chat_sid) for r in cc_native["refs"])


async def test_role_crud_and_orchestrated_plan_parallel_rework(workspace, monkeypatch):
    monkeypatch.setattr(catalog, "discover", _mock_discover)

    # 1. 内置角色自动初始化 + 自定义角色 CRUD
    roles = await api.list_roles()
    keys = {r["key"] for r in roles}
    assert {"planner", "frontend", "backend", "reviewer", "tester"} <= keys

    created = await api.create_role(
        api.RoleCreate(
            name="安全审计",
            description="专项排查鉴权与注入漏洞",
            responsibilities="检查权限与输入校验",
            system_prompt="你是安全审计专家。",
            color="purple",
            can_plan=False,
        )
    )
    assert created["name"] == "安全审计"
    updated = await api.update_role(created["key"], api.RoleUpdate(description="更新后的安全审计描述"))
    assert updated["description"] == "更新后的安全审计描述"
    with pytest.raises(HTTPException) as builtin_del:
        await api.delete_role("planner")
    assert builtin_del.value.status_code == 409
    assert await api.delete_role(created["key"]) is True

    # 2. 创建规划编排房间并分配角色（规划+后端=Antigravity，前端=Codex，审查=ChatCoder）
    project = await orm_add(Project, path=str(workspace), name="编排项目")
    room = await api.create(
        api.Create(
            project=project,
            title="全栈协作",
            default_mode="orchestrated",
            members=[
                api.Member(agent="antigravity", model="m1"),
                api.Member(agent="codex", model="m1"),
                api.Member(agent="chatcoder", model="m1"),
            ],
            roles_config=api.RolesConfigIn(
                planner_agent="antigravity",
                role_owners={
                    "planner": "antigravity",
                    "backend": "antigravity",
                    "frontend": "codex",
                    "reviewer": "chatcoder",
                },
                auto_review=True,
                max_rework_rounds=1,
            ),
        )
    )
    rid = room["id"]
    assert room["default_mode"] == "orchestrated"
    assert room["roles_config"]["planner_agent"] == "antigravity"
    agy_member = next(m for m in room["members"] if m["agent"] == "antigravity")
    assert set(agy_member["roles"]) == {"planner", "backend"}

    # 3. 模拟规划编排完整执行：规划者给自己分后端、给 Codex 分前端、给 ChatCoder 分审查，审查触发返工并复审
    exec_log = []

    async def scripted_invoke(self, job, prompt):
        sid = job.data.get("step_id")
        exec_log.append((sid, job.agent, job.data.get("role_key")))
        if sid == "plan":
            plan_json = json.dumps(
                {
                    "summary": "后端与前端并行开发，完成后统一审查",
                    "steps": [
                        {
                            "id": "step-1",
                            "title": "实现后端接口",
                            "role": "backend",
                            "agent": "antigravity",
                            "instructions": "编写 REST API",
                            "depends_on": [],
                            "acceptance": "接口单测通过",
                        },
                        {
                            "id": "step-2",
                            "title": "实现前端界面",
                            "role": "frontend",
                            "agent": "codex",
                            "instructions": "开发列表与弹窗",
                            "depends_on": [],
                            "acceptance": "typecheck 通过",
                        },
                        {
                            "id": "step-3",
                            "title": "全局代码审查",
                            "role": "reviewer",
                            "agent": "chatcoder",
                            "instructions": "核对前后端契约与边界",
                            "depends_on": ["step-1", "step-2"],
                            "acceptance": "无阻断问题",
                        },
                    ],
                },
                ensure_ascii=False,
            )
            job.delta(f"方案设计完成。\n```collab-plan\n{plan_json}\n```")
        elif sid == "step-3":
            review_json = json.dumps(
                {"verdict": "revise", "target_step": "step-2", "issues": ["缺少空态提示"]},
                ensure_ascii=False,
            )
            job.delta(f"发现前端边界遗漏：\n```collab-review\n{review_json}\n```")
        elif sid == "rework-1":
            assert "缺少空态提示" in prompt
            job.delta("已补齐前端空态提示并通过验证。")
        else:
            job.delta(f"{sid} 已完成")

    monkeypatch.setattr(runtime.Run, "invoke", scripted_invoke)
    await api.send(rid, api.Send(prompt="实现用户配额管理功能", mode="orchestrated"))
    await runtime.active[rid].task

    # 验证执行链路：plan -> step-1 & step-2 -> step-3(reviewer) -> rework-1(codex) -> recheck-1(chatcoder)
    step_ids = [x[0] for x in exec_log]
    assert step_ids[0] == "plan"
    assert set(step_ids[1:3]) == {"step-1", "step-2"}
    assert step_ids[3:] == ["step-3", "rework-1", "recheck-1"]
    assert exec_log[4] == ("rework-1", "codex", "frontend")
    assert exec_log[5] == ("recheck-1", "chatcoder", "reviewer")

    async with async_session_factory() as db:
        hist = await api.history(rid, limit=20, db=db)
        rnd = hist["rounds"][0]
        assert rnd["mode"] == "orchestrated"
        assert rnd["plan"]["planner"] == "antigravity"
        assert len(rnd["plan"]["steps"]) == 5
        assert all(s["status"] == "done" for s in rnd["plan"]["steps"])
        assert len(rnd["jobs"]) == 6  # plan + 3 steps + rework + recheck
        assert len({j["job_id"] for j in rnd["jobs"]}) == 6
