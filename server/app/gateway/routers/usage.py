"""使用统计（plan-152-704：全软件 token 用量，支持自定义时间区间 + 供应商分组）。

plan-20261021-usage-update：新增 /usage/records —— 按调用逐条列出（时间 / 供应商 / 账号 / 模型 /
token / 首字 / 耗时 / 速度），分页，口径与 /usage/stats 的区间、供应商筛选一致。
"""
import asyncio
import math
import time
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, Depends, Query
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.persistence.database import get_db
from app.services import usage_rollup, usage_service

router = APIRouter(prefix="/usage", tags=["usage"])


def _local_date_str(dt: datetime) -> str:
    """把 UTC 时间转成本地日期字符串（YYYY-MM-DD）。created_at 存的是 UTC。"""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone().date().isoformat()


def _local_hour(dt: datetime) -> int:
    """UTC 时间 → 本地小时（0~23），单日区间按小时汇总用。"""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone().hour


def _local_midnight_utc_naive(d: date) -> datetime:
    """本地某日 00:00 对应的 UTC 时刻（naive，便于与 created_at 列比较）。"""
    local_dt = datetime(d.year, d.month, d.day).astimezone()  # naive 按本地解释
    return local_dt.astimezone(timezone.utc).replace(tzinfo=None)


def _resolve_range(start: str | None, end: str | None, days: int) -> tuple[date, date, date, datetime, datetime]:
    """把 start/end/days 解析成本地日期闭区间，返回 (start_d, end_d, today, t_start, t_end[右开 UTC])。"""
    today = datetime.now().astimezone().date()
    if start:
        start_d = date.fromisoformat(start)
        end_d = date.fromisoformat(end) if end else today
        if end_d < start_d:
            start_d, end_d = end_d, start_d
    else:
        end_d = today
        start_d = today - timedelta(days=max(1, days or 30) - 1)
    return (start_d, end_d, today,
            _local_midnight_utc_naive(start_d),
            _local_midnight_utc_naive(end_d + timedelta(days=1)))


_EPOCH = datetime(1970, 1, 1)


def _local_bucket(created: datetime) -> tuple[str, int]:
    # 数据库常规值是 UTC naive。先取整秒再调用操作系统的本地时区规则，
    # 保留微秒边界，避免 SQLite 日期函数在午夜前进行毫秒四舍五入。
    if created.tzinfo is None:
        distance = created - _EPOCH
        try:
            local = time.localtime(distance.days * 86400 + distance.seconds)
            return f"{local.tm_year:04d}-{local.tm_mon:02d}-{local.tm_mday:02d}", local.tm_hour
        except (ValueError, OverflowError, OSError):
            pass
    stamp = created if created.tzinfo else created.replace(tzinfo=timezone.utc)
    try:
        local_dt = stamp.astimezone()
    except (ValueError, OverflowError, OSError):
        # Windows CRT 和 astimezone() 均不支持部分负时间戳。仅该异常路径请求本地历法。
        import sys
        if sys.platform != "win32":
            raise
        local_dt = usage_rollup.windows_local(stamp)
    return local_dt.date().isoformat(), local_dt.hour


def _activity_batch(batch) -> dict[str, int]:
    result: dict[str, int] = defaultdict(int)
    for created, prompt, completion in batch:
        result[_local_bucket(created)[0]] += (prompt or 0) + (completion or 0)
    return result


async def _activity_only(db: AsyncSession, provider: str | None, t_start: datetime) -> dict:
    """plan-20261216-native-qa：首页只需全历史本地日总量，不读取计费、模型和速度。"""
    from app.persistence.models.usage_record import UsageRecord

    want = (provider or "").strip()
    condition = _provider_condition(want) if want else None
    reduced = await usage_rollup.activity(db, condition, _local_bucket, t_start)
    if reduced is not None:
        return {"daily_all": [{"date": d, "tokens": n} for d, n in sorted(reduced.items())]}
    stmt = select(UsageRecord.created_at, UsageRecord.prompt_tokens, UsageRecord.completion_tokens)
    if condition is not None:
        stmt = stmt.where(condition)
    result: dict[str, int] = defaultdict(int)
    rows = await db.stream(stmt)
    try:
        async for batch in rows.partitions(2048):
            # 保留 UTC 小数秒和历史时区标记；不以 SQLite 毫秒四舍五入跨越本地零点。
            for key, count in (await asyncio.to_thread(_activity_batch, batch)).items():
                result[key] += count
    finally:
        await rows.close()
    return {"daily_all": [{"date": d, "tokens": n} for d, n in sorted(result.items())]}


@router.get("/stats")
async def usage_stats(
    start: str | None = Query(default=None, description="自定义起始日期 YYYY-MM-DD"),
    end: str | None = Query(default=None, description="自定义截止日期 YYYY-MM-DD"),
    days: int = Query(default=30, description="预设区间天数（无自定义日期时生效）"),
    # plan-308-1542 需求6：按供应商筛选。用普通默认值（而非 Query(default=None)）——
    # 这样单测直接调用本函数时不会拿到 Query 对象，FastAPI 侧行为不变。
    provider: str | None = None,
    db: AsyncSession = Depends(get_db),
    view: str | None = None,
):
    """全软件 token 用量统计。

    - start/end 提供时作为自定义本地日期区间；否则用 days（默认 30 天）。
    - 按模型分组（model_id 优先，缺省回退 model_name），并回填历史流水的供应商名。
    - 返回：总量、按模型分布、区间逐日聚合、区间逐日×模型、全历史逐日聚合（热力图/连续天数）、峰值与连续天数。
    """
    from app.persistence.models.model_reg import Model, Provider
    from app.persistence.models.usage_record import UsageRecord

    # ── 时间区间（本地日期，闭区间）──
    start_d, end_d, today, t_start, t_end = _resolve_range(start, end, days)

    if view == "activity":
        return await _activity_only(db, provider, t_start)

    # plan-20261118-runtime-question-cache：同一次投影服务区间统计和全量热力图，避免全量 ORM 和重复读库。
    name = func.coalesce(func.nullif(UsageRecord.model_name, ""), Model.name, "")
    provider_name = func.coalesce(func.nullif(UsageRecord.provider_name, ""), Provider.name, "")
    stmt = select(
        UsageRecord.id, UsageRecord.created_at, UsageRecord.model_id, name, provider_name,
        UsageRecord.prompt_tokens, UsageRecord.completion_tokens, UsageRecord.reasoning_tokens,
        UsageRecord.cached_tokens,
    ).outerjoin(Model, Model.id == UsageRecord.model_id).outerjoin(Provider, Provider.id == Model.provider_id)
    want = (provider or "").strip()
    all_providers: set[str] = set()
    total = {"prompt": 0, "completion": 0, "reasoning": 0, "cached": 0}
    calls = 0
    by_model: dict[str, dict] = {}
    daily_map: dict[str, list[int]] = defaultdict(lambda: [0, 0])
    daily_by_model: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    single_day = start_d == end_d
    hourly_map: dict[int, list[int]] = defaultdict(lambda: [0, 0])
    hourly_by_model: dict[str, dict[int, int]] = defaultdict(lambda: defaultdict(int))
    all_map: dict[str, int] = defaultdict(int)
    info: dict[str, dict] = {}
    latest: dict[str, tuple[datetime, int]] = {}

    def consume(batch, rolled=False):
        nonlocal calls
        for row in batch:
            if rolled:
                rid, dt, mid, mname, pname, p, c, reason, cached, n, bucket = row
            else:
                rid, dt, mid, mname, pname, p, c, reason, cached = row
                n = 1
            comparable = dt.replace(tzinfo=None) if dt.tzinfo else dt
            in_range = t_start <= comparable < t_end
            if in_range and pname:
                all_providers.add(pname)
            if want and pname != want:
                continue
            # plan-20261217-db：分桶校验已取得最后一笔的本地日/时，无须再次调用系统历法。
            d, hour = bucket if rolled else _local_bucket(dt)
            p, c, reason, cached = p or 0, c or 0, reason or 0, cached or 0
            tokens = p + c
            all_map[d] += tokens
            if not in_range:
                continue
            calls += n
            total["prompt"] += p
            total["completion"] += c
            total["reasoning"] += reason
            total["cached"] += cached
            key = str(mid) if mid is not None else f"name::{mname or '未知模型'}"
            slot = by_model.get(key)
            if slot is None:
                slot = by_model[key] = dict.fromkeys((*total, "calls"), 0)
            slot["prompt"] += p
            slot["completion"] += c
            slot["reasoning"] += reason
            slot["cached"] += cached
            slot["calls"] += n
            if key not in latest or (comparable, rid) >= latest[key]:
                latest[key] = (comparable, rid)
                shown_name = mname or ("未知模型" if mid is None else "")
                display = f"{pname}/{shown_name}" if pname else (shown_name or "未知模型")
                info[key] = {"model": shown_name, "provider_name": pname, "display_name": display}
            daily_map[d][0] += tokens
            daily_map[d][1] += n
            daily_by_model[key][d] += tokens
            if single_day:
                h = hour
                hourly_map[h][0] += tokens
                hourly_map[h][1] += n
                hourly_by_model[key][h] += tokens

    reduced = await usage_rollup.stats(db, name, provider_name, _local_bucket, t_start, t_end, single_day)
    if reduced is not None:
        await asyncio.to_thread(consume, reduced, True)
    else:
        rows = await db.stream(stmt)
        try:
            async for batch in rows.partitions(2048):
                # 按游标原顺序串行累加，保留相同 token 总量下的展示顺序；不占用事件循环。
                await asyncio.to_thread(consume, batch)
        finally:
            await rows.close()

    by_model_out = [
        {"key": k, **info[k], **v, "total": v["prompt"] + v["completion"]}
        for k, v in sorted(by_model.items(), key=lambda kv: -(kv[1]["prompt"] + kv[1]["completion"]))
    ]
    daily_out = [{"date": d, "tokens": v[0], "calls": v[1]} for d, v in sorted(daily_map.items())]
    daily_by_model_out = [
        {"date": d, "key": k, "display_name": info[k]["display_name"], "tokens": t}
        for k, m in sorted(daily_by_model.items())
        for d, t in sorted(m.items())
        if t > 0
    ]
    # 单日区间才给小时数据（多日区间为空列表，载荷不变大）；24 小时补齐，前端不必再补空档
    hourly_out = (
        [{"hour": h, "tokens": hourly_map[h][0], "calls": hourly_map[h][1]} for h in range(24)]
        if single_day else []
    )
    hourly_by_model_out = [
        {"hour": h, "key": k, "display_name": info[k]["display_name"], "tokens": t}
        for k, m in sorted(hourly_by_model.items())
        for h, t in sorted(m.items())
        if t > 0
    ]

    daily_all = [{"date": d, "tokens": t} for d, t in sorted(all_map.items())]
    peak_tokens = max((v["tokens"] for v in daily_all), default=0)

    active_dates = sorted({v["date"] for v in daily_all if v["tokens"] > 0})
    longest, cur, prev = 0, 0, None
    for d in active_dates:
        cur = cur + 1 if prev and (date.fromisoformat(d) - prev).days == 1 else 1
        longest = max(longest, cur)
        prev = date.fromisoformat(d)
    dset = set(active_dates)
    today_iso = today.isoformat()
    cursor = today if today_iso in dset else today - timedelta(days=1)
    streak_current = 0
    while cursor.isoformat() in dset:
        streak_current += 1
        cursor -= timedelta(days=1)

    perf_conds = [UsageRecord.created_at >= t_start, UsageRecord.created_at < t_end]
    if want:
        perf_conds.append(_provider_condition(want))
    _, perf = await _summary_and_count(db, perf_conds)

    return {
        "total": {**total, "total": total["prompt"] + total["completion"], "calls": calls},
        "by_model": by_model_out,
        "daily": daily_out,
        "daily_by_model": daily_by_model_out,
        # plan-20261022-release-ci：区间起止（本地日期，闭区间）——趋势图据此补齐没有用量的日子，
        # 此前只画有数据的日期，30 天里用了 5 天就画成 5 个等距点，看不出中间的空档
        "range": {"start": start_d.isoformat(), "end": end_d.isoformat()},
        "hourly": hourly_out,
        "hourly_by_model": hourly_by_model_out,
        "daily_all": daily_all,
        "peak_tokens": peak_tokens,
        "streak_current": streak_current,
        "streak_longest": longest,
        # plan-308-1542 需求6：供应商筛选 + 可选列表
        "providers": sorted(all_providers),
        "provider": want or None,
        # plan-20261021-usage-update：平均首字 / 平均速度（与调用记录表同口径）
        "perf": perf,
    }


# ── plan-20261021-usage-update：调用记录（分页） ──

PAGE_SIZE_DEFAULT = 20
PAGE_SIZE_MAX = 100


def _provider_condition(want: str):
    """供应商筛选条件（SQL 侧）：优先用流水自带的 provider_name，历史流水回落 model_id → 模型 → 供应商。"""
    from app.persistence.models.model_reg import Model, Provider
    from app.persistence.models.usage_record import UsageRecord

    legacy_model_ids = (
        select(Model.id).join(Provider, Provider.id == Model.provider_id).where(Provider.name == want).correlate(None)
    )
    return or_(
        UsageRecord.provider_name == want,
        and_(
            or_(UsageRecord.provider_name.is_(None), UsageRecord.provider_name == ""),
            UsageRecord.model_id.in_(legacy_model_ids),
        ),
    )


async def _summary_and_count(db: AsyncSession, conds: list) -> tuple[int, dict]:
    """区间内的平均首字 / 平均速度（调用记录表与统计总览共用同一口径）。

    - 平均首字：所有有实测首字计时的记录；
    - 平均速度：输出 ≥ 100 token 且有生成耗时的实测记录，按 token 加权（总输出 ÷ 总生成耗时）。
    """
    from app.persistence.models.usage_record import UsageRecord

    measured = and_(UsageRecord.first_token_ms.is_not(None), UsageRecord.gen_ms > 0,
                    UsageRecord.completion_tokens >= usage_service.MIN_TOKENS_MEASURED)
    count, ttft_avg, speed_calls, speed_tokens, speed_ms = (await db.execute(
        select(
            func.count(),
            func.avg(UsageRecord.first_token_ms),
            func.count(case((measured, 1))),
            func.sum(case((measured, UsageRecord.completion_tokens))),
            func.sum(case((measured, UsageRecord.gen_ms))),
        ).where(*conds)
    )).one()
    speed_tokens, speed_ms = int(speed_tokens or 0), int(speed_ms or 0)
    avg_speed = round(speed_tokens / (speed_ms / 1000), 1) if speed_calls and speed_ms > 0 else None
    return int(count), {
        "avg_first_token_ms": int(ttft_avg) if ttft_avg is not None else None,
        "avg_speed": avg_speed,
        "speed_calls": speed_calls,
    }


def _iso_utc(dt: datetime | None) -> str | None:
    """库里的 created_at 是 UTC naive，带 Z 返回，前端按本地时区格式化。"""
    if dt is None:
        return None
    if dt.tzinfo is not None:
        dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
    return dt.replace(microsecond=0).isoformat() + "Z"


@router.get("/records")
async def usage_records(
    start: str | None = Query(default=None, description="自定义起始日期 YYYY-MM-DD"),
    end: str | None = Query(default=None, description="自定义截止日期 YYYY-MM-DD"),
    days: int = Query(default=30, description="预设区间天数（无自定义日期时生效）"),
    provider: str | None = None,
    page: int = 1,
    page_size: int = PAGE_SIZE_DEFAULT,
    db: AsyncSession = Depends(get_db),
):
    """调用记录：按时间倒序逐条列出区间内的模型调用，分页（默认每页 20 条）。

    - 区间、供应商筛选与 /usage/stats 同一口径；
    - 速度 = 输出 token ÷ 首字到结束的耗时；实测只算输出 ≥ 100 token 的请求；
    - 没有首字计时的历史记录按会话消息时间戳估算（estimated=true）：把等首字的时间也算进去，
      所以偏低，且只估输出 ≥ 200 token 的请求；
    - summary 是整个筛选结果（不止当前页）的平均首字与平均速度。
    """
    from app.persistence.models.model_reg import Model, Provider
    from app.persistence.models.usage_record import UsageRecord

    page = max(1, int(page or 1))
    page_size = max(1, min(PAGE_SIZE_MAX, int(page_size or PAGE_SIZE_DEFAULT)))
    _, _, _, t_start, t_end = _resolve_range(start, end, days)

    conds = [UsageRecord.created_at >= t_start, UsageRecord.created_at < t_end]
    want = (provider or "").strip()
    if want:
        conds.append(_provider_condition(want))

    total, summary = await _summary_and_count(db, conds)
    pages = max(1, math.ceil(total / page_size))
    # 页面只读展示与估算字段；不加载整条 Model、Provider 或其它用量字段。
    rows = (await db.execute(
        select(
            UsageRecord.id, UsageRecord.created_at, UsageRecord.session_id, UsageRecord.turn_id,
            UsageRecord.agent_id, UsageRecord.prompt_tokens, UsageRecord.cached_tokens,
            UsageRecord.completion_tokens, UsageRecord.reasoning_tokens, UsageRecord.first_token_ms,
            UsageRecord.gen_ms, UsageRecord.credential_label, UsageRecord.credential_hint,
            func.coalesce(func.nullif(UsageRecord.model_name, ""), Model.name, "未知模型").label("model"),
            func.coalesce(func.nullif(UsageRecord.provider_name, ""), Provider.name, "").label("provider"),
        )
        .outerjoin(Model, Model.id == UsageRecord.model_id)
        .outerjoin(Provider, Provider.id == Model.provider_id)
        .where(*conds)
        .order_by(UsageRecord.created_at.desc(), UsageRecord.id.desc())
        .limit(page_size).offset((page - 1) * page_size)
    )).all()

    # 没有实测首字计时的记录，按会话消息时间戳估算整次请求耗时
    need_est = [r for r in rows if r.first_token_ms is None and (r.completion_tokens or 0) >= usage_service.MIN_TOKENS_ESTIMATED]
    elapsed_map = await usage_service.estimate_elapsed_seconds(db, need_est) if need_est else {}

    items = []
    for r in rows:
        measured = r.first_token_ms is not None and r.gen_ms is not None
        est_s = None if measured else elapsed_map.get(r.id)
        speed = (
            usage_service.compute_speed(r.completion_tokens or 0, (r.gen_ms or 0) / 1000, estimated=False)
            if measured else usage_service.compute_speed(r.completion_tokens or 0, est_s, estimated=True)
        )
        items.append({
            "id": r.id,
            "time": _iso_utc(r.created_at),
            "provider": r.provider or "",
            "model": r.model or "未知模型",
            "account": r.credential_label or "",
            "account_hint": r.credential_hint or "",
            "prompt": r.prompt_tokens or 0,
            "cached": r.cached_tokens or 0,
            "completion": r.completion_tokens or 0,
            "reasoning": r.reasoning_tokens or 0,
            "first_token_ms": r.first_token_ms if measured else None,
            "gen_ms": r.gen_ms if measured else None,
            # 估算行：整次请求耗时（含等首字），前端以「≈」标注
            "est_ms": int(est_s * 1000) if est_s else None,
            "speed": speed,
            "estimated": (not measured) and speed is not None,
            "session_id": r.session_id,
        })

    return {
        "total": total,
        "page": page,
        "page_size": page_size,
        "pages": pages,
        "provider": want or None,
        "summary": summary,
        "items": items,
    }
