"""在隔离库中逐字段核对 SQLite 分桶和旧流式累加；不更改宿主时区。"""
from datetime import datetime, timedelta, timezone
import json
import sys
from types import SimpleNamespace

import pytest
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.gateway.routers import usage
from app.persistence.database import Base
from app.persistence.models.model_reg import Model, Provider
from app.persistence.models.usage_record import UsageRecord
from app.services import usage_rollup


@pytest.fixture
async def database(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'buckets.sqlite'}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all, tables=[
                Model.__table__, Provider.__table__, UsageRecord.__table__,
            ])
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            yield db
    finally:
        await engine.dispose()


def _row(rid, stamp, name, count=1, mid=1):
    return {"rid": rid, "stamp": stamp, "name": name, "count": count, "mid": mid}


async def _compare(db, monkeypatch, rows, *, fallback=False):
    await db.execute(text(
        "INSERT INTO usage_records (id, created_at, model_id, model_name, prompt_tokens) "
        "VALUES (:rid, :stamp, :mid, :name, :count)"
    ), rows)
    await db.commit()
    statements = []
    event.listen(db.get_bind(), "before_cursor_execute", lambda *a: statements.append(a[2]))

    async def run():
        result = []
        for begin, finish in [("2026-04-30", "2026-05-02"), ("2026-05-01", "2026-05-01")]:
            for view in (None, "activity"):
                statements.clear()
                result.append(await usage.usage_stats(start=begin, end=finish, days=3, db=db, view=view))
                if usage_rollup._enabled(db):
                    assert "GROUP BY" in statements[0]
                    extra = int(fallback and (fallback != "stats" or not view))
                    assert len(statements) == (1 if view else 2) + extra
                else:
                    assert "GROUP BY" not in statements[0]
        return result

    current = await run()
    monkeypatch.setattr(usage_rollup, "_enabled", lambda _db: False)
    prior = await run()
    assert json.dumps(current, ensure_ascii=False) == json.dumps(prior, ensure_ascii=False)
    return current


async def test_latest_name_precision_and_stable_model_order(database, monkeypatch):
    rows = [
        _row(1, "2026-05-01 10:00:01.000000", "earlier"),
        _row(4, "2026-05-01 10:00:01", "latest"),
        _row(8, "2026-05-01 10:00:00.999999", "earlier"),
        _row(10, "2026-05-01 10:00:00", "equal", 3, mid=2),
    ]
    stats = (await _compare(database, monkeypatch, rows))[0]
    assert [r["model"] for r in stats["by_model"]] == ["latest", "equal"]
    assert stats["total"]["calls"] == 4 and stats["total"]["total"] == 6


@pytest.mark.parametrize("kind", ["zone", "overflow", "many", "many-days", "offset", "legacy-id"])
async def test_uncertain_buckets_revert_to_stream_without_double_count(database, monkeypatch, kind):
    rows = [_row(1, "2026-05-01 10:00:01", "old"), _row(2, "2026-05-01 10:59:59.999999", "old")]
    if kind == "zone":
        rows[1]["stamp"] += "-05:30"
    if kind == "overflow":
        rows[0]["count"] = 2**63 - 1
    if kind in ("many", "many-days"):
        # plan-20261217-db：原始两小时超限在夏令时分支原样测，固定偏移再单测跨日超限。
        monkeypatch.setattr(usage_rollup, "time", SimpleNamespace(daylight=int(kind == "many")))
        monkeypatch.setattr(usage_rollup, "_MAX_GROUPS", 1)
        rows[1]["stamp"] = "2026-05-01 11:00:01" if kind == "many" else "2026-05-02 01:00:01"
    if kind == "offset":
        def split_day(dt):
            shifted = dt + timedelta(hours=13, minutes=30)
            return shifted.date().isoformat(), shifted.hour

        monkeypatch.setattr(usage, "_local_bucket", split_day)
    if kind == "legacy-id":
        rows[0]["rid"] = -1
    mode = "stats" if kind == "legacy-id" else True
    result = (await _compare(database, monkeypatch, rows, fallback=mode))[0]
    assert result["total"]["calls"] == 2
    assert result["total"]["total"] == sum(r["count"] for r in rows)


async def test_history_before_epoch_and_new_year(database, monkeypatch):
    rows = [
        _row(1, "1968-01-01 12:00:00", "old"),
        _row(2, "1999-12-31 23:59:59.999999", "old"),
        _row(3, "2000-01-01 00:00:00.000000", "old"),
    ]
    stats = (await _compare(database, monkeypatch, rows))[0]
    assert sum(day["tokens"] for day in stats["daily_all"]) == 3
    assert not stats["daily"]


@pytest.mark.skipif(sys.platform != "win32", reason="Windows 专有历史时间回退")
def test_windows_local_conversion_matches_system_clock():
    stamp = datetime(2026, 5, 1, 0, 0, 0, 123456, tzinfo=timezone(timedelta(hours=9)))
    assert usage_rollup.windows_local(stamp) == stamp.astimezone().replace(tzinfo=None)


@pytest.mark.parametrize("minutes", [0, 345, -210, 480])
async def test_fixed_offset_cut_and_midnight_microseconds(database, monkeypatch, minutes):
    offset = timedelta(minutes=minutes)
    start = datetime(2026, 5, 1) - offset
    monkeypatch.setattr(usage_rollup, "time", SimpleNamespace(daylight=0))
    monkeypatch.setattr(usage, "_local_midnight_utc_naive", lambda d: datetime.combine(d, datetime.min.time()) - offset)
    monkeypatch.setattr(usage, "_local_bucket", lambda dt: ((dt + offset).date().isoformat(), (dt + offset).hour))
    rows = [_row(i, (start + delta).isoformat(sep=" "), "one", i) for i, delta in enumerate((
        timedelta(microseconds=-1), timedelta(), timedelta(microseconds=1), timedelta(hours=23),
        timedelta(days=1, microseconds=-1), timedelta(days=1),
    ), 1)]
    # 非整点地区的单日小时桶可能跨界，保留时间精度并逐项和流式路径比较。
    if minutes % 60:
        for row in rows:
            row["name"] = str(row["rid"])
    whole, activity, single, _ = await _compare(database, monkeypatch, rows)
    assert whole["total"]["calls"] == 6
    assert single["total"]["calls"] == 4
    assert single["hourly"][0]["calls"] == single["hourly"][23]["calls"] == 2
    assert [d["tokens"] for d in activity["daily_all"]] == [1, 14, 6]
    assert activity["daily_all"] == whole["daily_all"]


async def test_unordered_groups_keep_first_id_for_equal_totals(database, monkeypatch):
    monkeypatch.setattr(usage_rollup, "time", SimpleNamespace(daylight=0))
    data = [
        _row(1, "2026-05-01 21:00:00", "latest", 2, mid=9),
        _row(2, "2026-05-01 01:00:00", "second", 4, mid=2),
        _row(3, "2026-05-01 04:00:00", "first", 2, mid=9),
    ]
    full = (await _compare(database, monkeypatch, data))[0]
    assert [row["model"] for row in full["by_model"]] == ["latest", "second"]
