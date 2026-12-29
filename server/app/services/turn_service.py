"""轮次（turn）服务：创建、状态流转、查询。"""
from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.persistence.models.turn import Turn


async def create_turn(db: AsyncSession, *, session_id: int,
                      user_message_id: int | None = None) -> int:
    """创建 turn（写引擎单写线程，无锁单写者），返回 turn id。"""
    from app.persistence.database import run_write_locked

    def patch(s):
        # 显式写入开始时间，保证 create_turn 的响应立即包含可计时的时间戳。
        turn = Turn(
            session_id=session_id,
            user_message_id=user_message_id,
            status="running",
            started_at=datetime.now(timezone.utc).isoformat(),
        )
        s.add(turn)
        s.flush()
        tid = turn.id
        s.commit()
        return tid

    return await run_write_locked(patch, label="turn.create")


async def get_turn(db: AsyncSession, turn_id: int) -> Turn | None:
    return await db.get(Turn, turn_id)


async def list_turns(db: AsyncSession, session_id: int, limit: int = 50) -> list[Turn]:
    res = await db.execute(
        select(Turn).where(Turn.session_id == session_id)
        .order_by(Turn.id.desc()).limit(limit)
    )
    return list(res.scalars().all())


async def list_turns_with_change_hint(db: AsyncSession, session_id: int, limit: int = 50) -> list[dict]:
    """一次投影，使用 (session_id, turn_id, id) 覆盖索引，不读取路径、文件正文或差异。

    单轮一个提示，续跑轮按自己的 id 判断；仅当归并组每轮明确为 False 时可跳过查询。
    快照的存在并不代表有写入；无快照的旧记录仍可通过 rollback_writes 看见。
    """
    from app.persistence.models.rollback import RollbackWrite

    has_write = select(RollbackWrite.id).where(
        RollbackWrite.session_id == Turn.session_id,
        RollbackWrite.turn_id == Turn.id,
    ).correlate(Turn).exists()
    stmt = select(Turn, has_write).where(Turn.session_id == session_id).order_by(Turn.id.desc()).limit(limit)
    result = []
    for turn, wrote in (await db.execute(stmt)).all():
        terminal = turn.status in {"completed", "failed", "cancelled", "rolled_back"}
        hint = True if wrote else (False if terminal and not turn.inherited else None)
        result.append({**vars(turn), "has_write_records": hint})
    return result


async def patch_turn(turn_id: int, **fields) -> None:
    """写引擎单写线程提交 Turn 字段补丁（无锁单写者；status 之外 None 跳过）。"""
    from app.persistence.database import run_write_locked

    def patch(s):
        t = s.get(Turn, turn_id)
        if t is None:
            return
        for k, v in fields.items():
            if v is not None or k == "status":
                setattr(t, k, v)
        s.commit()

    await run_write_locked(patch, label=f"turn.patch.{turn_id}")


async def update_turn_status(db: AsyncSession, turn_id: int, status: str,
                             summary: str | None = None, token_usage: int | None = None,
                             completed: bool = False) -> str | None:
    """更新 turn 状态（写经 WriteEngine 单写线程，无锁单写者）。

    权威读-改-写在写线程内基于最新 DB 状态进行（get 不到返回 None）；`db` 参数
    保留为兼容（调用方仍传 async 会话），本函数不再用 db 直接写入。
    返回写入后的 status（None=未找到）。
    """
    from datetime import datetime, timezone

    from app.persistence.database import run_write_locked

    def patch(s):
        from app.persistence.models.turn import Turn
        t = s.get(Turn, turn_id)
        if t is None:
            return None
        t.status = status
        if summary is not None:
            t.summary = summary
        if token_usage is not None:
            t.token_usage = token_usage
        if completed:
            # 必须写真实时间戳：str(func.now()) 会把 SQL 表达式字面化为 "now()"，
            # 前端解析失败导致"已工作 0 秒"。
            t.completed_at = datetime.now(timezone.utc).isoformat()
        s.commit()
        return t.status

    # plan-20261103-fork：完成状态是快照边界，发布前必须经过写入屏障。
    if status == "completed":
        from app.persistence.write_behind import write_behind
        for (sid, tid), buf in list(write_behind.buckets.items()):
            if tid == turn_id:
                await buf.flush()
    return await run_write_locked(patch, label=f"turn.status.{turn_id}")
