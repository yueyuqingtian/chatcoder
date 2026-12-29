"""协作素材选择项只读投影；不接触本机配置、外部工具或远端服务。"""
from sqlalchemy import event

from app.gateway.routers import collaboration
from app.persistence.database import async_session_factory, engine
from app.persistence.models.skill import McpServer, Skill


async def test_catalog_order_payload_and_projection():
    async with async_session_factory() as db:
        db.add_all([
            Skill(id=1, name="z", is_active=False),
            Skill(id=2, name="b", display_name="读取", content="  note  ", description="unused",
                  trigger="unused", tags=["unused"], meta={"draft": "unused" * 4096}),
            Skill(id=3, name="a", content=" " * 12, path="notes/SKILL.md"),
            Skill(id=4, name="e", content=None),
            Skill(id=5, name="c", content="n" * 12001),
            Skill(id=6, name="d", content="n" * 12000),
            McpServer(id=1, name="a", display_name="本地", tools=[{"name": "unused"}],
                      description="unused" * 2048, path="unused"),
            McpServer(id=2, name="z", is_active=False),
            McpServer(id=3, name="b", tools=[]),
            McpServer(id=4, name="c", transport="http", url="https://example.invalid/mcp"),
            McpServer(id=5, name="d", transport="sse", url="https://example.invalid/sse/",
                      tools=[{"name": "unused"}]),
        ])
        await db.flush()
        db.expunge_all()
        queries = []

        def trace(_connection, _cursor, statement, *_):
            queries.append(statement)

        event.listen(engine.sync_engine, "before_cursor_execute", trace)
        try:
            result = await collaboration.resources(db)
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", trace)

        assert len(queries) == 2
        assert all(q.startswith("SELECT") for q in queries)
        assert all("skills." + key not in queries[0] for key in ("meta", "tags", "description", "trigger", "tools"))
        assert all("mcp_servers." + key not in queries[1] for key in ("description", "path", "source"))
        assert all("mcp_servers." + key in queries[1] for key in (
            "name", "display_name", "tools", "url", "command", "env", "args", "transport", "meta"))
        assert all(set(row) == {"name", "kind", "label", "hint", "agents"} for row in result)
        assert all(word not in str(result) for word in ("unused", "example.invalid", "note", "SKILL.md"))
        assert [(r["kind"], r["name"]) for r in result] == (
            [("skill", c) for c in "abcde"] + [("mcp", c) for c in "abcd"]
        )
        everyone = ["chatcoder", "codex", "antigravity"]
        assert [r["agents"] for r in result] == [
            everyone, everyone, ["chatcoder"], everyone, [], ["chatcoder"], [],
            ["codex", "antigravity"], ["chatcoder", "antigravity"],
        ]
        assert result[1]["label"] == "读取" and result[5]["label"] == "本地"
        assert (await db.get(Skill, 2)).meta == {"draft": "unused" * 4096}
        assert (await db.get(McpServer, 1)).description == "unused" * 2048


async def test_catalog_empty_and_reactivation():
    async with async_session_factory() as db:
        assert await collaboration.resources(db) == []
        entry = Skill(name="future", is_active=False, content="placeholder")
        db.add(entry)
        await db.flush()
        assert await collaboration.resources(db) == []
        entry.is_active = True
        await db.flush()
        assert [r["name"] for r in await collaboration.resources(db)] == ["future"]
