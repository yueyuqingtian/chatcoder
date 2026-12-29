"""仅在临时目录核对 package 导入契约、全量路由表和短读/长 IO 池，无启动事件或监听端口。"""
import argparse
import asyncio
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import tempfile
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
ISOLATE = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
ROUTERS = runpy.run_path(str(TOOLS / "bench-pytest-fixture.py"))["ROUTERS"]


async def pool_contract():
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import event
    from app.gateway.routers import turns, turn_activity
    from app.persistence import database as db
    from app.persistence.models.audit import AuditLog
    from app.persistence.models.message import Session

    path = Path.cwd() / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == path and not path.exists()
    assert db.engine is not db.io_engine
    await db.init_db()
    async with db.async_session_factory() as session:
        session.add(Session(id=1, title="合成"))
        await session.flush()
        session.add_all([AuditLog(session_id=1, action="qa", detail={"n": i}) for i in range(205)])
        await session.commit()

    checks = []
    for label, engine in (("short", db.engine), ("io", db.io_engine)):
        for marker in ("checkout", "checkin"):
            event.listen(engine.sync_engine, marker,
                         lambda *args, key=label, phase=marker: checks.append((key, phase)))

    routes = {"audit": turn_activity.list_audit, "artifacts": turn_activity.list_session_artifacts,
              "tasks": turn_activity.list_tasks, "products": turn_activity.list_session_products}
    app = FastAPI()
    app.include_router(turns.router, prefix="/api")
    results = {}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", trust_env=False) as client:
        for key, handler in routes.items():
            target = "io" if key == "products" else "short"
            assert db._is_short_read({"endpoint": handler, "method": "GET"}) == (target == "short")
            assert not db._is_short_read({"endpoint": handler, "method": "POST"})
            checks.clear()
            route = f"/api/turns/sessions/1/{key}"
            response = await client.get(route)
            assert response.status_code == 200
            if key == "audit":
                assert [row["detail"]["n"] for row in response.json()] == list(range(204, 4, -1))
            else:
                assert response.json() == ({"files": []} if key == "products" else [])
            assert checks == [(target, "checkout"), (target, "checkin")], (key, checks)
            assert db.engine.pool.checkedout() == 0
            checks.clear()
            post = await client.post(route)
            assert post.status_code == 405 and not checks
            results[key] = {"get": 200, "pool": target, "returned": 1, "post": 405}
        checks.clear()
        batch = await asyncio.gather(*(client.get("/api/turns/sessions/1/audit") for _ in range(24)))
        assert all(r.status_code == 200 and len(r.json()) == 200 for r in batch)
        assert checks.count(("short", "checkout")) == checks.count(("short", "checkin")) == 24
        assert len(checks) == 48 and db.engine.pool.checkedout() == 0
        results["audit_parallel"] = {"returned": 24, "outstanding": 0}
    await db.engine.dispose()
    await db.io_engine.dispose()
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    return results


def probe(version):
    root = Path.cwd().resolve().parent
    assert __debug__ and root.name.startswith("chatcoder-synthetic-db-boot-")
    assert Path.home() == root / "profile" and Path(os.environ["WORKSPACE_ROOT"]) == root / "workspace"
    assert Path.cwd() == root / "server" and not Path(".env").exists()
    sys.path.insert(0, str(Path.cwd()))
    start = perf_counter_ns()
    from app.gateway.routers import usage
    ms = round((perf_counter_ns() - start) / 1e6, 3)
    assert usage.router
    loaded = sorted(m for m in sys.modules if m.startswith("app.gateway.routers."))
    if version == "B":
        assert "app.gateway.routers.turns" not in loaded
    from app.main import app
    from app.gateway import routers
    from starlette.routing import Match
    spec = app.openapi()
    routes = runpy.run_path(str(TOOLS / "bench-default-contracts.py"))
    keys = routes["contracts"]()
    http = {(method.upper(), path) for path, item in spec["paths"].items() if path.startswith("/api/")
            for method in item if method in routes["VERBS"]}
    assert http == {k for k in keys if k[0] != "WS"}
    for item in keys:
        routes["select"](tuple(app.routes), routes["sample"](*item), Match.FULL)
    assert len(routers.__all__) == 17 and set(routers.__all__) <= set(dir(routers))
    for key in routers.__all__:
        assert getattr(routers, key) is sys.modules["app.gateway.routers." + key]
    assert not hasattr(routers, "unregistered_sentinel")
    result = {"version": version, "usage_ms": ms, "imported_routes": len(loaded),
              "http": len(http), "ws": len(keys)-len(http), "openapi": routes["digest"](spec),
              "exports": routes["digest"](routers.__all__), "connections": asyncio.run(pool_contract())}
    print("RESULT=" + json.dumps(result))


def trial(version, baseline):
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-db-boot-") as folder:
        root = Path(folder).resolve()
        ISOLATE["source"](root, False)
        if version == "A":
            init = "server/app/gateway/routers/__init__.py"
            prior = (baseline / init).read_bytes()
            assert hashlib.sha256(prior.replace(b"\r\n", b"\n")).hexdigest() == ROUTERS
            (root / init).write_bytes(prior)
        for name in ("profile", "local", "roaming", "workspace", "uploads"):
            (root / name).mkdir()
        env = ISOLATE["isolated_env"](root)
        env.update(CHATCODER_USER_CONFIG=str(root / "fixture.json"), GIT_ALLOW_PROTOCOL="",
                   GIT_TERMINAL_PROMPT="0", GIT_NO_LAZY_FETCH="1", HTTP_PROXY="http://127.0.0.1:1",
                   HTTPS_PROXY="http://127.0.0.1:1", NO_PROXY="127.0.0.1,localhost")
        proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-u", __file__, "--probe", version],
                              cwd=root / "server", env=env, stdin=subprocess.DEVNULL, timeout=300,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), capture_output=True)
        if proc.returncode:
            print(proc.stderr.decode("utf8", "replace")[-1600:].replace(str(root), "<synthetic>"))
            raise AssertionError("路由或短读契约异常")
        lines = [s for s in proc.stdout.decode("utf8").splitlines() if s.startswith("RESULT=")]
        assert len(lines) == 1
        return json.loads(lines[0].split("=", 1)[1])


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("需要启用断言")
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe", choices=("A", "B"))
    parser.add_argument("--baseline", type=Path)
    args = parser.parse_args()
    if args.probe:
        probe(args.probe)
    else:
        runs = [trial(version, args.baseline) for version in ("AB" if args.baseline else "B")]
        for key in ("openapi", "exports", "connections"):
            assert runs[0][key] == runs[-1][key]
        print("BOOT_JSON=" + json.dumps(runs, separators=(",", ":")))
