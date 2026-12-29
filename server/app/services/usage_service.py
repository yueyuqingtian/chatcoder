"""用量流水的辅助逻辑（plan-20261021-usage-update）。

- 账号 / Key 快照：调用记录表要显示「这次调用用的哪个账号 / Key」，凭据之后可能被改名或删除，
  所以落库时把展示用的备注名与掩码 Key 一并冻结在流水里；
- 历史流水的速度估算：旧流水没有首字计时，按会话消息的时间戳估算整次请求耗时。
"""
from __future__ import annotations

import logging
from collections import defaultdict
from datetime import datetime, timezone

from sqlalchemy import and_, func, literal_column, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger(__name__)

# 速度口径（与前端脚注一致）：实测只算输出 ≥ 100 token 的请求，估算只算 ≥ 200 token 的请求
MIN_TOKENS_MEASURED = 100
MIN_TOKENS_ESTIMATED = 200


def mask_key(key: str | None) -> str:
    """Key 掩码预览（与供应商页凭据列表同一写法，不泄露完整 Key）。"""
    if not key:
        return ""
    if len(key) <= 8:
        return "••••" + key[-2:]
    return f"{key[:4]}••••{key[-4:]}"


def _is_placeholder(key: str | None) -> bool:
    """OAuth 类供应商（workbuddy / ta3 / trae / kiro）的 api_key 是 `__xxx_session__` 占位值，不是真实 Key。"""
    k = (key or "").strip()
    return not k or (k.startswith("__") and k.endswith("__"))


async def credential_snapshot(
    db: AsyncSession, credential_id: int | None, provider_row, model_row,
) -> tuple[int | None, str, str]:
    """返回 (凭据 id, 备注名 / 账号名, 掩码 Key)，供用量流水落库。失败返回空值，不影响主流程。"""
    label = ""
    key: str | None = None
    try:
        cred = None
        if credential_id is not None:
            from app.persistence.models.model_reg import ProviderCredential

            cred = await db.get(ProviderCredential, credential_id)
        if cred is not None:
            label = (cred.label or "").strip()
            key = cred.api_key
        else:
            # 没有凭据行（单 Key 供应商 / 独立模型）：回落供应商或模型自带的 Key
            key = getattr(provider_row, "api_key", None) or getattr(model_row, "api_key", None)
        if not label:
            label = (getattr(provider_row, "account_label", None) or "").strip()
    except Exception:  # noqa: BLE001 - 快照失败只丢展示信息
        logger.debug("[usage] 账号快照失败(非阻塞)", exc_info=True)
    hint = "" if _is_placeholder(key) else mask_key(key)
    return credential_id, label[:120], hint[:40]


def _to_naive_utc(dt: datetime) -> datetime:
    if dt.tzinfo is not None:
        return dt.astimezone(timezone.utc).replace(tzinfo=None)
    return dt


def _parse_ts(value) -> datetime | None:
    """messages.created_at 是字符串列（秒精度），usage_records.created_at 是 DateTime，统一成 naive UTC。"""
    if value is None:
        return None
    if isinstance(value, datetime):
        return _to_naive_utc(value)
    text_value = str(value).strip().replace("T", " ")
    # 时间戳绝大多数为 SQLite 原生秒串或 ORM 的六位小数。仅快解原来就可识别的格式。
    if (len(text_value) in (19, 26) and text_value[4] == text_value[7] == "-"
            and text_value[10] == " " and text_value[13] == text_value[16] == ":"
            and (len(text_value) == 19 or (text_value[19] == "." and text_value[20:].isdigit()))):
        try:
            return datetime.fromisoformat(text_value)
        except ValueError:
            pass
    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(text_value[:26] if "." in text_value else text_value[:19], fmt)
        except ValueError:
            continue
    return None


async def estimate_elapsed_seconds(db: AsyncSession, records: list) -> dict[int, float]:
    """按会话消息时间戳，估算历史流水每次请求的耗时（秒）。返回 {流水 id: 秒数}。

    历史流水没有首字计时。一次模型请求的起点 = 同一轮里上一条「用户消息 / 工具结果」落库的时刻，
    终点 = 本条流水落库的时刻——所以估算值把「等首字」的时间也算了进去，偏低（脚注说明），
    且时间戳只有秒精度，只对输出足够多、耗时足够长的请求有参考价值。

    起点的取法（按同一会话 + 同一轮 + 同一代理）：
    - 取比本条流水早的最近一条用户消息 / 工具结果；
    - 若同一代理上一次流水更晚，则不早于它（上一次请求结束之后才可能开始下一次）；
    - 都没有就退回上一次流水的时刻；仍没有则放弃（不估算）。
    """
    from app.persistence.models.message import Message
    from app.persistence.models.usage_record import UsageRecord

    todo = [r for r in records if r.session_id is not None and r.turn_id is not None]
    if not todo:
        return {}
    result: dict[int, float] = {}
    by_turn: dict[tuple[int, int], list] = defaultdict(list)
    for r in todo:
        by_turn[(r.session_id, r.turn_id)].append(r)

    # 使用精确的会话+轮次对，不能分别做 IN 产生跨会话的笛卡尔积。
    # 两个投影一次服务一批轮次；方言/旧表异常才缩小到单轮，维持逐轮失败隔离。
    starts_by_turn = defaultdict(list)
    usage_by_turn = defaultdict(list)

    async def collect(pairs):
        # 同一会话内折叠 turn_id，保留会话间的精确配对。分页批量请求避免 40 个重复 OR 子句。
        groups: dict[int, list[int]] = defaultdict(list)
        for sid, tid in pairs:
            groups[sid].append(tid)

        def condition(table):
            # plan-20261217-db：一场会话可有数千轮。SQLite 默认更偏向单个等号，
            # 容易逐个遍历会话全部流水；提示会话键重复率高，让它先按既有轮号索引查。
            # 保留精确会话/轮次配对，不绑定某个索引名，兼容尚未建索引的旧库。
            hint = (table is UsageRecord and isinstance(db, AsyncSession)
                    and db.get_bind().dialect.name == "sqlite")

            def matches(sid):
                same = table.session_id == sid
                # likely() 等价于 0.9375，没有轮号索引的旧库会退化为全表扫描。
                # 每批至多 40 个会话：千分之一的常量仅提示选路，缺索引仍可使用会话键。
                return func.likelihood(same, literal_column("0.001")) if hint else same

            return or_(*(and_(matches(sid), table.turn_id.in_(tids))
                         for sid, tids in groups.items()))

        try:
            msg_rows = (await db.execute(
                select(Message.session_id, Message.turn_id, Message.sender_type, Message.sender_id,
                       Message.created_at)
                .where(condition(Message), or_(
                    Message.msg_type == "tool_result",
                    and_(Message.msg_type == "text", Message.sender_type == "user"),
                ))
            )).all()
            turn_usage = (await db.execute(
                select(UsageRecord.session_id, UsageRecord.turn_id, UsageRecord.id,
                       UsageRecord.agent_id, UsageRecord.created_at)
                .where(condition(UsageRecord)).order_by(UsageRecord.id)
            )).all()
        except Exception:  # noqa: BLE001
            if len(pairs) > 1:
                for pair in pairs:
                    await collect([pair])
            else:
                logger.debug("[usage] 估算耗时查询失败(非阻塞)", exc_info=True)
            return
        for sid, tid, stype, sender_id, created in msg_rows:
            ts = _parse_ts(created)
            if ts is not None:
                starts_by_turn[(sid, tid)].append((ts, sender_id if stype != "user" else None))
        for sid, tid, uid, aid, created in turn_usage:
            usage_by_turn[(sid, tid)].append((uid, aid, _parse_ts(created)))

    pairs = list(by_turn)
    for offset in range(0, len(pairs), 40):
        await collect(pairs[offset:offset + 40])
    for pair, recs in by_turn.items():
        _estimate_turn(result, recs, starts_by_turn[pair], usage_by_turn[pair])
    return result


def _estimate_turn(result, records, starts, history):
    """每轮索引只构造一次；历史按 id 而非时间选择同一代理的上次流水。"""
    from bisect import bisect_left

    previous = defaultdict(list)
    for uid, agent, stamp in history:
        if stamp is not None:
            previous[agent].append((uid, stamp))
    # 用户消息和没有 sender_id 的工具结果对每个代理可见；无代理标记的流水可见全部。
    by_owner = defaultdict(list)
    for stamp, owner in starts:
        by_owner[owner].append(stamp)
    for times in by_owner.values():
        times.sort()
    all_times = None

    for row in records:
        end = _parse_ts(row.created_at)
        if end is None:
            continue
        seq = previous.get(row.agent_id, ())
        i = bisect_left(seq, (row.id,))
        start = seq[i - 1][1] if i else None
        if row.agent_id is None:
            if all_times is None:
                all_times = sorted(stamp for stamp, _ in starts)
            groups = (all_times,)
        else:
            groups = (by_owner.get(None, ()), by_owner.get(row.agent_id, ()))
        for times in groups:
            j = bisect_left(times, end)
            if j and (start is None or times[j - 1] > start):
                start = times[j - 1]
        if start is not None and start < end:
            result[row.id] = (end - start).total_seconds()


def compute_speed(completion_tokens: int, seconds: float | None, *, estimated: bool) -> float | None:
    """输出速度（token/s）。不满足口径（输出太少 / 没有耗时）返回 None。"""
    floor = MIN_TOKENS_ESTIMATED if estimated else MIN_TOKENS_MEASURED
    if not seconds or seconds <= 0 or (completion_tokens or 0) < floor:
        return None
    return round(completion_tokens / seconds, 1)
