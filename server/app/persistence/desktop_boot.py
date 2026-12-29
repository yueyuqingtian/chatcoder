"""桌面入口仍在监听前失败即退出；同一次启动只在 SQLite 未改变时省略重复操作。

data_version 仅在同一条独立连接前后对比。该连接不参与写入，也不跨启动复用。
首次建库、升级、恢复期间写入、警告、版本不可读等情形沿用完整第二轮。
"""
import logging
import os
import sqlite3
from pathlib import Path


class StartupWatch(logging.Filter):
    def __init__(self):
        super().__init__()
        self.connection = None
        self.warned = False

    def observe(self, url):
        if url.get_backend_name() != "sqlite" or not url.database or url.query:
            return
        try:
            db = Path(url.database)
            if not db.is_absolute() or not db.is_file() or db.is_symlink():
                return
            self.path = db
            self.identity = db.stat()
            self.connection = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=0.05)
            self.version = self._version()
            if self.version is None:
                self.close()
        except (OSError, ValueError, sqlite3.Error):
            self.close()

    def _version(self):
        row = self.connection.execute("PRAGMA data_version").fetchone()
        return row[0] if row else None

    def filter(self, record):
        if record.levelno >= logging.WARNING:
            self.warned = True
        return True

    def repeat(self):
        if self.connection is not None and not self.warned:
            try:
                same = os.path.samestat(self.identity, self.path.stat())
                if same and self._version() == self.version:
                    return False
            except (OSError, ValueError, sqlite3.Error):
                pass
        self.close()
        return True

    def close(self):
        if self.connection is not None:
            self.connection.close()
            self.connection = None


def take_startup_watch(app):
    watch = getattr(app.state, "_desktop_preflight_once", None)
    if not isinstance(watch, StartupWatch):
        return StartupWatch()
    del app.state._desktop_preflight_once
    return watch


async def serve_after_preflight(app, serve):
    """首轮不跳过、不捕获初始化异常；所有数据库操作与服务在同一事件循环内。"""
    from app.persistence import database, migrations, schema_catalog, seed

    watch = StartupWatch()
    watch.observe(database.engine.url)
    try:
        sources = (database.logger, migrations.logger, schema_catalog.logger, seed.logger)
        for source in sources:
            source.addFilter(watch)
        try:
            await database.init_db()
            async with database.async_session_factory() as db:
                result = await migrations.run_migrations(db)
            await seed.seed()
        finally:
            for source in sources:
                source.removeFilter(watch)
        if result.get("errors") != 0 or result.get("migrated") != 0:
            watch.close()
        if not watch.repeat():
            app.state._desktop_preflight_once = watch
        await serve()
    finally:
        watch.close()
        if getattr(app.state, "_desktop_preflight_once", None) is watch:
            del app.state._desktop_preflight_once
