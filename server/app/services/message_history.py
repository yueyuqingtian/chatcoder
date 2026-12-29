"""完整历史兼容入口：只投影响应字段，不用全量 ORM；不缓存正文，不改变分页规则。"""
from io import BytesIO
from itertools import islice
from json import loads

from anyio import CapacityLimiter
from pydantic import TypeAdapter
from sqlalchemy import Text, select, type_coerce
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from app.gateway.schemas import MessageOut
from app.persistence.models.message import Message
from app.services.message_service import attachment_root, enrich_content_abs_path

# 与窗口接口分离：限制同时持有大型响应的请求数；排队时尚未签出数据库连接。
_FULL = CapacityLimiter(2)
_THREAD = CapacityLimiter(2)
_BATCH = TypeAdapter(list[MessageOut])
_CHUNK = 128


async def _rows(db: AsyncSession, session_id: int, thread_id: int | None):
    # SQLite 按 JSON 文本存储，让解码、附件补全、校验和序列化在同一工作线程内完成。
    raw = db.get_bind().dialect.name == "sqlite"
    content = type_coerce(Message.content, Text()) if raw else Message.content
    stmt = (
        select(
            Message.id, Message.session_id, Message.turn_id, Message.thread_id,
            Message.sender_type, Message.sender_id, Message.msg_type, content,
            Message.token_usage, Message.created_at,
        )
        .where(
            Message.session_id == session_id,
            Message.thread_id == thread_id,
            Message.deleted.is_(False),
        )
        .order_by(Message.id.asc())
    )
    return (await db.execute(stmt)).all(), raw


def project_messages(rows, raw):
    root = None
    checked = False
    for mid, sid, tid, thread, sender, sender_id, kind, content, tokens, created in rows:
        if raw:
            content = loads(content)
        if isinstance(content, dict) and isinstance(content.get("attachments"), list):
            if not checked:
                root = attachment_root()
                checked = True
            if root is not None:
                content = enrich_content_abs_path(content, uploads_root=root)
        # 保留原 MessageOut 类型校验，包括 int、任意嵌套 JSON 及显式空值。
        yield MessageOut(
            id=mid, session_id=sid, turn_id=tid, thread_id=thread,
            sender_type=sender, sender_id=sender_id, msg_type=kind,
            content=content, token_usage=tokens, created_at=str(created) if created else None,
        )


def _serialize(rows, raw):
    # 每批完成立即放弃已解码的正文和 Pydantic 对象，不同时持有两千个嵌套模型。
    records = project_messages(rows, raw)
    stream = BytesIO()
    stream.write(b"[")
    first = True
    while batch := list(islice(records, _CHUNK)):
        if not first:
            stream.write(b",")
        first = False
        data = _BATCH.dump_json(batch, by_alias=True)
        stream.write(memoryview(data)[1:-1])
        del batch
    stream.write(b"]")
    return stream.getvalue()


async def response_bytes(db: AsyncSession, session_id: int, thread_id: int | None) -> bytes:
    async with (_FULL if thread_id is None else _THREAD):
        rows, raw = await _rows(db, session_id, thread_id)
        # 短线程不必排队等待批量历史工作线程；超出预算的一条大输出仍交给独立线程。
        if raw and len(rows) <= 64 and sum(len(row[7]) for row in rows) <= 64 * 1024:
            return _serialize(rows, raw)
        # HTTP 路由独占本次查询的 session，数据已全读出；组装期间不占用连接。
        await db.close()
        return await run_in_threadpool(_serialize, rows, raw)


async def items(db: AsyncSession, session_id: int, thread_id: int | None) -> list[MessageOut]:
    rows, raw = await _rows(db, session_id, thread_id)
    return list(project_messages(rows, raw))
