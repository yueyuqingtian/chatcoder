"""只用本地合成行校验任务、产物和审计的只读投影及顺序。"""
import pytest
from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.gateway.routers import turn_activity
from app.gateway.schemas import ArtifactOut, TaskOut
from app.persistence.database import Base, _is_short_read
from app.persistence.models.audit import AuditLog
from app.persistence.models.message import Session
from app.persistence.models.task import Artifact, Task
from app.services import audit_service, task_service


@pytest.fixture
async def cards(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path}/card.db")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with AsyncSession(engine) as db:
            db.add_all([Session(id=i, title=f"case {i}") for i in (1, 2, 3)])
            await db.flush()
            db.add_all([Task(id=i, session_id=2 if i == 2 else 1, title=f"任务 {i}",
                             note="done", status="done", turn_id=i, priority=3,
                             depends_on=[1] if i == 3 else None, is_hidden=i == 3,
                             subsession_id=i * 2, artifact_ids=[i], token_usage=2000)
                        for i in (3, 1, 2)])
            await db.flush()
            db.add_all([Artifact(id=i, task_id=i, title=f"产物 {i}", files=[f"{i}.txt"],
                                 git_baseline="not-on-card") for i in (3, 1, 2)])
            db.add(Artifact(id=99, task_id=None, title="orphan"))
            db.add_all([AuditLog(id=i, session_id=1 if i % 2 else 2,
                                 action="sample", detail={"x": ["示例", i]})
                        for i in range(1, 407)])
            await db.commit()
            db.expunge_all()
            sql = []
            event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: sql.append(a[2]))
            yield db, sql
    finally:
        await engine.dispose()


def test_only_get_methods_added():
    for handler in (turn_activity.list_tasks, turn_activity.list_session_artifacts, turn_activity.list_audit):
        assert _is_short_read({"method": "GET", "endpoint": handler})
        assert not _is_short_read({"method": "POST", "endpoint": handler})
    for handler in (turn_activity.retry_task_step, turn_activity.confirm_plan_turn,
                    turn_activity.list_session_products):
        assert not _is_short_read({"method": "GET", "endpoint": handler})


@pytest.mark.parametrize("service,endpoint,schema,ids,hidden", [
    (task_service.list_tasks, turn_activity.list_tasks, TaskOut, [1, 3],
     ("tasks.token_usage", "tasks.created_at", "tasks.updated_at")),
    (task_service.list_artifacts, turn_activity.list_session_artifacts, ArtifactOut, [3, 1],
     ("artifacts.git_baseline", "artifacts.created_at")),
])
async def test_rows_have_the_old_public_shape(cards, service, endpoint, schema, ids, hidden):
    db, sql = cards
    baseline = [schema.model_validate(item) for item in await service(db, 1)]
    sql.clear()
    rows = await endpoint(1, db)
    assert [schema.model_validate(item) for item in rows] == baseline
    assert [item["id"] for item in rows] == ids
    assert all(set(item) == set(schema.model_fields) for item in rows)
    assert len(sql) == 1 and all(name not in sql[0] for name in hidden)
    assert await endpoint(3, db) == await endpoint(999, db) == []
    assert all(q.lstrip().startswith("SELECT") for q in sql)


async def test_latest_200_audit_entries_only(cards):
    db, sql = cards
    baseline = [
        {col.name: getattr(item, col.name) for col in AuditLog.__table__.columns}
        for item in await audit_service.list_logs(db, 1)
    ]
    sql.clear()
    rows = await turn_activity.list_audit(1, db)
    assert rows == baseline
    assert [item["id"] for item in rows] == list(range(405, 5, -2))
    assert len(sql) == 1 and "LIMIT" in sql[0].upper()
    assert await turn_activity.list_audit(999, db) == []
