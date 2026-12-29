"""plan-20261217-db：同时启动官方 file 和 changed 两个子进程，共享合成项目、不共享测试库。"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import argparse
import json
import os
import runpy
import shutil
import subprocess
import sys
import tempfile
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
CASE = r"""
import asyncio
from hashlib import sha256
import os
from pathlib import Path
import tempfile
from time import monotonic

from app.persistence.database import engine

home = Path.cwd().resolve().parent
assert home.name.startswith("chatcoder-synthetic-lanes-")
assert Path.home() == home / "profile" and not Path(".env").exists()
name = os.environ["CHATCODER_LANE_TEST"]
assert name in ("file", "changed")
root = Path(tempfile.gettempdir()).resolve()
assert root.parent == home and root.name.startswith("chatcoder-test-lane-")
assert Path(engine.url.database).resolve() == root / "chatcoder_pytest.db"
assert "CHATCODER_ALLOW_REAL_DB_FOR_TESTS" not in os.environ


async def test_two_process_barrier():
    async with engine.begin() as conn:
        await conn.exec_driver_sql("INSERT INTO tenants(name,plan) VALUES (?,?)", (name, "test"))
    markers = home / "workspace"
    (markers / name).write_text(sha256(str(root).encode()).hexdigest(), encoding="ascii")
    deadline = monotonic() + 60
    while not all((markers / key).is_file() for key in ("changed", "file")):
        assert monotonic() < deadline
        await asyncio.sleep(.05)
    async with engine.connect() as conn:
        assert (await conn.exec_driver_sql("SELECT name FROM tenants")).scalars().all() == [name]
        assert (await conn.exec_driver_sql("PRAGMA foreign_keys")).scalar_one() == 1


async def test_next_case_is_clean():
    async with engine.connect() as conn:
        assert (await conn.exec_driver_sql("SELECT count(*) FROM tenants")).scalar_one() == 0
        assert (await conn.exec_driver_sql("PRAGMA integrity_check")).scalar_one() == "ok"
        assert not (await conn.exec_driver_sql("PRAGMA foreign_key_check")).first()
"""


def probe(pwsh):
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-lanes-") as folder:
        root = Path(folder).resolve()
        COMMON["source"](root, False)
        for name in ("profile", "local", "roaming", "workspace", "uploads"):
            (root / name).mkdir()
        work = root / "server"
        assert not (work / ".env").exists()
        for rel in ("scripts/test.ps1", "scripts/pytest_lane.py", "tests/conftest.py", "pyproject.toml"):
            (work / rel).parent.mkdir(exist_ok=True)
            shutil.copyfile(ROOT / "server" / rel, work / rel)
        child = work / "tests" / "nested path"
        child.mkdir()
        (child / "test_lane_pair.py").write_text(CASE, encoding="utf8")
        env = COMMON["isolated_env"](root)
        env["PATH"] = str(Path(sys.executable).parent) + os.pathsep + os.environ["PATH"]
        env.update(GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1",
                   PYTEST_DISABLE_PLUGIN_AUTOLOAD="1", PYTHONDONTWRITEBYTECODE="1",
                   PYTEST_ADDOPTS="-p pytest_asyncio.plugin -p no:cacheprovider",
                   CHATCODER_USER_CONFIG=str(root / "fixture.json"), HTTP_PROXY="http://127.0.0.1:1",
                   HTTPS_PROXY="http://127.0.0.1:1", NO_PROXY="127.0.0.1,localhost")
        subprocess.run(["git", "init", "-q"], cwd=root, env=env, check=True, timeout=30,
                       capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)

        def run(name):
            args = [str(pwsh), "-NoProfile", "-NonInteractive", "-File", "scripts/test.ps1", name]
            if name == "file":
                args.append("lane_pair")
            args.extend(["-TimeoutSec", "150"])
            start = perf_counter_ns()
            proc = subprocess.run(args, cwd=work, env=dict(env, CHATCODER_LANE_TEST=name), timeout=180,
                                  capture_output=True, stdin=subprocess.DEVNULL,
                                  creationflags=subprocess.CREATE_NO_WINDOW)
            elapsed = round((perf_counter_ns() - start) / 1e6, 3)
            raw = proc.stdout + proc.stderr
            try:
                receipt = raw.decode("utf8")
            except UnicodeDecodeError:
                # 中文 Windows 的重定向控制台仍可能输出 GBK，按实际编码读取。
                receipt = raw.decode("gb18030", "replace")
            if proc.returncode or "2 passed" not in receipt or "== 测试档位: " + name not in receipt:
                print(receipt[-1800:].replace(str(root), "<synthetic>"))
                raise RuntimeError(f"{name} 入口回归未通过")
            return {"mode": name, "passed": 2, "time_ms": elapsed}

        with ThreadPoolExecutor(max_workers=2) as pool:
            lanes = list(pool.map(run, ("file", "changed")))
        markers = {(root / "workspace" / key).read_text() for key in ("file", "changed")}
        assert len(markers) == 2 and all(len(m) == 64 for m in markers)
        assert not list(root.glob("chatcoder-test-lane-*"))
        assert not (root / "chatcoder_pytest.db").exists()
        return {"lanes": lanes, "different_db": True, "remaining_test_lanes": 0}


if __name__ == "__main__":
    if not __debug__ or os.name != "nt":
        raise SystemExit("需要 Windows PowerShell 7 与断言")
    cli = argparse.ArgumentParser()
    cli.add_argument("--pwsh", type=Path, default=shutil.which("pwsh"))
    arg = cli.parse_args()
    assert arg.pwsh and arg.pwsh.is_file()
    print("LANES_JSON=" + json.dumps(probe(arg.pwsh), separators=(",", ":")))
