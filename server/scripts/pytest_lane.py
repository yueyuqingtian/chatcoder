"""plan-20261217-db：官方测试入口的进程级临时库，不改应用数据库护栏。"""
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    # 必须在导入 pytest、Pydantic 配置和任何数据库模块前确定临时根。
    # 外层仅负责分配和回收目录，pytest 子进程退出后 Windows 文件句柄已释放。
    server = Path(__file__).resolve().parents[1]
    with tempfile.TemporaryDirectory(prefix="chatcoder-test-lane-") as folder:
        root = Path(folder).resolve()
        env = os.environ.copy()
        env.pop("CHATCODER_ALLOW_REAL_DB_FOR_TESTS", None)
        env.update(TMPDIR=str(root), TEMP=str(root), TMP=str(root),
                   DATABASE_URL="sqlite+aiosqlite:///" + (root / "chatcoder_pytest.db").as_posix())
        result = subprocess.run([sys.executable, "-m", "pytest", *sys.argv[1:]], env=env, cwd=server)
        return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
