"""plan-20261101-performance：按游标读取展示窗口，查询不随历史正文体量扩张。"""
import re
import time
from functools import lru_cache
from itertools import chain
from json import loads

from sqlalchemy import Integer, LargeBinary, Text, bindparam, cast, func, select, type_coerce
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from starlette.concurrency import run_in_threadpool

from app.persistence.models.message import Message, Session
from app.services.message_history import project_messages

_REF_LINE_RE = re.compile(r"^(引用文件|引用文件夹|引用会话|使用技能|使用连接器|使用插件|使用微应用)：")
_OUTLINE_TEXT_MAX = 200

stats = {"queries": 0, "last_query_ms": 0.0, "last_rows": 0}
WINDOW_BYTES = 1024 * 1024


def scope(session_id: int, thread_id: int | None):
    return (Message.session_id == session_id, Message.thread_id == thread_id,
            Message.deleted.is_(False))


_FIELDS = (Message.id, Message.session_id, Message.turn_id, Message.thread_id,
           Message.sender_type, Message.sender_id, Message.msg_type, Message.content,
           Message.token_usage, Message.created_at)


def _storage(dialect) -> str:
    if dialect.name == "postgresql":
        return "postgresql"
    if dialect.name == "sqlite" and (dialect.server_version_info or ()) >= (3, 43, 0):
        return "sqlite"
    return "blob"


def _content_size(dialect):
    return _size_expr(_storage(dialect))


def _size_expr(storage: str):
    if storage == "sqlite":
        return func.octet_length(Message.content)
    if storage == "postgresql":
        return func.octet_length(cast(Message.content, Text))
    return func.length(cast(Message.content, LargeBinary))


@lru_cache(maxsize=32)
def _window_query(storage: str, threaded: bool, mode: str, with_metadata: bool):
    """只缓存有限查询形状；所有请求参数独立绑定，不持有会话、游标或消息。"""
    sid = bindparam("window_sid", type_=Message.session_id.type)
    thread = bindparam("window_tid", type_=Message.thread_id.type) if threaded else None
    base = select(*_FIELDS).where(*scope(sid, thread))
    metadata = _page_metadata(sid, base) if with_metadata else ()
    cursor = bindparam("window_cursor", type_=Message.id.type)
    if mode == "before":
        base = base.where(Message.id < cursor)
    elif mode == "after":
        base = base.where(Message.id > cursor)
    elif mode == "right":
        base = base.where(Message.id >= cursor)
    elif mode != "tail":
        raise ValueError("未知窗口方向")

    # SQLite 3.43+ 仅访问列大小，旧库保留 BLOB 字节长度。先限制候选，再计算累计预算。
    size = _size_expr(storage)
    ascending = mode in ("after", "right")
    order = Message.id.asc() if ascending else Message.id.desc()
    candidates = (base.with_only_columns(Message.id, (size + 384).label("cost"))
                  .order_by(order).limit(bindparam("window_limit", type_=Integer)).cte("candidates"))
    ranking = candidates.c.id.asc() if ascending else candidates.c.id.desc()
    counted = select(
        candidates.c.id,
        func.row_number().over(order_by=ranking).label("position"),
        func.sum(candidates.c.cost).over(order_by=ranking).label("used"),
    ).cte("counted")
    budget = bindparam("window_budget", type_=Integer)
    # 单条超预算也返回这一条，保证游标可前进；只读入选正文。
    return (select(*_FIELDS, *metadata)
            .join(counted, counted.c.id == Message.id)
            .where((counted.c.position == 1) | (counted.c.used <= budget))
            .order_by(Message.id.asc()))


async def _take(db: AsyncSession, session_id, thread_id, mode, cursor, limit,
                budget=WINDOW_BYTES, with_metadata=True):
    if not limit:
        return []
    stmt = _window_query(_storage(db.get_bind().dialect), thread_id is not None, mode, with_metadata)
    params = {"window_sid": session_id, "window_limit": limit, "window_budget": budget}
    if thread_id is not None:
        params["window_tid"] = thread_id
    if cursor is not None:
        params["window_cursor"] = cursor
    return (await db.execute(stmt, params)).all()


def _page_metadata(session_id: int, base):
    # 非相关标量子查询与正文同读；使用有序索引的两端，不对历史做 COUNT。
    ids = base.with_only_columns(Message.id).correlate(None)
    revision = select(Session.message_revision).where(Session.id == session_id)
    return (
        revision.scalar_subquery(),
        ids.order_by(Message.id.asc()).limit(1).scalar_subquery(),
        ids.order_by(Message.id.desc()).limit(1).scalar_subquery(),
        # 只探测最早的系统消息，常见的纯对话窗口无需额外查询轮次标记。
        ids.where(Message.sender_type == "system").order_by(Message.id).limit(1).scalar_subquery(),
    )


async def _context(db: AsyncSession, base, rows, turn_ids, lower, system_before):
    # 工具跨页只补齐当前页缺少的调用。上下文不改变正文和翻页边界。
    calls = {str((m.content or {}).get("call_key")) for m in rows if m.msg_type == "tool_call"}
    results = [m for m in rows if m.msg_type == "tool_result"]
    missing = {str((m.content or {}).get("call_key")) for m in results} - calls - {"None", ""}
    context = []
    if missing:
        query = (base.where(
            Message.msg_type == "tool_call", Message.turn_id.in_({m.turn_id for m in results}),
            Message.content["call_key"].as_string().in_(missing),
        ).order_by(Message.id.asc()).limit(200))
        context.extend((await db.execute(query)).all())
    if system_before and turn_ids:
        # 只有被窗口截掉的轮首系统消息可能作为续跑边界；不再重取当前页的系统正文。
        if len(turn_ids) == 1:
            # 长轮次无需分组遍历成千上万条消息，命中第一条即结束。
            first_ids = (base.with_only_columns(Message.id)
                         .where(Message.turn_id == turn_ids[0], Message.id < lower)
                         .order_by(Message.id.asc()).limit(1))
            query = base.where(Message.id.in_(first_ids), Message.sender_type == "system")
        else:
            # 多轮页面从大纲索引反查窗口前的系统消息，只选择对应轮次的首条。
            # 不对整个会话早于游标的正文分组，也不将无关的历史消息带入 Python。
            prior = aliased(Message)
            earlier = select(1).select_from(prior).where(
                prior.session_id == Message.session_id,
                prior.thread_id.is_not_distinct_from(Message.thread_id),
                prior.turn_id == Message.turn_id,
                prior.deleted.is_(False),
                prior.id < Message.id,
            ).exists()
            query = base.where(
                Message.sender_type == "system", Message.turn_id.in_(turn_ids),
                Message.id < lower, ~earlier,
            )
        query = query.order_by(Message.id.asc())
        known = {m.id for m in context}
        context.extend(m for m in (await db.execute(query)).all() if m.id not in known)
    return context


async def page(db: AsyncSession, session_id: int, thread_id: int | None = None,
               before_id: int | None = None, after_id: int | None = None,
               around_id: int | None = None, limit: int = 100) -> dict:
    if sum(value is not None for value in (before_id, after_id, around_id)) > 1:
        raise ValueError("before_id、after_id、around_id 只能提供一个")
    limit = max(1, min(200, limit))
    started = time.monotonic()
    base = select(*_FIELDS).where(*scope(session_id, thread_id))
    if around_id is not None:
        left = await _take(db, session_id, thread_id, "before", around_id, limit // 2,
                           budget=WINDOW_BYTES // 2)
        right = await _take(db, session_id, thread_id, "right", around_id, limit - len(left),
                            budget=WINDOW_BYTES // 2, with_metadata=not left)
        rows = left + right
    elif after_id is not None:
        rows = await _take(db, session_id, thread_id, "after", after_id, limit)
    else:
        mode = "before" if before_id is not None else "tail"
        rows = await _take(db, session_id, thread_id, mode, before_id, limit)
    # 空页没有行可附带游标元数据，仍须区分空会话与不存在的会话。
    if rows:
        revision, first, last, first_system = rows[0][len(_FIELDS):]
    else:
        metadata = _page_metadata(session_id, base)
        revision, first, last, first_system = (await db.execute(select(*metadata))).one()
    if revision is None:
        raise LookupError("会话不存在")
    lower = rows[0].id if rows else before_id
    upper = rows[-1].id if rows else after_id
    older = bool(lower and first is not None and first < lower)
    newer = bool(upper and last is not None and last > upper)
    turn_ids = list(dict.fromkeys(m.turn_id for m in rows if m.turn_id is not None))
    system_before = older and first_system is not None and first_system < lower
    context = await _context(db, base, rows, turn_ids, lower, system_before)
    query_ms = (time.monotonic() - started) * 1000
    # 一个请求共享一次附件目录解析。MessageOut 字段校验、序列化和顺序与完整历史保持一致。
    projection = (row[:len(_FIELDS)] for row in rows)
    data = [m.model_dump() for m in project_messages(chain(projection, context), raw=False)]
    result = {"items": data[:len(rows)], "context": data[len(rows):],
              "before_id": lower, "after_id": upper, "has_before": older, "has_after": newer,
              "revision": revision, "boundary_turn_ids": turn_ids}
    stats.update(queries=stats["queries"] + 1, last_query_ms=round(query_ms, 2), last_rows=len(rows),
                 last_convert_ms=round((time.monotonic() - started) * 1000 - query_ms, 2))
    return result


async def search(db: AsyncSession, session_id: int, query: str, thread_id: int | None = None,
                 before_id: int | None = None, limit: int = 100) -> dict:
    # 只投影摘要字段，搜索结果不把大工具输出重新传给客户端。
    text = func.coalesce(Message.content["text"].as_string(),
                         Message.content["output"].as_string(), "")
    escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    stmt = select(Message.id, Message.turn_id, text.label("text")).where(
        *scope(session_id, thread_id), text.ilike(f"%{escaped}%", escape="\\"))
    if before_id is not None:
        stmt = stmt.where(Message.id < before_id)
    rows = (await db.execute(stmt.order_by(Message.id.desc()).limit(min(200, limit) + 1))).all()
    return {"items": [{"id": row.id, "turn_id": row.turn_id,
                        "snippet": row.text[max(0, row.text.lower().find(query.lower()) - 50):][:240]}
                       for row in rows[:limit]], "has_more": len(rows) > limit,
            "before_id": rows[min(limit, len(rows)) - 1].id if rows else None}


def _strip_ref_lines(text: str, has_refs: bool) -> str:
    """剥离发送时追加的引用文本行，避免长文本截断后前缀污染定位浮窗摘要（plan-20261121-jumpdots-v2）。"""
    if not has_refs or not text:
        return text.strip()
    lines = [ln for ln in text.split("\n") if not _REF_LINE_RE.match(ln.strip())]
    return "\n".join(lines).strip()


def _compact_attachments(raw: object) -> list[dict]:
    if not isinstance(raw, list):
        return []
    out: list[dict] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "")
        filename = str(item.get("filename") or "")
        if not url and not filename:
            continue
        out.append({
            "file_id": str(item.get("file_id") or ""),
            "filename": filename,
            "url": url,
            "size": int(item.get("size") or 0),
            "mime_type": str(item.get("mime_type") or ""),
            "type": str(item.get("type") or ""),
        })
    return out


def _compact_refs(raw: object) -> list[dict]:
    if not isinstance(raw, list):
        return []
    out: list[dict] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        kind = item.get("kind")
        value = item.get("value")
        if not isinstance(kind, str) or not isinstance(value, str):
            continue
        entry: dict = {
            "kind": kind,
            "value": value,
            "label": str(item.get("label") or value),
        }
        if isinstance(item.get("project_label"), str) and item["project_label"]:
            entry["project_label"] = item["project_label"]
        out.append(entry)
    return out


def _outline_data(rows, revision, raw):
    # 只读会话使用原始 JSON；一条提示词转换后即可丢弃其余载荷，不保留整个会话的嵌套对象。
    items: list[dict] = []
    for mid, turn_id, value, created_at, _ in rows:
        value = loads(value) if raw and value is not None else value
        content = value if isinstance(value, dict) else {}
        if (content.get("subagent_wakeup") is True
                or content.get("workflow_wakeup") is True
                or content.get("goal_continuation") is True):
            continue
        refs = _compact_refs(content.get("refs"))
        attachments = _compact_attachments(content.get("attachments"))
        clean_text = _strip_ref_lines(str(content.get("text") or ""), bool(refs))
        if len(clean_text) > _OUTLINE_TEXT_MAX:
            clean_text = clean_text[:_OUTLINE_TEXT_MAX] + "…"
        items.append({
            "message_id": mid,
            "turn_id": turn_id,
            "created_at": str(created_at) if created_at else None,
            "text": clean_text,
            "attachments": attachments,
            "refs": refs,
        })
    return {"items": items, "revision": revision}


async def outline(db: AsyncSession, session_id: int, thread_id: int | None = None, *, render=None):
    """合成用户提问大纲。HTTP 只读请求归还连接后再格式化；直接调用者持有自己的事务。"""
    revision = select(Session.message_revision).where(Session.id == session_id)
    raw = db.get_bind().dialect.name == "sqlite"
    columns = Message.__table__.c if raw and not db.autoflush else Message
    content = type_coerce(columns.content, Text()) if raw else columns.content
    query = select(
        columns.id, columns.turn_id, content, columns.created_at, revision.scalar_subquery()
    ).where(
        columns.session_id == session_id,
        columns.thread_id == thread_id,
        columns.deleted.is_(False),
        columns.sender_type == "user",
    ).order_by(columns.id.asc())
    rows = (await db.execute(query)).all()
    version = rows[0][-1] if rows else (await db.execute(revision)).scalar_one_or_none()
    if version is None:
        raise LookupError("会话不存在")
    if render is not None:
        await db.close()

    def build():
        data = _outline_data(rows, version, raw)
        return data if render is None else render(data)

    if len(rows) <= 64 and raw and sum(len(r[2] or "") for r in rows) <= 64 * 1024:
        return build()
    return await run_in_threadpool(build)
