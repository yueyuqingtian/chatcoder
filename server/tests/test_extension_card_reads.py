"""技能与工具选单只读：仅临时文件、合成模型，不调用外部工具。"""
import asyncio
import threading
from collections import Counter
from time import sleep

from sqlalchemy import event

from app.gateway.routers import skills_mcp as routes
from app.persistence.database import async_session_factory, engine
from app.persistence.models.skill import McpServer, Skill


async def test_linked_file_after_checkin_and_summary_projection(tmp_path, monkeypatch):
    linked = tmp_path / "SKILL.md"
    linked.write_bytes("一行".encode() + b"\xff\r\n")
    missing = tmp_path / "missing.md"
    async with async_session_factory() as db:
        db.add_all([
            Skill(id=1, source="link", name="a", path=str(linked), content=None, is_active=False,
                  meta={"market_icon_url": "icon-a", "other": "unread"}),
            Skill(id=2, source="link", name="b", path=str(missing), content=""),
            Skill(id=3, source="builtin", name="c", path=str(linked), content="embedded"),
            McpServer(id=1, source="link", name="tool", tools=[{"name": "placeholder"}],
                      path="extra", description="local", meta={"market_icon_url": 0}),
        ])
        await db.commit()
        calls, reads = [], []
        owner = threading.get_ident()
        original = routes._read_linked_skills

        def observe(entries):
            reads.append((owner == threading.get_ident(), len(calls)))
            return original(entries)

        def sql(_connection, _cursor, statement, *_):
            calls.append(statement)

        def returned(*_):
            calls.append("returned")

        monkeypatch.setattr(routes, "_read_linked_skills", observe)
        event.listen(engine.sync_engine, "before_cursor_execute", sql)
        event.listen(engine.sync_engine, "checkin", returned)
        try:
            out = await routes.list_skills(db=db)
            assert len(calls) == 2 and calls[1] == "returned" and not db.in_transaction()
            assert ".created_at" not in calls[0] and ".updated_at" not in calls[0]
            assert reads == [(False, 2)]
            assert [r["name"] for r in out] == ["c", "a", "b"]
            assert [r["content"] for r in out] == ["embedded", "一行\ufffd\n", ""]
            assert out[1]["is_active"] is False
            linked.write_text("编辑后", encoding="utf8")
            fresh = await routes.list_skills(source="link", id=1, db=db)
            assert fresh[0]["content"] == "编辑后" and reads[-1] == (False, 4)
            assert await routes.list_skills(source="builtin", id=1, db=db) == []
            assert await routes.list_skills(id=999, db=db) == []
            calls.clear()
            menu = await routes.list_skills(summary=True, id=1, db=db)
            assert not db.in_transaction() and len(calls) == 2 and calls[1] == "returned"
            assert all(col not in calls[0] for col in (".content", ".path", ".tools"))
            assert menu[0]["meta"] == {"market_icon_url": "icon-a"}
            assert "content" not in menu[0] and len(reads) == 2
            calls.clear()
            tools = await routes.list_mcp(db=db)
            assert len(calls) == 2 and calls[1] == "returned" and not db.in_transaction()
            assert tools[0]["tools"] == [{"name": "placeholder"}] and "path" not in tools[0]
            assert all(col not in calls[0] for col in (".created_at", ".updated_at", ".path"))
            calls.clear()
            summary = await routes.list_mcp(summary=True, db=db)
            assert summary[0]["meta"] is None
            assert all(key not in summary[0] for key in ("command", "env", "tools", "path", "url"))
            assert all("." + key not in calls[0] for key in ("command", "env", "tools", "path", "url"))
            assert await routes.list_mcp(source="builtin", id=1, db=db) == []
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", sql)
            event.remove(engine.sync_engine, "checkin", returned)


async def test_catalog_with_callers_transaction_keeps_models():
    async with async_session_factory() as db:
        skill = Skill(id=1, source="link", name="active", content="saved")
        server = McpServer(id=2, name="item", description="saved")
        db.add_all([skill, server])
        await db.flush()
        skill.content = "pending"
        server.description = "pending"
        assert (await routes.list_skills(db=db, id=1))[0]["content"] == "pending"
        assert (await routes.list_mcp(db=db, id=2))[0]["description"] == "pending"
        assert await routes.list_skills(db=db) == [routes.skill_to_dict(skill)]
        assert await routes.list_mcp(db=db) == [routes.mcp_to_dict(server)]
        await routes.list_skills(db=db, summary=True)
        assert db.in_transaction()
        await db.rollback()
        assert await routes.list_skills(db=db) == []
        assert await routes.list_mcp(db=db) == []

def test_worker_limit_order_and_separate_loops(monkeypatch):
    owners, seen = [], Counter()
    lock = threading.Lock()
    live = peak = 0

    def watch(rows):
        nonlocal live, peak
        with lock:
            live += 1
            peak = max(peak, live)
        try:
            sleep(.004)
            for item in rows:
                with lock:
                    seen[item["path"]] += 1
                item["content"] = item["path"]
        finally:
            with lock:
                live -= 1

    monkeypatch.setattr(routes, "_read_linked_skills", watch)

    async def run(loop):
        def sample(k):
            return [{"path": f"{loop}-{k}-{j}", "content": None} for j in range(19)]

        entries = [sample(k) for k in range(4)]
        await asyncio.gather(*(routes._load_linked_skills(group) for group in entries))
        owners.append(routes._LINK_READS.get())
        for k, group in enumerate(entries):
            assert [r["content"] for r in group] == [r["path"] for r in sample(k)]

    asyncio.run(run(0))
    asyncio.run(run(1))
    assert owners[0] is not owners[1]
    assert all(limit.total_tokens == 4 and not limit.borrowed_tokens for limit in owners)
    assert live == 0 and 1 <= peak <= 4
    assert len(seen) == 152 and all(n == 1 for n in seen.values())
