"""只用于面板 GET。执行回滚、检查点恢复和事务内读取保持原完整模型。"""
import asyncio
import json
from functools import lru_cache

import orjson
from pydantic import ValidationError
from sqlalchemy import Text, bindparam, select, type_coerce

from app.gateway.schemas import TurnSnapshotOut
from app.persistence.models.rollback import TurnSnapshot
from app.services import rollback_service


def _view_rows(rows):
    views = []
    for row in rows:
        item = dict(row)
        for key in ("file_list", "new_files"):
            if item[key] is not None:
                try:
                    item[key] = orjson.loads(item[key])
                except orjson.JSONDecodeError:
                    # 旧 SQLite 数据中可能有标准库支持而严格 JSON 不支持的写法。
                    item[key] = json.loads(item[key])
        try:
            # 仍由同一个响应模型筛选 v26 以前的字符串和新版 path，不泄露内部检查点字段。
            views.append(TurnSnapshotOut.model_validate(item))
        except ValidationError:
            # 坏数据交原 FastAPI 响应校验处理，不跳过、不改写。
            views.append(item)
    return views


@lru_cache(maxsize=2)
def _statement(one):
    # 仅缓存两个语句形状，不保存会话、查询值或结果。
    snap = TurnSnapshot
    target = snap.turn_id if one else snap.session_id
    # SQLite 用原始 JSON 文本跨线程，不带入 Session/ORM；其余方言走原路径。
    stmt = select(
        snap.id, snap.session_id, snap.turn_id, snap.user_message_id, snap.git_head,
        type_coerce(snap.file_list, Text).label("file_list"),
        type_coerce(snap.new_files, Text).label("new_files"),
        snap.rolled_back, snap.created_at,
    ).where(target == bindparam("view_id", type_=target.type))
    return stmt.limit(1) if one else stmt.order_by(snap.id.desc())


async def _read_views(db, key, *, one):
    try:
        rows = (await db.execute(_statement(one), {"view_id": key})).mappings().all()
    finally:
        await db.close()
    if len(rows) > 64 or sum(len(r["file_list"] or "") + len(r["new_files"] or "") for r in rows) > 65536:
        return await asyncio.to_thread(_view_rows, rows)
    return _view_rows(rows)


async def snapshot_for_panel(db, turn_id):
    if db.in_transaction() or db.get_bind().dialect.name != "sqlite":
        return await rollback_service._snapshot_for_turn(db, turn_id)
    rows = await _read_views(db, turn_id, one=True)
    return rows[0] if rows else None


async def list_for_panel(db, session_id):
    if db.in_transaction() or db.get_bind().dialect.name != "sqlite":
        return await rollback_service.list_snapshots(db, session_id)
    return await _read_views(db, session_id, one=False)
