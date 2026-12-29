"""plan-20261217-db：只复制由模型全新创建的空 SQLite 文件，不复制任何运行中的表或行。"""
from contextlib import closing
from functools import lru_cache
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory

from sqlalchemy import create_engine
from sqlalchemy.engine import URL
from sqlalchemy.pool import NullPool

from app.persistence import models  # noqa: F401  注册全部模型
from app.persistence.database import Base


@lru_cache(maxsize=1)
def _image(signature: tuple) -> bytes:
    # 测试模块若另加表、列、索引或约束，用新签名重建。连接池、文件和 Session 均不共享。
    with TemporaryDirectory(prefix="chatcoder-empty-schema-") as root:
        path = Path(root) / "blank.db"
        engine = create_engine(URL.create("sqlite+pysqlite", database=str(path)), poolclass=NullPool)
        try:
            with engine.begin() as conn:
                Base.metadata.create_all(conn)
        finally:
            engine.dispose()
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
            quote = engine.dialect.identifier_preparer.quote_identifier
            for table, *_ in signature:
                if db.execute(f"SELECT 1 FROM {quote(table.name)} LIMIT 1").fetchone():
                    raise RuntimeError("空白库不允许初始数据")
        return path.read_bytes()


def empty_database(tmp_path: Path, filename: str) -> Path:
    """为每个测试提供独立可写的文件；既有文件或链接不覆盖。"""
    if not filename or Path(filename).name != filename or filename in (".", ".."):
        raise ValueError("只接受库文件名")
    signature = tuple((table, tuple(table.columns), frozenset(table.indexes), frozenset(table.constraints))
                      for table in Base.metadata.tables.values())
    image = _image(signature)
    path = tmp_path / filename
    with path.open("xb") as target:
        target.write(image)
    return path
