"""会话卡片只读查询。响应字段、顺序和翻页上限取自历史端点；不参加写入或任务执行。"""
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.persistence.models.audit import AuditLog
from app.persistence.models.task import Artifact, Task


async def tasks(db: AsyncSession, session_id: int):
    rows = await db.execute(
        select(
            Task.id, Task.session_id, Task.turn_id, Task.parent_task_id, Task.kind, Task.depends_on,
            Task.estimate, Task.is_hidden, Task.title, Task.description, Task.acceptance_criteria,
            Task.agent_id, Task.subsession_id, Task.status, Task.priority, Task.artifact_ids, Task.note,
        )
        .where(Task.session_id == session_id)
        .order_by(Task.id.asc())
    )
    return rows.mappings().all()


async def artifacts(db: AsyncSession, session_id: int):
    rows = await db.execute(
        select(Artifact.id, Artifact.task_id, Artifact.type, Artifact.title, Artifact.storage_ref,
               Artifact.summary, Artifact.files)
        .join(Task, Artifact.task_id == Task.id)
        .where(Task.session_id == session_id)
        .order_by(Artifact.id.desc())
    )
    return rows.mappings().all()


async def audit(db: AsyncSession, session_id: int):
    rows = await db.execute(
        select(AuditLog.id, AuditLog.session_id, AuditLog.turn_id,
               AuditLog.action, AuditLog.detail, AuditLog.created_at)
        .where(AuditLog.session_id == session_id)
        .order_by(AuditLog.id.desc())
        .limit(200)
    )
    return [dict(row) for row in rows.mappings()]
