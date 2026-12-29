"""离线 SQLite 索引取舍。只生成临时数据库，无网络，无真实项目数据。"""
import argparse
from contextlib import closing
from hashlib import sha256
import json
import math
from pathlib import Path
from random import Random
import sqlite3
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter_ns


COLUMNS = "id,session_id,turn_id,text,kind,usage_count,last_usage_at,generated_at,scope,project_id,candidate,expires_at,superseded_by"
SORT = " ORDER BY usage_count DESC, generated_at DESC LIMIT 500"
COUNTS = "SELECT scope, count(*) FROM memory_entries "
QUERIES = {
    "count": COUNTS + "GROUP BY scope",
    "published": COUNTS + "WHERE candidate IS 0 GROUP BY scope",
    **{label: "SELECT " + COLUMNS + " FROM memory_entries " + clause + SORT
       for label, clause in {
           "all": "", "session": "WHERE session_id=3", "workspace": "WHERE project_id=3",
           "scope": "WHERE scope='project'", "scope-work": "WHERE scope='project' AND project_id=3",
           "scope-active": "WHERE scope='project' AND candidate IS 0",
           "keyword": "WHERE text LIKE '%needle%'", "nohit": "WHERE text LIKE '%none-found%'",
       }.items()},
}
CHOICES = {
    "base": None,
    "scope": "scope, candidate",
    "scope-id": "scope, id, candidate",
    "rank": "usage_count DESC, generated_at DESC",
    "active": "candidate, scope",
}


def seed(root, n):
    file = root / "seed.db"
    with closing(sqlite3.connect(file)) as conn:
        conn.executescript("""
        CREATE TABLE memory_entries (
          id INTEGER PRIMARY KEY, session_id BIGINT, turn_id BIGINT, text VARCHAR NOT NULL,
          kind VARCHAR(20), usage_count INTEGER, last_usage_at VARCHAR, scope VARCHAR(12),
          project_id BIGINT, candidate BOOLEAN, expires_at VARCHAR(40), superseded_by BIGINT,
          keywords TEXT, origin VARCHAR(16) NOT NULL DEFAULT 'manual', generated_at VARCHAR
        );
        CREATE INDEX ix_memory_entries_project ON memory_entries(project_id, session_id);
        """)
        rng = Random(17121990)
        def rows():
            for i in range(1, n + 1):
                sid = rng.randint(1, 80)
                scope = ("session", "session", "project", "global")[i % 4]
                yield (i, None if scope == "global" else sid, i % 211,
                       ("needle " if i % 239 == 0 else "") + "fixture " * 20, "fact",
                       rng.randrange(9), None, scope, sid % 9 + 1 if scope == "project" else None,
                       i % 7 == 0, None, None, '["' + "tag" * 64 + '"]', "manual",
                       f"2026-11-{rng.randrange(1, 4):02d} 10:20:00")
        conn.executemany("INSERT INTO memory_entries VALUES(" + ",".join("?" for _ in range(15)) + ")", rows())
        conn.commit()
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    return file.read_bytes()


def sample(conn, label, rounds):
    sql = QUERIES[label]
    expected = conn.execute(sql).fetchall()
    times = []
    for _ in range(rounds):
        start = perf_counter_ns()
        actual = conn.execute(sql).fetchall()
        times.append((perf_counter_ns() - start) / 1e6)
        assert actual == expected
    detail = [r[-1] for r in conn.execute("EXPLAIN QUERY PLAN " + sql)]
    return {"signature": sha256(repr(expected).encode()).hexdigest(),
            "p50": round(median(times), 3), "p95": round(sorted(times)[math.ceil(.95 * rounds) - 1], 3),
            "rows": len(expected), "plan": detail}


def writes(conn, n, rounds):
    values = {"add": [], "use": [], "confirm": []}
    footprints = {}
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA wal_autocheckpoint=0")
    for k in range(rounds):
        for name, cmd, args in (
            ("add", "INSERT INTO memory_entries (session_id,text,scope,usage_count,candidate,generated_at) "
                    "VALUES (3,?, 'session', 0, 0, '2026-12-17')", [("fixture " * 12,)] * 128),
            ("use", "UPDATE memory_entries SET usage_count=usage_count+1 WHERE id=?",
             [(1 + (k*317+i*71) % n,) for i in range(128)]),
            ("confirm", "UPDATE memory_entries SET candidate=0,scope='global' WHERE id=?",
             [(1 + (k*223+i*49) % n,) for i in range(32)])):
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            start = perf_counter_ns()
            with conn:
                conn.executemany(cmd, args)
            values[name].append((perf_counter_ns() - start)/1e6)
            _, frames, done = conn.execute("PRAGMA wal_checkpoint(PASSIVE)").fetchone()
            assert frames == done
            footprints.setdefault(name, []).append(frames)
    return {k: {"p50": round(median(v), 3), "p95": round(sorted(v)[math.ceil(.95*rounds) - 1], 3),
                "wal_pages_p50": median(footprints[k])} for k, v in values.items()}


def trial(root, idx, choice, data, rows, rounds):
    file = root / f"{idx}-{choice}.db"
    file.write_bytes(data)
    with closing(sqlite3.connect(file)) as conn:
        # 常规和 ANALYZE 后的执行计划都要核对，尤其相同热度与时间的并列项。
        expr = CHOICES[choice]
        if expr:
            conn.execute("CREATE INDEX candidate_index ON memory_entries(" + expr + ")")
        extra = file.stat().st_size - len(data)
        raw = {label: sample(conn, label, rounds) for label in QUERIES}
        conn.execute("ANALYZE")
        stats = {label: sample(conn, label, 1) for label in QUERIES}
        times = writes(conn, rows, rounds)
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    return {"path": choice, "bytes_added": extra, "initial": raw, "analyzed": stats, "write": times}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    parser.add_argument("--rows", type=int, default=16384, choices=(512, 8192, 16384, 32768))
    args = parser.parse_args()
    if not __debug__:
        raise RuntimeError("需启用断言")
    with TemporaryDirectory(prefix="chatcoder-memory-tune-") as folder:
        root = Path(folder).resolve()
        data = seed(root, args.rows)
        runs = []
        for idx, choice in enumerate([*CHOICES, *reversed(CHOICES)]):
            info = trial(root, idx, choice, data, args.rows, args.rounds)
            if runs:
                info["order_changes"] = [
                    f"{mode}:{key}" for mode in ("initial", "analyzed") for key in QUERIES
                    if info[mode][key]["signature"] != runs[0][mode][key]["signature"]
                ]
            runs.append(info)
            print(choice, info["bytes_added"], info.get("order_changes", []),
                  {k: v["p50"] for k, v in info["initial"].items()},
                  [m["wal_pages_p50"] for m in info["write"].values()], flush=True)
        print("MEMORY_INDEX_JSON=" + json.dumps({
            "rows": args.rows, "rounds": args.rounds, "db_bytes": len(data), "runs": runs
        }))


if __name__ == "__main__":
    main()
