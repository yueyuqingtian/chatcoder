"""桌面预检重入验收。每次测试仅建新的本地临时用户目录，不接受用户路径或现有数据库。"""
import argparse
import json
import os
import runpy
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))


def probe(mode, base):
    work = base / "server"
    log = base / ("trial-" + mode + ".log")
    if log.exists():
        log = base / ("trial-" + mode + "-second.log")
    assert base.name.startswith("chatcoder-synthetic-boot-") and not (work / ".env").exists()
    env = COMMON["isolated_env"](base)
    env.update(CHATCODER_USER_CONFIG=str(base / "profile/mock.json"),
               GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0",
               HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
               NO_PROXY="127.0.0.1,localhost")
    script = TOOLS / "backend-qa/desktop_preflight_case.py"
    with log.open("xb") as output:
        result = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", script, mode],
                                stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                                env=env, cwd=work, timeout=150, check=False,
                                creationflags=subprocess.CREATE_NO_WINDOW)
    text = log.read_text(encoding="utf8", errors="replace")
    if result.returncode != 0:
        lines = [line.replace(str(base), "<synthetic>") for line in text.splitlines()
                 if line.strip() and not line.startswith("INFO")]
        print("\n".join(lines[-14:]), flush=True)
        raise RuntimeError(f"synthetic preflight failed: {mode}")
    outcome, = [json.loads(s[10:]) for s in text.splitlines() if s.startswith("PREFLIGHT=")]
    assert mode == outcome["case"]
    print(mode, outcome["passes"], "sql:", outcome["sql"], "phaseMs:", outcome["ms"], flush=True)
    return outcome


def state(path):
    assert path.is_file()
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as c:
        assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not c.execute("PRAGMA foreign_key_check").fetchall()
        tables = [r[0] for r in c.execute("SELECT name FROM sqlite_master "
                                         "WHERE type='table' AND name NOT LIKE 'sqlite_%' "
                                         "ORDER BY name")]
        assert {"projects", "sessions", "messages", "tenants", "skills"} <= set(tables)
        totals = {table: c.execute(f'SELECT count(*) FROM "{table}"').fetchone()[0]
                  for table in tables}
        assert totals["tenants"] == 1 and totals["skills"] >= 1
        definitions = list(c.execute("SELECT type,name,sql FROM sqlite_master ORDER BY type,name"))
        return [totals, definitions]


def main():
    if not __debug__ or os.name != "nt":
        raise SystemExit("需 Windows 与启用断言的项目 Python")
    p = argparse.ArgumentParser()
    p.add_argument("--quick", action="store_true")
    args = p.parse_args()
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-boot-") as folder:
        base = Path(folder).resolve()
        assert base.name.startswith("chatcoder-synthetic-boot-")
        COMMON["source"](base, False)
        for name in ("profile", "local", "roaming", "workspace", "uploads"):
            (base / name).mkdir()
        shutil.copyfile(TOOLS.parent / "server/run_server.py", base / "server/run_server.py")
        db = base / "server/chatcoder.db"
        assert not db.exists()
        data = [probe("fresh", base)]
        start = state(db)
        checks = ["repeat", "warm"]
        if not args.quick:
            checks += ["warm", "repeat", "failure", "warning", "web", "external"]
        for mode in checks:
            data.append(probe(mode, base))
            assert start == state(db), mode
        if not args.quick:
            # 自有合成库：模拟升级前尚缺一列。活跃 WAL 通过 SQLite 备份 API 取一致快照。
            with closing(sqlite3.connect(db)) as con:
                assert con.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
                con.execute("DROP INDEX IF EXISTS ix_sessions_children")
                con.execute("ALTER TABLE sessions DROP COLUMN side_kind")
                con.commit()
                snapshot = base / "legacy.db"
                with closing(sqlite3.connect(snapshot)) as dest:
                    con.backup(dest)
            old = state(snapshot)
            assert old != start
            data.append(probe("upgrade", base))
            changed = state(db)
            assert start[0] == changed[0] and old == state(snapshot)
            data.append(probe("reopen", base))
            assert changed == state(db)
    print("DESKTOP_BOOT_JSON=" + json.dumps(data, separators=(",", ":")))
    print("PASS: private desktop startup, database integrity, no listening socket")


if __name__ == "__main__":
    main()
