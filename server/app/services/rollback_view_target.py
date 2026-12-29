"""只读预览与变更列表的目标投影。执行回滚、恢复和写入仍使用原有完整对象。"""
from __future__ import annotations

import logging

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.persistence.models.message import Session
from app.persistence.models.project import Project
from app.persistence.models.rollback import RollbackWrite, TurnSnapshot


def _target(source, turn_id: int):
    fields = [source.session_id, Session.worktree_path, Project.path.label("project_path")]
    if source is TurnSnapshot:
        fields.append(TurnSnapshot.rolled_back)
    return (
        select(*fields).select_from(source)
        .outerjoin(Session, Session.id == source.session_id)
        .outerjoin(Project, (Project.id == Session.project_id) & (Session.project_id != 0))
        .where(source.turn_id == turn_id).limit(1)
    )


async def preview_header(db: AsyncSession, turn_id: int):
    """先读状态与工作区；快照列表只由确实需要做计划的调用方读取。"""
    return (await db.execute(_target(TurnSnapshot, turn_id))).first()


async def resolve_review_workspace(db: AsyncSession, turn_id: int) -> tuple[int | None, str]:
    row = await preview_header(db, turn_id)
    if row is None:
        # 没有快照的老记录，保留从写盘记录反查首个所属会话的兜底。
        try:
            row = (await db.execute(_target(RollbackWrite, turn_id))).first()
        except Exception:
            logging.getLogger(__name__).debug("[review] 写盘记录反查工作区失败", exc_info=True)
    if row is None:
        return None, ""
    return row.session_id, row.worktree_path or row.project_path or ""


async def product_workspace(db: AsyncSession, session_id: int) -> str:
    """产物列表只需工作树或项目根路径，不读取会话分叉快照及项目规则正文。"""
    row = (await db.execute(
        select(Session.worktree_path, Project.path.label("project_path"))
        .select_from(Session)
        .outerjoin(Project, (Project.id == Session.project_id) & (Session.project_id != 0))
        .where(Session.id == session_id)
    )).first()
    return (row.worktree_path or row.project_path or "") if row is not None else ""
