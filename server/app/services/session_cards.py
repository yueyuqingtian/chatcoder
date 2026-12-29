"""窄化的会话卡片查询：同一快照读取卡片所需列、工作流优先级与运行标记。"""
from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.orchestration.workflow.store_view import _SESSION_STATE_OF, _SESSION_STATE_PRIORITY
from app.persistence.models.message import Session
from app.persistence.models.workflow import WorkflowRun
from app.services.session_service import _flag_columns, _row_flags

_CARD_FIELDS = (
    Session.id,
    Session.project_id,
    Session.title,
    Session.model_id,
    Session.status,
    Session.pinned,
    Session.permission_mode,
    Session.approval_mode,
    Session.reasoning_effort,
    Session.pinned_at,
    Session.created_at,
    Session.fork_parent_id,
    Session.fork_info,
    Session.side_parent_id,
    Session.side_kind,
    Session.worktree_path,
    Session.goal_text,
    Session.goal_status,
    Session.goal_turns_used,
)


def _state_rank():
    # 只对根程序取最高关注态。workflow_running 另由 _flag_columns 判断，包含子程序。
    rank = {key: _SESSION_STATE_PRIORITY.index(value) for key, value in _SESSION_STATE_OF.items()}
    return (
        select(func.min(case(rank, value=WorkflowRun.status)))
        .where(
            WorkflowRun.session_id == Session.id,
            WorkflowRun.parent_run_id.is_(None),
            WorkflowRun.status.in_(tuple(rank)),
        )
        .scalar_subquery()
        .label("workflow_rank")
    )


async def sidebar_cards(
    db: AsyncSession, project_id: int | None, include_archived: bool, archived_only: bool
):
    stmt = select(*_CARD_FIELDS, *_flag_columns(), _state_rank()).where(
        Session.side_parent_id.is_(None)
    )
    if project_id is not None:
        stmt = stmt.where(Session.project_id == project_id)
    if archived_only:
        stmt = stmt.where(Session.status == "archived")
    elif not include_archived:
        stmt = stmt.where(Session.status != "archived")
    stmt = stmt.order_by(Session.pinned.desc(), Session.pinned_at.desc(), Session.updated_at.desc())
    for row in await db.execute(stmt):
        rank = row.workflow_rank
        state = None if rank is None else _SESSION_STATE_PRIORITY[rank]
        yield row, _row_flags(row, row.created_at, detail=False), state
