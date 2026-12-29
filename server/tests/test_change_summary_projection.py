"""变更列表只投影首尾正文，逐项与原净变更逻辑核对；不执行任何实际回滚。"""
import pytest
from sqlalchemy import event

from app.persistence.database import async_session_factory, engine
from app.persistence.models.message import Session
from app.persistence.models.rollback import RollbackWrite, TurnSnapshot
from app.persistence.models.turn import Turn
from app.services import rollback_review as review


def write(sid, tid, path, before=None, after=None, **options):
    return RollbackWrite(
        session_id=sid, turn_id=tid, path=path, tool="fs_write", old_content=before,
        new_content=after, **options,
    )


@pytest.mark.asyncio
async def test_boundaries_legacy_nulls_and_binary(tmp_path):
    chunk = "长正文" * 2048
    async with async_session_factory() as db:
        session = Session(title="净变更")
        db.add(session)
        await db.flush()
        sid = session.id
        db.add_all([
            write(sid, 81, "a.txt", "", chunk),
            write(sid, 81, "a.txt", chunk, chunk, diff_after=chunk, diff_before=chunk),
            write(sid, 81, "a.txt", "", None),
            write(sid, 81, "b.bin", binary=True, op="modify"),
            write(sid, 81, "b.bin", "x", "y"),
            write(sid, 81, "b.bin", binary=True, op="modify", diff_after="tail"),
            write(sid, 82, "a.txt", "not in scope", "new"),
        ])
        await db.flush()
        params = {"sid": sid, "tids": [81]}
        selected = (await db.execute(review._summary_query(True), params)).all()
        regular = (await db.execute(review._summary_query(False), params)).all()
        assert len(regular) == len(selected) == 6
        assert [r.id for r in regular] == [r.id for r in selected]
        other = (await db.execute(review._summary_query(True), {"sid": sid, "tids": [82]})).all()
        assert len(other) == 1 and other[0].new_content == "new"
        missing = await db.execute(review._summary_query(True), {"sid": -1, "tids": [81, 82]})
        assert missing.all() == []
        assert all(chunk not in str(value) for row in selected for value in row)
        assert selected[0].old_content == selected[2].old_content == ""
        assert selected[2].new_content is None and selected[5].diff_after == "tail"
        assert not any(k in selected[0]._mapping for k in ("call_key", "before_hash", "attempt_id"))
        for name, group in [("a.txt", slice(3)), ("b.bin", slice(3, 6))]:
            old = review._net_state(str(tmp_path), name, regular[group])
            new = review._net_state(str(tmp_path), name, selected[group])
            assert new == old and not new.binary
        assert review._net_state(str(tmp_path), "a.txt", selected[:3]).action == "deleted"


@pytest.mark.asyncio
async def test_per_turn_first_delete_and_aliases(tmp_path, monkeypatch):
    count = 18
    path = "docs/片段.txt"
    other_path = str(tmp_path / "docs/片段.txt")
    note = tmp_path / "fixture.txt"
    note.write_text("local", encoding="utf8")
    async with async_session_factory() as db:
        session = Session(title="历史首个删除")
        db.add(session)
        await db.flush()
        sid = session.id
        db.add_all([
            write(sid, 1, path, "a", "b", op="modify"),
            write(sid, 1, other_path, "b", "c", op="modify"),
            write(sid, 1, "./docs/片段.txt", "c", "d", op="modify"),
            write(sid, 1, path, "d", "e\nf", op="modify"),
            write(sid, 1, "node_modules/skip.js", "q", "w", op="modify"),
        ])
        for i in range(1, count+1):
            name = f"{i}.txt"
            files = [{"path": name, "ckpt": str(note)}] if i == 2 else []
            db.add(Turn(id=i, session_id=sid, started_at="2000-01-01 00:00:00"))
            db.add(TurnSnapshot(session_id=sid, turn_id=i, file_list=files))
            db.add(write(sid, i, name, "removed", None, op="delete"))
        await db.flush()

        lookups, statements = [], []
        original = review._workspace_path_key

        def check(root, raw):
            lookups.append(raw)
            return original(root, raw)

        def record(_connection, _cursor, sql, *_rest):
            statements.append(sql)

        monkeypatch.setattr(review, "_workspace_path_key", check)
        event.listen(engine.sync_engine, "before_cursor_execute", record)
        try:
            out = await review.list_turn_changes(
                db, session_id=sid, turn_id=1, workspace=str(tmp_path),
                extra_turn_ids=list(range(2, count+1)),
            )
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", record)
        assert len(statements) == 2 and "JOIN turns" in statements[-1]
        assert "review_presence" in statements[0] and "file_reviews.path" not in statements[0]
        assert "new_files" not in statements[-1] and "summary" not in statements[-1]
        assert lookups.count(path) == 1 and "node_modules/skip.js" not in lookups
        assert len(out) == count and all(r["path"] != "2.txt" for r in out)
        merged = next(r for r in out if r["path"] == path)
        assert merged["additions"] == 2 and merged["deletions"] == 1
        assert note.read_text(encoding="utf8") == "local"
