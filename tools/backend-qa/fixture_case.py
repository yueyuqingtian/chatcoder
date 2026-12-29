"""仅由 bench-pytest-fixture.py 在本次新建的合成库中调用。"""
import os
import tempfile
from pathlib import Path

import pytest
from app.persistence.database import engine

ROOT = Path(tempfile.gettempdir()).resolve()
assert ROOT.name.startswith("chatcoder-synthetic-pytest-")
assert Path.cwd().resolve() == ROOT / "server"
assert Path(engine.url.database).resolve() == ROOT / "chatcoder_pytest.db"
assert not (ROOT / "server/.env").exists()


@pytest.mark.parametrize("iteration", range(int(os.environ["CHATCODER_TEST_ROUNDS"]) + 1))
async def test_empty_rows_and_reused_ids(iteration):
    async with engine.begin() as db:
        assert (await db.exec_driver_sql("PRAGMA foreign_keys")).scalar_one() == 1
        assert not (await db.exec_driver_sql("SELECT 1 FROM tenants LIMIT 1")).first()
        assert not (await db.exec_driver_sql("SELECT 1 FROM projects LIMIT 1")).first()
        assert (await db.exec_driver_sql("SELECT 1 FROM sqlite_master "
                                         "WHERE name='idx_messages_window'")).scalar_one() == 1
        await db.exec_driver_sql("INSERT INTO tenants(name,plan) VALUES ('QA','test')")
        assert (await db.exec_driver_sql("SELECT id FROM tenants")).scalar_one() == 1
        await db.exec_driver_sql("INSERT INTO projects(name,path,pinned,archived,"
                                 "auto_scan_rules,is_worktree) VALUES ('qa',?,0,0,0,0)",
                                 (str(ROOT / f"fixture-{iteration}"),))


async def test_compat_setup():
    # 仅在全新临时测试进程中模拟上一次测试删掉表、字段与索引后的状态。
    async with engine.begin() as db:
        await db.exec_driver_sql("DROP INDEX idx_messages_window")
        await db.exec_driver_sql("ALTER TABLE sessions DROP COLUMN fork_info")
        await db.exec_driver_sql("DROP TABLE browser_history")


async def test_schema_repaired():
    async with engine.begin() as db:
        assert (await db.exec_driver_sql("PRAGMA foreign_keys")).scalar_one() == 1
        columns = await db.exec_driver_sql("PRAGMA table_info(sessions)")
        assert "fork_info" in {r[1] for r in columns}
        assert not (await db.exec_driver_sql("SELECT 1 FROM browser_history LIMIT 1")).first()
        assert (await db.exec_driver_sql("SELECT 1 FROM sqlite_master "
                                         "WHERE name='idx_messages_window'")).scalar_one() == 1
        assert not (await db.exec_driver_sql("PRAGMA foreign_key_check")).first()
