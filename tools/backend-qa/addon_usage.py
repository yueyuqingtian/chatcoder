"""Only called in a disposable directory by tools/bench-addon-usage.py."""
import datetime as dt
import json
import math
import os
from pathlib import Path
import sqlite3
import statistics
import sys
import time

import httpx

from differential import baseline_server, HERE, ROOT, start

DAY = dt.date(2026, 6, 1)
UTC = dt.timezone.utc
RANGE = {"1d": 1, "30d": 30, "all": 183}
FMT = "%Y-%m-%d %H:%M:%S.%f"
ADD = """INSERT INTO usage_records(id,session_id,model_id,model_name,provider_name,prompt_tokens,
      completion_tokens,reasoning_tokens,cached_tokens,created_at,first_token_ms,gen_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"""


def utc(local):
    return local.astimezone(UTC).replace(tzinfo=None)


def at(day):
    return utc(dt.datetime.combine(day, dt.time.min))


def sample(i, stamp):
    mid = (1, 2, 3, None, 4)[i % 5]
    return (i, 1, mid, None if i % 3 else f"M{i%7}", ("AAA", "BBB", "", None)[i % 4],
            i % 1100, i % 450, i % 80, i % 70, stamp,
            i % 900 if i % 19 else None, i % 12000 if i % 17 else None)


def fill(c, n):
    # All rows in the same synthetic table. Every size spans 180 days.
    c.execute("DELETE FROM usage_records")
    lo, hi = at(DAY - dt.timedelta(days=179)), at(DAY + dt.timedelta(days=1))
    step = (hi - lo) / n
    c.executemany(ADD, (sample(i, (lo + step * (i-1)).strftime(FMT)) for i in range(1, n + 1)))
    c.commit()
    assert c.execute("SELECT count(*) FROM usage_records").fetchone() == (n,)


def query(days, provider=None):
    q = dict(start=(DAY-dt.timedelta(days=days-1)).isoformat(), end=DAY.isoformat())
    if provider:
        q["provider"] = provider
    return q


def order_cases(call, c):
    """Same timestamp across pages, provider fallbacks and absent parent rows."""
    c.execute("DELETE FROM usage_records")
    c.execute("INSERT INTO models(id,provider_id,name,intelligence_level,source_type,is_active,is_multimodal,api_format) "
              "VALUES(5,888,'unlinked',0,'custom',0,0,'openai')")
    stamp = (at(DAY) + dt.timedelta(hours=1)).strftime(FMT)
    # Model 4 doesn't exist. Model 5 refers to an absent provider.
    mapping = [(1, "", "AAA"), (2, None, "BBB"), (4, "", ""), (5, "", ""), (None, "", ""),
               (2, "AAA", "AAA"), (4, "BBB", "BBB"), (5, None, ""), (3, None, "AAA"), (2, "", "BBB")]
    expected = {}
    for i in range(1, 62):
        mid, original, effective = mapping[i % len(mapping)]
        record = list(sample(i, stamp))
        record[2:5] = [mid, None, original]
        c.execute(ADD, record)
        expected[i] = effective
    c.commit()
    index = "ix_usage_records_created_at"
    assert index in {row[1] for row in c.execute("PRAGMA index_list(usage_records)")}
    cache = {}
    for indexed in (True, False):
        if not indexed:
            c.execute("DROP INDEX ix_usage_records_created_at")
            c.commit()
            assert not [row[1] for row in c.execute("PRAGMA index_list(usage_records)") if row[1] == index]
        plan = list(c.execute("EXPLAIN QUERY PLAN SELECT id FROM usage_records "
                              "WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC, id DESC "
                              f"LIMIT 17 OFFSET 17 /* indexed={indexed} */", (stamp, "2999")))
        assert any(index in row[3] for row in plan) == indexed
        for variant, value in enumerate((None, "", "   ", " AAA ", "BBB", "absent")):
            q = query(1)
            if value is not None:
                q["provider"] = value
            want = (value or "").strip() or None
            ids = [i for i in reversed(expected) if not want or expected[i] == want]
            name = f"order-{indexed}-{variant}"
            chart = call(name + ":stats", "stats", q)
            assert chart["total"]["calls"] == len(ids)
            assert chart["provider"] == want
            pages, got = [], []
            for page in range(1, max(1, math.ceil(len(ids) / 17)) + 2):
                data = call(name + f":p{page}", "records", dict(q, page=page, page_size=17))
                assert data["provider"] == want and data["total"] == len(ids)
                assert data["summary"] == chart["perf"] and data["pages"] == max(1, math.ceil(len(ids) / 17))
                pages.append(data)
                for row in data["items"]:
                    assert row["provider"] == expected[row["id"]]
                    got.append(row["id"])
            assert got == ids and not pages[-1]["items"]
            assert cache.setdefault(want, (chart, pages)) == (chart, pages)
    print("Same-time ID ordering and provider fallbacks verified with and without timestamp index", flush=True)


def short_case(call, c, n, rounds):
    # The fixed test day, exact UTC width and deterministic providers permit an
    # independent count + ordered IDs check in addition to the wire comparison.
    start, end = at(DAY).strftime(FMT), at(DAY + dt.timedelta(days=1)).strftime(FMT)
    source = list(c.execute("""SELECT u.id, coalesce(nullif(u.provider_name,''),p.name,'')
        FROM usage_records u LEFT JOIN models m ON m.id=u.model_id
        LEFT JOIN providers p ON p.id=m.provider_id
        WHERE u.created_at>=? AND u.created_at<? ORDER BY u.created_at DESC, u.id DESC""", (start, end)))
    for scope, provider in (("all", None), ("selected", "AAA")):
        ids = [rid for rid, label in source if provider is None or provider == label]
        assert ids
        for page in (1, 2):
            tag = f"n{n}:1d:{scope}:records:p{page}"
            data = call(tag, "records", dict(query(1, provider), page=page), rounds)
            assert data["provider"] == provider and data["total"] == len(ids)
            assert [row["id"] for row in data["items"]] == ids[(page-1)*20:page*20]
    print(n, "short record pages verified", flush=True)


def exercise(client, c, rounds, sizes, check_order=False, short=False):
    metrics, samples = {}, {}

    def call(name, route, params, heat=0, code=200):
        elapsed, original = [], None
        for _ in range(heat + 1):
            begin = time.perf_counter_ns()
            response = client.get("/api/usage/" + route, params=params)
            elapsed.append((time.perf_counter_ns() - begin) / 1e6)
            assert response.status_code == code, (name, response.status_code, response.text[:250])
            if original is None:
                original = response.content
            else:
                assert response.content == original, name
        data = json.loads(original)
        samples[name] = data
        if heat or name.startswith("n"):
            warm = elapsed[1:]
            metrics[name] = dict(size=len(original), first=round(elapsed[0], 3), n=len(warm),
                                 p50=round(statistics.median(warm), 3) if warm else None,
                                 p95=round(sorted(warm)[math.ceil(.95 * len(warm))-1], 3) if warm else None)
        return data

    def projection(name, params, full, heat=0):
        if os.environ.get("CHATCODER_QA_ACTIVITY") == "1":
            result = call(name + ":activity", "stats", dict(params, view="activity"), heat)
            assert result == {"daily_all": full["daily_all"]}, name

    # Fixed-width SQLite UTC timestamps exactly before, on and after local midnight.
    begin, end = at(DAY), at(DAY + dt.timedelta(days=1))
    delta = dt.timedelta(microseconds=1)
    boundary = [begin - delta, begin, begin + delta, end - delta, end, end + delta]
    c.executemany(ADD, [sample(i, value.strftime(FMT)) for i, value in enumerate(boundary, 1)])
    c.commit()
    single = query(1)
    initial = call("utc-stats", "stats", single)
    projection("boundary", single, initial)
    if os.environ.get("CHATCODER_QA_ACTIVITY") == "1":
        assert call("unknown-view", "stats", dict(single, view="legacy")) == initial
        call("bad-activity", "stats", {"view": "activity", "days": "bad"}, code=422)
        for key in ("AAA", "  BBB  ", "absent", " "):
            choice = query(1, key)
            chart = call("selection:" + key, "stats", choice)
            projection("selection:" + key, choice, chart)
    assert initial["total"]["calls"] == 3 and len(initial["hourly"]) == 24
    assert len(initial["daily_all"]) == 3
    assert call("utc-records", "records", single)["total"] == 3
    for route in ("stats", "records"):
        for provider in ("AAA", "BBB", "absent"):
            call(f"boundary-{provider}-{route}", route, query(1, provider))
        call(f"reversed-{route}", route, dict(start=single["start"], end=(DAY - dt.timedelta(days=1)).isoformat()))
        call(f"bad-{route}", route, dict(days="bad"), code=422)

    # Preserve UTC Z and legacy second-width timestamps. Explicit late correction,
    # deletion and metadata rename catch stale history or concurrent snapshot caches.
    c.execute(ADD, sample(7, begin.strftime("%Y-%m-%d %H:%M:%S")))
    c.execute(ADD, sample(8, begin.strftime("%Y-%m-%dT%H:%M:%S.%fZ")))
    c.execute(ADD, sample(9, begin.strftime(FMT)))
    c.commit()
    before = call("after-add", "stats", single)
    projection("after-add", single, before)
    call("records-add", "records", single)
    assert before["total"]["calls"] == 6
    c.execute("UPDATE usage_records SET prompt_tokens=prompt_tokens+77 WHERE id=1")
    c.execute("UPDATE providers SET name='Renamed' WHERE id=1")
    c.commit()
    after = call("history-change", "stats", single)
    projection("history-change", single, after)
    if os.environ.get("CHATCODER_QA_ACTIVITY") == "1":
        q = query(1, "Renamed")
        projection("renamed", q, call("renamed", "stats", q))
    assert after["daily_all"][0]["tokens"] == before["daily_all"][0]["tokens"] + 77
    call("model-change", "records", query(1, "Renamed"))
    c.execute("UPDATE providers SET name='AAA' WHERE id=1")
    c.execute("DELETE FROM usage_records WHERE id IN (7,8,9)")
    c.commit()
    assert call("delete-change", "stats", single)["total"]["calls"] == 3

    for n in sizes:
        fill(c, n)
        if short:
            short_case(call, c, n, rounds)
            continue
        for label, days in RANGE.items():
            for scope, provider in (("all", None), ("selected", "AAA")):
                tag = f"n{n}:{label}:{scope}:"
                q = query(days, provider)
                chart = call(tag + "stats", "stats", q, rounds)
                projection(tag + "stats", q, chart, rounds)
                page = call(tag + "records", "records", q, rounds)
                assert chart["perf"] == page["summary"]
                assert chart["total"]["calls"] == page["total"]
                assert len(chart["daily_all"]) >= 170 and len(page["items"]) <= 20
                if provider is None and label == "all":
                    assert page["total"] == n
        call(f"n{n}:last-page", "records", dict(query(183), page=n//20), rounds)
        print(n, "rows verified", flush=True)
    if check_order:
        order_cases(call, c)
    return metrics, samples


def main():
    side, exe, rounds, *sizes = sys.argv[1:]
    check_order = sizes[:1] == ["--order-cases"]
    if check_order:
        sizes = sizes[1:]
    short = sizes[:1] == ["--short-records"]
    if short:
        sizes = sizes[1:]
    additional = int(sizes.pop(0).split("=", 1)[1]) if sizes and sizes[0].startswith("--extra-models=") else 0
    assert additional in (0, 100, 253, 254, 2000, 10000)
    home = Path.home()
    assert home == ROOT / side and side in {"python", "baseline", "rust"}
    assert ROOT.parent.name.startswith("chatcoder-synthetic-")
    assert os.environ["DATABASE_URL"] == f"sqlite+aiosqlite:///./{side}.db"
    db = HERE / (side + ".db")
    assert not db.exists()
    with start("fresh", {}, [exe, "--init-empty"], db):
        pass
    cmd = [sys.executable, "-B", "-u", __file__, "serve"] if side == "python" else [exe, "--writable"]
    with start(side, {}, cmd, db) as url:
        with sqlite3.connect(db) as c, httpx.Client(base_url=url, trust_env=False, timeout=90) as client:
            c.executemany("INSERT INTO providers(id,tenant_id,name,api_format,is_active,proxy_mode,credential_strategy) "
                          "VALUES(?,1,?,'openai',0,'direct','sticky')", [(1, "AAA"), (2, "BBB")])
            c.executemany("INSERT INTO models(id,provider_id,name,intelligence_level,source_type,is_active,is_multimodal,api_format) "
                          "VALUES(?,?,?,0,'custom',0,0,'openai')", [(1,1,"demo-1"),(2,2,"demo-2"),(3,1,"demo-3")])
            # IDs 4 and 5 must remain absent to exercise historical fallbacks.
            c.executemany("INSERT INTO models(id,provider_id,name,intelligence_level,source_type,is_active,is_multimodal,api_format) "
                          "VALUES(?,?,?,0,'custom',0,0,'openai')",
                          ((1000+i, 1 if i % 4 == 0 else 2, f"other-{i}") for i in range(additional)))
            c.commit()
            assert c.execute("SELECT count(*) FROM models").fetchone() == (3 + additional,)
            out, samples = exercise(client, c, int(rounds), [int(s) for s in sizes], check_order, short)
    (home / "summary.json").write_text(json.dumps(out), encoding="utf8")
    (home / "responses.json").write_text(json.dumps(samples, ensure_ascii=False), encoding="utf8")
    print(side, len(samples), "responses", flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["serve"]:
        baseline_server()
    else:
        main()