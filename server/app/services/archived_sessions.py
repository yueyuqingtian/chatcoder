"""只供归档面板调用。先在数据库里缩小结果集，再合并工作流、待办等状态。"""
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.persistence.models.message import Session


async def list_archived(db: AsyncSession, project_id: int | None) -> list[Session]:
    stmt = select(Session).where(Session.status == "archived", Session.side_parent_id.is_(None))
    if project_id is not None:
        stmt = stmt.where(Session.project_id == project_id)
    stmt = stmt.order_by(Session.pinned.desc(), Session.pinned_at.desc(), Session.updated_at.desc())
    return list((await db.execute(stmt)).scalars().all())
