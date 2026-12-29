"""SQLite 用量桶：先减少跨线程行数，日期和时区规则仍由原 Python 算法决定。"""
import asyncio
import time
from datetime import datetime

from sqlalchemy import String, case, func, select, type_coerce
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession

# 同一本地日或小时内同模型的请求可以合并。极稀疏历史不保留任意大的分组表；
# 任何不确定情形先舍弃整批，调用者再走原串行游标，不合并两次结果。
_MAX_GROUPS = 16_384


def windows_local(stamp: datetime) -> datetime:
    """仅处理 Windows CRT 不接受的历史时间；调用只读时区转换，不改本机设置。"""
    from ctypes import POINTER, WinDLL, WinError, byref, c_int, c_ushort, c_void_p, get_last_error
    from datetime import timezone

    utc = stamp.astimezone(timezone.utc)
    # SYSTEMTIME 含年、月、星期、日、时、分、秒、毫秒八个 WORD；转换时忽略星期。
    system_time = c_ushort * 8
    source = system_time(utc.year, utc.month, 0, utc.day, utc.hour, utc.minute, utc.second,
                         utc.microsecond // 1000)
    dest = system_time()
    convert = WinDLL("kernel32.dll", use_last_error=True).SystemTimeToTzSpecificLocalTimeEx
    convert.argtypes = (c_void_p, POINTER(system_time), POINTER(system_time))
    convert.restype = c_int
    if not convert(None, byref(source), byref(dest)):
        raise WinError(get_last_error())
    return datetime(dest[0], dest[1], dest[3], dest[4], dest[5], dest[6], utc.microsecond)


def _enabled(db: AsyncSession) -> bool:
    return db.get_bind().dialect.name == "sqlite"


def _times(column):
    raw = type_coerce(column, String)
    # SQLite server_default 秒精度和 SQLAlchemy 微秒精度；旧版带区偏移的值回到原路径。
    allowed = raw.op("GLOB")("????-??-?? ??:??:??") | raw.op("GLOB")(
        "????-??-?? ??:??:??." + "[0-9]" * 6
    )
    valid = func.min(case((allowed, 1), else_=0))
    return raw, valid


def _period(raw, start, *, hourly=False):
    # plan-20261217-db：固定偏移地区只在 UTC 日期与本地日界处切分，通常每天 1–2 组。
    # 不用 julianday() 等浮点日期运算，保留午夜前最后一微秒。跨日、旧时区变动
    # 仍由每批首尾本地历法复核；单日图表和夏令时地区沿用小时桶。
    if hourly or time.daylight or start is None:
        return (func.substr(raw, 1, 13),)
    day = func.substr(raw, 1, 10)
    if not (start.hour or start.minute or start.second):
        return (day,)
    return day, func.substr(raw, 12, 8) >= start.time().isoformat()


async def _read(db, query):
    try:
        rows = (await db.execute(query.limit(_MAX_GROUPS + 1))).all()
    except OperationalError as exc:
        # Python 累计任意精度整数；SQLite SUM 超出 int64 时不可改用浮点近似。
        if str(exc.orig).lower() != "integer overflow":
            raise
        return None
    if len(rows) > _MAX_GROUPS:
        return None
    return rows


def _activity(rows, local_bucket):
    result: dict[str, int] = {}
    for valid, start, end, prompt, completion in rows:
        if not valid:
            return None
        local = local_bucket(datetime.fromisoformat(start))[0]
        if start != end and local != local_bucket(datetime.fromisoformat(end))[0]:
            return None
        result[local] = result.get(local, 0) + (prompt or 0) + (completion or 0)
    return result


async def activity(db, condition, local_bucket, t_start=None):
    if not _enabled(db):
        return None
    from app.persistence.models.usage_record import UsageRecord as U

    raw, valid = _times(U.created_at)
    stmt = select(valid, func.min(raw), func.max(raw),
                  func.sum(U.prompt_tokens), func.sum(U.completion_tokens))
    if condition is not None:
        stmt = stmt.where(condition)
    rows = await _read(db, stmt.group_by(*_period(raw, t_start)))
    return None if rows is None else await asyncio.to_thread(_activity, rows, local_bucket)


def _stats(rows, local_bucket, t_start, t_end, single_day):
    # 数据量已受 _MAX_GROUPS 约束。离开数据库再恢复首行顺序，避免全量第二次排序。
    rows.sort(key=lambda row: row[1])
    result = []
    for valid, first_id, first, last, mid, name, provider, p, c, reason, cached, n in rows:
        if not valid or first_id < 0:
            return None
        lo = datetime.fromisoformat(first)
        hi = datetime.fromisoformat(last[:26])
        # 半小时/四十五分钟时区、本地零点和夏令时：桶内有跨界则整批回退。
        bucket = local_bucket(hi)
        if lo != hi:
            if lo < t_start <= hi or lo < t_end <= hi:
                return None
            a, b = local_bucket(lo), bucket
            if a[0] != b[0] or (single_day and t_start <= lo < t_end and a[1] != b[1]):
                return None
        result.append((int(last[26:]), hi, mid, name, provider, p, c, reason, cached, n, bucket))
    return result


async def stats(db, name, provider, local_bucket, t_start, t_end, single_day):
    if not _enabled(db):
        return None
    from app.persistence.models.model_reg import Model, Provider
    from app.persistence.models.usage_record import UsageRecord as U

    raw, valid = _times(U.created_at)
    # 同一时刻按 id 决定最后显示名；旧的秒值须与 .000000 排在同一刻。
    normalized = func.substr(raw + ".000000", 1, 26)
    last = func.max(func.printf("%s%019d", normalized, U.id))
    stmt = (
        select(valid, func.min(U.id), func.min(raw), last, U.model_id, name, provider,
               func.sum(U.prompt_tokens), func.sum(U.completion_tokens),
               func.sum(U.reasoning_tokens), func.sum(U.cached_tokens), func.count())
        .select_from(U).outerjoin(Model, Model.id == U.model_id)
        .outerjoin(Provider, Provider.id == Model.provider_id)
        .group_by(*_period(raw, t_start, hourly=single_day), U.model_id, name, provider)
    )
    rows = await _read(db, stmt)
    if rows is None:
        return None
    return await asyncio.to_thread(_stats, rows, local_bucket, t_start, t_end, single_day)
