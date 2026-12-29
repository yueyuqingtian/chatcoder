"""快照面板公开字段、早释放与写入者事务隔离。"""
import threading
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.gateway.routers import snapshot_views, turns
from app.gateway.schemas import TurnSnapshotOut
from app.persistence.database import async_session_factory
from app.persistence.models.message import Session
from app.persistence.models.rollback import TurnSnapshot
from app.services import rollback_service


async def test_views_release_before_json_and_preserve_public_order(monkeypatch):
    original = snapshot_views._view_rows
    seen = []
    current = threading.get_ident()
    async with async_session_factory() as db:
        db.add_all([Session(id=1, title="a"), Session(id=2, title="b")])
        await db.flush()
        old = ["文档.md", "", None, False, {}, {"path": "文档.md", "ckpt": "private"}, {"path": 123}]
        for i in range(1, 69):
            entries = old if i == 1 else [{"path": f"{i}.txt", "ckpt": "private"}]
            db.add(TurnSnapshot(id=i, session_id=1, turn_id=i, file_list=entries, new_files=[]))
        db.add(TurnSnapshot(id=99, session_id=2, turn_id=99, new_files=None,
                            file_list=[{"path": "大.txt", "ckpt": "private" * 20000}]))
        await db.commit()
        # 由原始接口和既有响应模型生成对照，不读取检查点本身。
        complete = await rollback_service.list_snapshots(db, 1)
        expected = [TurnSnapshotOut.model_validate(row, from_attributes=True) for row in complete]
        await db.close()

        def observe(rows):
            seen.append((threading.get_ident() == current, len(rows)))
            return original(rows)

        monkeypatch.setattr(snapshot_views, "_view_rows", observe)
        assert await turns.list_snapshots(1, db) == expected
        assert not db.in_transaction()
        assert (await turns.get_snapshot(1, db)).file_list == ["文档.md", "", "文档.md"]
        assert not db.in_transaction()
        assert (await turns.get_snapshot(99, db)).file_list == ["大.txt"]
        assert await turns.list_snapshots(3, db) == []
        assert seen == [(False, 68), (True, 1), (False, 1), (True, 0)]
        assert not db.in_transaction()
        with pytest.raises(HTTPException) as exc:
            await turns.get_snapshot(999, db)
        assert exc.value.status_code == 404 and not db.in_transaction()
        # 原始数据未改写，仍可用于回滚。
        full = await rollback_service._snapshot_for_turn(db, 1)
        assert full.file_list == old


async def test_existing_transaction_keeps_original_identity_and_rollback():
    async with async_session_factory() as db:
        db.add(Session(id=7, title="synthetic"))
        await db.flush()
        item = TurnSnapshot(id=1, session_id=7, turn_id=2, file_list=[{"path": "a", "ckpt": "old"}])
        db.add(item)
        await db.flush()
        item.file_list = [{"path": "b", "ckpt": "pending"}]
        assert await turns.get_snapshot(2, db) is item
        assert (await turns.list_snapshots(7, db))[0] is item
        assert db.in_transaction() and item.file_list[0]["ckpt"] == "pending"
        await db.rollback()
        assert await turns.list_snapshots(7, db) == []


async def test_other_dialect_calls_original_without_closing(monkeypatch):
    bind = SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
    session = SimpleNamespace(in_transaction=lambda: False, get_bind=lambda: bind)
    seen = []

    async def one(db, turn_id):
        assert db is session
        seen.append(turn_id)
        return 2

    async def many(db, session_id):
        assert db is session
        seen.append(session_id)
        return [2]

    monkeypatch.setattr(rollback_service, "_snapshot_for_turn", one)
    monkeypatch.setattr(rollback_service, "list_snapshots", many)
    assert await turns.get_snapshot(1, session) == 2
    assert await turns.list_snapshots(3, session) == [2]
    assert seen == [1, 3]


def test_views_use_per_request_bind_and_preserve_legacy_json():
    for one in (True, False):
        assert snapshot_views._statement(one) is snapshot_views._statement(one)
        assert snapshot_views._statement(one).compile().params["view_id"] is None
    # 老记录由 Python 写入非标准 NaN；既有模型忽略非字符串元素。
    row = {"id": 1, "turn_id": 1, "session_id": 1, "file_list": '[NaN,"ok"]', "new_files": "null"}
    assert snapshot_views._view_rows([row])[0].file_list == ["ok"]
    assert row["file_list"] == '[NaN,"ok"]'
