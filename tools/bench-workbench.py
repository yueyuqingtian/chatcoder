"""plan-20261216-vue-workbench：只在人工数据上测 ASGI，不启动真服务或对外发请求。"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import statistics
import sys
import tempfile
from pathlib import Path
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
CASES = [
    "health", "projects", "projects/1", "projects/1/tree", "projects/1/files/search?q=module_096",
    "projects/1/repo-candidates", "projects/1/worktrees", "sessions", "sessions/1",
    "turns/sessions/1/usage", "turns/sessions/1/messages/page?limit=100",
    "turns/sessions/1/messages/search?q=sample", "turns/sessions/1/messages",
    "turns/sessions/1/outline", "turns/sessions/1/tasks", "turns/sessions/1/snapshots",
    "turns/sessions/1/artifacts", "turns/sessions/1/subagents",
    "diagnostics/context", "diagnostics/performance", "usage/records", "usage/stats",
    "git/repos?project_id=1", "git/status-all?project_id=1", "git/diff-stat?project_id=1",
]


def elapsed(start):
    return round((perf_counter() - start) * 1000, 3)


async def run(base, repeats, snapshots):
    import httpx
    from sqlalchemy import insert
    from app.main import app
    from app.persistence.database import async_session_factory, init_db, engine
    from app.persistence.models.message import Session, Message
    from app.persistence.models.project import Project
    from app.persistence.migrations import run_migrations
    from app.persistence.write_behind import GlobalWriteQueue, WriteItem

    assert Path(engine.url.database).resolve().parent == base
    project = base / "sample"
    for n in range(40):
        folder = project / f"group_{n:02d}"
        folder.mkdir(parents=True)
        for i in range(30):
            (folder / f"module_{n * 30 + i:04d}.txt").write_text("sample", encoding="utf-8")
    import subprocess
    subprocess.run(["git", "init", "--quiet", str(project)], check=True)
    await init_db()
    times = []
    async with async_session_factory() as db:
        for _ in range(2):
            t = perf_counter()
            checked = await run_migrations(db)
            assert checked["errors"] == 0, checked
            times.append(elapsed(t))
        db.add(Project(id=1, name="sample", path=str(project)))
        await db.flush()
        db.add_all([Session(id=i, project_id=1, title=f"session-{i}", last_prompt_tokens=123)
                    for i in range(1, 31)])
        await db.flush()
        await db.execute(insert(Message), [
            {"sender_type": "agent" if i % 3 else "user", "session_id": 1, "msg_type": "text",
             "content": {"text": "sample " + str(i) + " " + "消息" * 72}} for i in range(2000)
        ])
        await db.commit()
    rows = []
    routes = sorted(f"{method.upper()} {path}" for path, items in app.openapi()["paths"].items()
                    for method in items if method in ("get", "put", "post", "patch", "delete", "options", "head"))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
                                 headers={"X-ChatCoder-Snapshot":"1"} if snapshots else {},
                                 base_url="http://bench.local") as client:
        for route in CASES:
            samples = []
            for n in range(repeats + 1):
                t = perf_counter()
                res = await client.get("/api/" + route)
                ms = elapsed(t)
                if not n:
                    cold = ms
                else:
                    samples.append(ms)
                if route == "turns/sessions/1/usage" and res.status_code == 200:
                    data = res.json()
                    assert data["message_count"] == 2000 and data["total"] == 123
            rows.append(dict(path="/api/" + route, status=res.status_code, cold_ms=cold,
                             median_ms=round(statistics.median(samples), 3),
                             p95_ms=sorted(samples)[math.ceil(repeats * 0.95) - 1],
                             size_bytes=len(res.content)))
    async def sink(batch):
        return None

    queue = GlobalWriteQueue(sink=sink)
    await queue.wait_until(queue.enqueue(WriteItem("message")))
    t = perf_counter()
    await queue.shutdown()
    drain = elapsed(t)
    await engine.dispose()
    return dict(method="ASGITransport; fresh synthetic SQLite, 30 sessions, 2000 messages, 1200 files",
                snapshots=snapshots, rounds=repeats, migrations_ms=times, drain_ms=drain,
                http_routes=routes, samples=sorted(rows, key=lambda r: -r["median_ms"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--snapshots", action="store_true")
    parser.add_argument("--rounds", type=int, default=10)
    args = parser.parse_args()
    path = args.out.resolve()
    assert 1 <= args.rounds <= 100
    cwd = Path.cwd()
    with tempfile.TemporaryDirectory(prefix="chatcoder-bench-") as tmp:
        root = Path(tmp).resolve()
        os.environ.update(DATABASE_URL="sqlite+aiosqlite:///" + (root / "sandbox.db").as_posix(),
                          WORKSPACE_ROOT=str(root / "sample"), USERPROFILE=str(root), HOME=str(root),
                          APPDATA=str(root), LOCALAPPDATA=str(root), DEBUG="false")
        os.chdir(root)
        try:
            result = asyncio.run(run(root, args.rounds, args.snapshots))
        finally:
            os.chdir(cwd)
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print({k: v for k, v in result.items() if k not in {"http_routes", "samples"}})
    print(len(result["http_routes"]), "routes")
    for row in result["samples"]:
        print(row["status"], row["median_ms"], row["path"])


if __name__ == "__main__":
    main()
