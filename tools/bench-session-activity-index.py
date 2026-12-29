"""SQLite 只读活动时间投影与流式写入权衡。所有数据库均由本脚本在临时目录新建。"""
import argparse
from contextlib import closing
from pathlib import Path
import json
import runpy
import sqlite3
import tempfile
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-message-batch.py"))
HOT = "idx_rs_sessions_activity"
DDL = f"CREATE INDEX IF NOT EXISTS {HOT} ON messages(session_id,deleted,created_at DESC)"
QUERY = "SELECT max(created_at) FROM messages WHERE session_id=? AND deleted IS 0"
INSERT = """INSERT INTO messages(id,session_id,turn_id,sender_type,msg_type,content,token_usage,deleted,created_at)
            VALUES(?,1,10,'user','text',?,0,0,?)"""


def elapsed(start):
    return (perf_counter_ns() - start) / 1e6


def exercise(source, root, rows, rounds, name):
    path = root / f"local-{name}.db"
    assert not path.exists() and not path.is_symlink()
    with closing(sqlite3.connect(path)) as db:
        source.backup(db)
        assert db.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA wal_autocheckpoint=0")
        db.execute("PRAGMA synchronous=FULL")
        assert not db.execute("SELECT name FROM sqlite_master WHERE name=?", [HOT]).fetchall()

        def size():
            return db.execute("PRAGMA page_count").fetchone()[0] * db.execute("PRAGMA page_size").fetchone()[0]

        old = size()
        # 预热仅限同一份数据，检查旧时间戳存在。
        stamp = db.execute(QUERY, [1]).fetchone()[0]
        assert stamp
        start = perf_counter_ns()
        if name.startswith("B"):
            db.execute(DDL)
            db.commit()
        build_ms = round(elapsed(start), 3)
        bytes_added = size() - old
        plan = [row[3] for row in db.execute("EXPLAIN QUERY PLAN " + QUERY, [1])]
        assert any(HOT in x for x in plan) == name.startswith("B"), plan
        assert db.execute(QUERY, [1]).fetchone()[0] == stamp
        times = {k:[] for k in ("latest", "append32", "stream", "hide")}
        full = json.dumps({"text":"x"*640})
        changed = [json.dumps({"text":"x"*640,"order":i}) for i in range(rounds + 2)]
        for n in range(rounds + 2):
            base = rows + 1024 + n * 32
            created = f"2099-01-01 00:{n // 60:02d}:{n % 60:02d}"
            start = perf_counter_ns()
            with db:
                db.executemany(INSERT, [(i, full, created) for i in range(base,base+32)])
            times["append32"].append(elapsed(start))
            start = perf_counter_ns()
            with db:
                db.execute("UPDATE messages SET content=? WHERE id=?", [changed[n],base])
            times["stream"].append(elapsed(start))
            start = perf_counter_ns()
            latest = db.execute(QUERY,[1]).fetchone()[0]
            times["latest"].append(elapsed(start))
            assert latest == created
            start = perf_counter_ns()
            with db:
                db.execute("UPDATE messages SET deleted=1 WHERE id=?", [base])
            times["hide"].append(elapsed(start))
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        return {"lane":name,"plan":plan, "added_bytes":bytes_added, "build_ms":build_ms,
                "times":{k: COMMON["summary"](v[2:]) for k,v in times.items()}}


def run(root, args):
    # 与原生已有热索引名称和顺序一致，双端新建/重开不要叠加两份索引。
    assert DDL in (TOOLS.parent / "server-rs/src/store.rs").read_text(encoding="utf8")
    with COMMON["make_db"](root,args.rows,0) as (db,_), closing(sqlite3.connect(db)) as source:
        return {"rows":args.rows, "rounds":args.rounds, "ddl":DDL,
                "tests":[exercise(source,root,args.rows,args.rounds,n) for n in ("A1","B1","B2","A2")]}


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("测试需要启用断言")
    cli = argparse.ArgumentParser()
    cli.add_argument("--rows",type=int,default=32768,choices=(8192,32768,65536))
    cli.add_argument("--rounds",type=int,default=40,choices=range(5,101))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-") as name:
        print(json.dumps(run(Path(name).resolve(),cli.parse_args()), ensure_ascii=False,separators=(",",":")))
