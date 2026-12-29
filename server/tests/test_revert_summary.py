"""GET 撤销顺序卡与实际执行前判定对齐。只用临时库，不触发撤销。"""
from random import Random
from types import SimpleNamespace

from sqlalchemy import event

from app.persistence.database import async_session_factory, engine
from app.persistence.models.message import Session
from app.persistence.models.rollback import RollbackWrite
from app.services import rollback_actions, rollback_review


async def test_summary_matches_full_rows_on_interleaved_aliases_and_old_flags():
    rng = Random(1217)
    async with async_session_factory() as db:
        db.add_all([Session(id=sid, title=str(sid)) for sid in range(1, 4)])
        await db.flush()
        records = []
        paths = ("a/b", r"a\b", "a//b", "./a/b", "a/b/", "A/b", "other", "  other  ")
        for _ in range(3072):
            # 特意打乱轮次；旧写入同时含空串、无操作类型、二进制与展示窗口。
            payload = [rng.choice((None, "", "x")) for _ in range(4)]
            records.append(dict(
                session_id=rng.choice((1, 2)), turn_id=rng.randrange(1, 257),
                path=rng.choice(paths), tool="fs_write", binary=rng.choice((False, True)),
                op=rng.choice((None, "create", "modify", "delete")),
                old_content=payload[0], new_content=payload[1], diff_before=payload[2], diff_after=payload[3],
            ))
        await db.execute(RollbackWrite.__table__.insert(), records)
        for sid in (1, 2, 3, 999):
            expected = await rollback_review.visible_change_turns(db, sid)
            assert await rollback_review.visible_change_summary(db, sid) == expected
            assert await rollback_actions.revert_lock(db, sid) == {
                "latest_turn_id": expected[-1] if expected else None, "pending_turn_ids": expected,
            }


async def test_summary_refreshes_on_same_file_without_loading_bodies():
    async with async_session_factory() as db:
        db.add(Session(id=1, title="files"))
        await db.flush()
        base = dict(session_id=1, turn_id=6, tool="fs_write")
        db.add(RollbackWrite(**base, path="src/x", op="create", new_content="abc"))
        await db.flush()
        assert await rollback_review.visible_change_summary(db, 1) == [6]
        db.add(RollbackWrite(**base, path="./src//x", op="delete", old_content="abc"))
        await db.flush()
        statements = []

        def collect(_conn, _cursor, sql, *_):
            statements.append(sql)

        event.listen(engine.sync_engine, "before_cursor_execute", collect)
        try:
            assert await rollback_review.visible_change_summary(db, 1) == []
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", collect)
        assert len(statements) == 1 and "GROUP BY" in statements[0]
        for field in ("old_content", "new_content", "diff_before", "diff_after"):
            assert "rollback_writes." + field + " IS NOT NULL" in statements[0]
        db.add(RollbackWrite(**base, path=r"src\x", op="create", new_content="def"))
        await db.flush()
        assert await rollback_review.visible_change_summary(db, 1) == [6]


async def test_summary_non_sqlite_uses_legacy_query(monkeypatch):
    dialect = SimpleNamespace(name="postgresql")
    db = SimpleNamespace(get_bind=lambda: SimpleNamespace(dialect=dialect))

    async def original(session, session_id):
        assert session is db and session_id == 7
        return [1, 7]

    monkeypatch.setattr(rollback_review, "visible_change_turns", original)
    assert await rollback_review.visible_change_summary(db, 7) == [1, 7]
