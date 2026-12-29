"""档案卡片只读范围、字段和旧记录兼容；只操作 pytest 临时 SQLite。"""
from sqlalchemy import event

from app.gateway.routers import profiles, subagents
from app.persistence.database import _is_short_read, async_session_factory, engine
from app.persistence.models.subagent_profile import SubagentProfile


def test_only_list_browsing_uses_short_reads():
    for router in (profiles, subagents):
        for method in ("GET", "POST", "PUT", "DELETE", "PATCH"):
            assert _is_short_read({"method": method, "endpoint": router.list_profiles}) == (method == "GET")
        for handler in (router.create_profile, router.update_profile, router.delete_profile):
            assert not _is_short_read({"method": "GET", "endpoint": handler})
    assert not _is_short_read({"method": "GET", "endpoint": subagents.get_profile})


async def test_legacy_payload_omitted_without_changing_list_fields():
    async with async_session_factory() as db:
        db.add(SubagentProfile(name="general", tools_whitelist=["legacy"], system_prompt="full",
                               display_name="通用", reasoning_effort="high", description="说明",
                               execution_mode="readonly", revision=2, is_active=False))
        await db.flush()
        db.expunge_all()
        sql = []

        def trace(_connection, _cursor, statement, *_):
            sql.append(statement)

        event.listen(engine.sync_engine, "before_cursor_execute", trace)
        try:
            result = await subagents.list_profiles(db)
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", trace)
        assert len(sql) == 1 and "tools_whitelist" not in sql[0] and "system_prompt" not in sql[0]
        assert len(result) == 1 and result[0]["id"] > 0
        assert result[0] == {
            "id": result[0]["id"], "name": "general", "display_name": "通用", "description": "说明",
            "model_id": None, "reasoning_effort": "high", "execution_mode": subagents.BUILTINS["general"][2],
            "is_active": False, "builtin": True, "revision": 2,
        }
        # 同一会话仍可从原表完整取回；只读投影没有清空旧配置。
        row = await db.get(SubagentProfile, result[0]["id"])
        assert row.system_prompt == "full" and row.tools_whitelist == ["legacy"]
