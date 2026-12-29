"""仅供 bench-desktop-preflight.py 子进程使用；不创建监听端口，不运行外部任务。"""
import functools
import json
import os
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from time import perf_counter_ns
from unittest.mock import AsyncMock


def check_sandbox():
    assert __debug__ and sys.platform == "win32"
    base = Path(os.environ["TEMP"]).resolve()
    assert base.name.startswith("chatcoder-synthetic-boot-")
    assert Path.cwd().resolve() == base / "server"
    assert not Path(".env").exists() and not getattr(sys, "frozen", False)
    assert Path(os.environ["HOME"]).resolve() == base / "profile"
    assert os.environ["GIT_CONFIG_GLOBAL"] == os.devnull
    assert os.environ["GIT_ALLOW_PROTOCOL"] == ""
    return base / "server/chatcoder.db"


def visit(mode):
    database = check_sandbox()
    sys.path.insert(0, str(database.parent))
    import run_server
    import uvicorn

    assert run_server._resolve_data_dir() == database.parent
    assert database.exists() == (mode != "fresh")
    setup = run_server._setup_env
    record = {"case": mode, "passes": {}, "ms": {}, "sql": 0}
    entered = []

    def observe():
        setup()
        assert database == check_sandbox()
        from app.persistence import database as persistence
        from app.persistence import desktop_boot, migrations, seed
        from sqlalchemy import event

        assert Path(persistence.engine.url.database).resolve() == database

        @event.listens_for(persistence.engine.sync_engine, "before_cursor_execute")
        def count(*_):
            record["sql"] += 1

        if persistence.io_engine is not persistence.engine:
            event.listen(persistence.io_engine.sync_engine, "before_cursor_execute", count)

        def count_step(module, name):
            original = getattr(module, name)
            record["passes"][name] = 0
            record["ms"][name] = 0

            @functools.wraps(original)
            async def observed(*args, **kwargs):
                started = perf_counter_ns()
                record["passes"][name] += 1
                try:
                    if mode == "failure" and name == "run_migrations":
                        raise RuntimeError("synthetic startup failure")
                    if mode == "warning" and name == "run_migrations":
                        migrations.logger.warning("synthetic maintenance warning")
                    return await original(*args, **kwargs)
                finally:
                    record["ms"][name] += (perf_counter_ns() - started) / 1e6

            setattr(module, name, observed)

        count_step(persistence, "init_db")
        count_step(migrations, "run_migrations")
        count_step(seed, "seed")
        if mode == "repeat":
            # 同一源码对照，只关闭本轮预检复用。其余业务与候选一致。
            desktop_boot.StartupWatch.repeat = lambda _: True
            full = migrations._cleanup_legacy_notnull_columns

            async def legacy_cleanup(db, _catalog=None):
                return await full(db)

            migrations._cleanup_legacy_notnull_columns = legacy_cleanup
        elif mode == "web":
            async def no_desktop_preflight(_app, serve):
                await serve()
            desktop_boot.serve_after_preflight = no_desktop_preflight

    async def emulate(server):
        import httpx
        from app.auth.ta3 import session
        from app.orchestration.workflow import service as workflow
        from app.services import (
            scheduler_loop,
            skill_service,
            symbol_index_manager,
            workbuddy_checkin,
        )

        entered.append(True)
        application = server.config.app
        # 只运行数据库及恢复，外部扫描、调度等均为合成替身。不调用桌面服务或外部账号。
        session.validate_sessions = AsyncMock(return_value=None)
        skill_service.sync_scanned_skills = AsyncMock(return_value={})
        for service in (scheduler_loop, workbuddy_checkin, symbol_index_manager):
            service.start = AsyncMock(return_value=None)
            service.stop = AsyncMock(return_value=None)
        workflow.start_background = AsyncMock(return_value=None)
        workflow.stop_background = AsyncMock(return_value=None)

        if mode == "external":
            with closing(sqlite3.connect(database)) as c, c:
                c.execute("UPDATE tenants SET name='tmp' WHERE id=1")
                c.execute("UPDATE tenants SET name='默认租户' WHERE id=1")
        async with application.router.lifespan_context(application):
            assert not hasattr(application.state, "_desktop_preflight_once")
            workflow.start_background.assert_awaited_once()
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=application),
                                         base_url="http://127.0.0.1", trust_env=False) as client:
                health = await client.get("/api/health")
                assert health.status_code == 200
                assert Path(health.json()["database"]["path"]).resolve() == database
                activity = await client.get("/api/usage/stats?view=activity&days=371")
                assert activity.status_code == 200 and activity.json() == {"daily_all": []}
        workflow.stop_background.assert_awaited_once()

    run_server._setup_env = observe
    uvicorn.Server.serve = emulate
    try:
        run_server.main()
    except SystemExit as exc:
        if mode != "failure" or exc.code != 1:
            raise
    finally:
        run_server._release_instance_lock()
    assert len(entered) == int(mode != "failure")
    record["ms"] = {k: round(v, 3) for k, v in record["ms"].items()}
    expected = [1, 1, 0] if mode == "failure" else (
        [1] * 3 if mode in ("warm", "web", "reopen") else [2] * 3)
    assert list(record["passes"].values()) == expected, record
    if mode == "upgrade":
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as c:
            assert "side_kind" in {row[1] for row in c.execute("PRAGMA table_info(sessions)")}
            assert "ix_sessions_children" in {
                row[1] for row in c.execute("PRAGMA index_list(sessions)")
            }
    print("PREFLIGHT=" + json.dumps(record, separators=(",", ":")))


if __name__ == "__main__":
    visit(sys.argv[1])
