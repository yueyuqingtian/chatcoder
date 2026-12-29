"""旧库首删时间戳：保留首个同名别名、跨轮标签和空缺时间的原语义。"""
from threading import get_ident
from types import SimpleNamespace

import pytest
from sqlalchemy import event

from app.persistence.database import async_session_factory, engine
from app.persistence.models.message import Session
from app.persistence.models.review import FileReview
from app.persistence.models.rollback import RollbackWrite, TurnSnapshot
from app.persistence.models.turn import Turn
from app.services import rollback_diff as diff
from app.services import rollback_review as review


def test_snapshot_matching_keeps_first_and_aliases(tmp_path, monkeypatch):
    workspace = str(tmp_path)
    stamp = tmp_path / "stamp"
    stamp.write_bytes(b"unchanged")
    paths = {5: ["a", "./a", "b", "missing"], 6: ["c"]}
    files = [None, {"path": str(tmp_path / "a"), "ckpt": str(stamp)},
             {"path": "b", "ckpt": ""}, {"path": "b", "ckpt": str(stamp)},
             {"path": "elsewhere"}]
    rows = [
        SimpleNamespace(turn_id=5, file_list=files, started_at="2000-01-01 00:00:00"),
        SimpleNamespace(turn_id=6, file_list=[{"path": "c", "ckpt": str(stamp)}],
                        started_at="no date"),
    ]
    expected = set()
    for row in rows:
        started = diff._started_epoch(row)
        for path in paths[row.turn_id]:
            ckpt = diff._checkpoint_for_path(row, path, workspace)
            if started and ckpt and diff.file_mtime_after(stamp, started):
                expected.add(path)
    calls = []
    key = diff._workspace_path_key

    def trace(root, path):
        calls.append(path)
        return key(root, path)

    monkeypatch.setattr(diff, "_workspace_path_key", trace)
    assert diff._unrecorded_paths(rows, paths, workspace) == expected == {"a", "./a"}
    assert len(calls) == 8  # 四个目标 + 四个快照项；时间无效的轮次无需检查路径。


@pytest.mark.asyncio
async def test_large_turn_group_keeps_review_and_runs_disk_off_thread(tmp_path, monkeypatch):
    caller = get_ident()
    threads = []
    sql = []
    timestamp = tmp_path / "stamp"
    timestamp.write_bytes(b"synthetic")

    def trace(_connection, _cursor, statement, *_args):
        sql.append(statement)

    def check(path, since):
        threads.append(get_ident())
        return path == timestamp and since > 0

    monkeypatch.setattr(diff, "file_mtime_after", check)
    async with async_session_factory() as db:
        session = Session(title="多轮首删")
        db.add(session)
        await db.flush()
        sid = session.id
        db.add_all([
            Turn(id=1, session_id=sid, started_at="2000-01-01 00:00:00"),
            Turn(id=257, session_id=sid, started_at="2000-01-01 00:00:00"),
            TurnSnapshot(session_id=sid, turn_id=1,
                         file_list=[{"path": "first.txt", "ckpt": str(timestamp)}]),
            TurnSnapshot(session_id=sid, turn_id=257, file_list=[]),
            RollbackWrite(session_id=sid, turn_id=1, tool="fs_write", path="first.txt",
                          op="delete", old_content="first"),
            RollbackWrite(session_id=sid, turn_id=257, tool="fs_write", path="last.txt",
                          op="delete", old_content="last"),
            FileReview(turn_id=257, path="last.txt", reviewed=True),
        ])
        await db.flush()
        event.listen(engine.sync_engine, "before_cursor_execute", trace)
        try:
            out = await review.list_turn_changes(
                db, session_id=sid, turn_id=1, extra_turn_ids=range(2, 258),
                workspace=str(tmp_path),
            )
            assert len(sql) == 3 and "review_presence" not in sql[0]
            assert [(r["path"], r["reviewed"]) for r in out] == [("last.txt", True)]
            sql.clear()
            omitted = await diff.unrecorded_product_paths(
                db, {i: ["first.txt"] for i in range(1, 258)}, str(tmp_path),
            )
            assert len(sql) == 2 and omitted == {"first.txt"}
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", trace)
    assert len(threads) == 2 and all(thread != caller for thread in threads)
