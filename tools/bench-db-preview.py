"""回滚预览只读压力测试：独立目录和新建合成 SQLite；不启动服务或执行回滚。"""
import argparse
import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
CASE = TOOLS / "backend-qa/python_preview_db.py"
OLD = "40257514123bb5811a7b894ca831ff1db0089427608689f5e8a8e9a646db0e2e"


def _lock_original(lane, baseline):
    # 前一阶段的预览和变更聚合不回退；只恢复 lock 两个调用点。
    path = Path("server/app/persistence/database.py")
    raw = (baseline / path).read_bytes().replace(b"\r\n", b"\n")
    if hashlib.sha256(raw).hexdigest() != "09b835fca0956924b420be2eda301cff43e0315daada9d4f769daa8e81dbd777":
        raise ValueError("撤销卡数据库基准不符")
    (lane / path).write_bytes(raw)
    helpers = runpy.run_path(str(TOOLS / "bench-python-read-pool.py"))
    for module, name, digest in (
        ("rollback_review", "visible_change_turns", "2e6dd92be21a455d212db7cef3774c663ade35c4b8bea44edb1aabb12e4b61c0"),
        ("rollback_actions", "revert_lock", "581a60e8ca6dc92db9aa01e44a8add6aa4ba361e44fe685c93e90fdd651756a6"),
    ):
        path = Path(f"server/app/services/{module}.py")
        old = helpers["fragment"]((baseline / path).read_text(encoding="utf8"), name)
        source = (lane / path).read_text(encoding="utf8")
        (lane / path).write_text(helpers["replace"](source, name, old, digest), encoding="utf8")


def trial(root: Path, position: int, version: str, baseline: Path, rounds: int, locks=False):
    lane = root / f"{position}-{version}"
    COMMON["source"](lane, False)
    work = lane / "server"
    env = COMMON["isolated_env"](lane)
    env.update(WORKSPACE_ROOT=str(lane / "workspace"), GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1",
               GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1", GIT_OPTIONAL_LOCKS="0",
               HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
               NO_PROXY="localhost,127.0.0.1", GIT_ATTR_NOSYSTEM="1")
    for name in ("profile", "local", "roaming", "uploads", "workspace"):
        (lane / name).mkdir()
    if version == "A" and locks:
        _lock_original(lane, baseline)
    elif version == "A":
        path = Path("server/app/services/rollback_actions.py")
        prior = (baseline / path).read_bytes().replace(b"\r\n", b"\n")
        if hashlib.sha256(prior).hexdigest() != OLD:
            raise ValueError("预览基准 SHA-256 与本次比对约定不符")
        (lane / path).write_bytes(prior)
    case = CASE.with_name("python_revert_view.py") if locks else CASE
    proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-u", str(case),
                           version, str(position), str(rounds)], cwd=work, env=env,
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=600,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if proc.returncode:
        error = proc.stderr.decode("utf8", "replace").replace(str(root), "<synthetic>")
        print(error[-1600:], file=sys.stderr)
        raise RuntimeError(f"预览比对第 {position} 槽失败")
    results = [s for s in proc.stdout.decode("utf8").splitlines() if s.startswith("RESULT=")]
    assert len(results) == 1
    return json.loads(results[0].split("=", 1)[1])


def main():
    if not __debug__:
        raise SystemExit("需启用断言")
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", type=Path, required=True)
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 101))
    parser.add_argument("--quick", action="store_true")
    parser.add_argument("--lock", action="store_true", help="只比较 GET 撤销顺序卡的首末行投影")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-preview-db-") as folder:
        rows = []
        for pos, version in enumerate("AB" if args.quick else "ABBA"):
            result = trial(Path(folder).resolve(), pos, version, args.baseline, args.rounds, args.lock)
            if rows:
                assert result["contract"] == rows[0]["contract"]
            rows.append(result)
            print("trial", pos, version, result["timing"], flush=True)
        print("PREVIEW_JSON=" + json.dumps(rows))


if __name__ == "__main__":
    main()
