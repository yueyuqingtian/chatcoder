"""The installed market state is a read model; it must not materialize content or transport."""
import pytest
from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.services import market_service, plugin_service


@pytest.mark.asyncio
async def test_market_projection_uses_model_visibility_and_keeps_alias(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    sql = []

    @event.listens_for(engine.sync_engine, "before_cursor_execute")
    def record(_conn, _cursor, statement, *_):
        if statement.startswith("SELECT"):
            sql.append(statement.lower())

    monkeypatch.setattr(plugin_service, "list_installed", lambda: [
        {"name": "one", "marketId": "another-name-for-one", "enabled": False},
    ])
    try:
        async with engine.begin() as connection:
            # The old nullable auto_load default is still accepted. Actual bodies and
            # connector launch fields are intentionally absent, not just blank.
            for table in ("skills", "mcp_servers"):
                await connection.exec_driver_sql(
                    f"CREATE TABLE {table}(id INTEGER PRIMARY KEY, name TEXT, display_name TEXT,"
                    "description TEXT, source TEXT, is_active BOOLEAN, auto_load BOOLEAN, meta JSON)"
                )
            await connection.exec_driver_sql(
                "INSERT INTO skills VALUES (1,'note',NULL,NULL,'custom',1,0,'{\"market_id\":\"alias\"}'),"
                "(2,'legacy',NULL,NULL,'local',1,NULL,NULL),(3,'off',NULL,NULL,'local',0,1,NULL)"
            )
            await connection.exec_driver_sql(
                "INSERT INTO mcp_servers VALUES (4,'data',NULL,NULL,'builtin',1,0,NULL)"
            )
            await connection.exec_driver_sql("CREATE TABLE agents(id INTEGER PRIMARY KEY)")

        async with AsyncSession(engine) as db:
            by_name = await market_service._installed_names(db, "skill")
            assert by_name["alias"] == by_name["note"]
            assert by_name["note"]["enabled"] is False
            assert by_name["legacy"]["enabled"] is True
            assert by_name["off"]["enabled"] is False
            cards = await market_service._local_group_items(db, "skill", {"off"})
            assert [(card["localId"], card["enabled"]) for card in cards] == [(1, False), (2, True)]
            connectors = await market_service._local_group_items(db, "connector", set())
            assert [(c["group"], c["enabled"]) for c in connectors] == [("builtin", True)]
            assert len(sql) == 3
            assert all("auto_load" not in s for s in sql if "mcp_servers" in s)
            before = len(sql)
            counts = await market_service.installed_summary(db)
            assert counts == {"ok": True, "counts": {"plugin": 1, "skill": 3, "connector": 1, "agent": 0}}
            assert len(sql) == before + 3 and all("count(" in s for s in sql[before:])
            assert not db.new and not db.deleted and not db.dirty
    finally:
        await engine.dispose()
