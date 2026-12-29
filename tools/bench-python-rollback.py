"""本机合成数据：比较回滚预览的任务与消息数量读取。不运行实际回滚。"""
import argparse
import ast
import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
FILES = ("app/services/rollback_service.py",)
CASE = TOOLS / "backend-qa/python_rollback_case.py"
VIEWS = TOOLS / "backend-qa/python_rollback_view.py"
PRODUCTS = TOOLS / "backend-qa/python_product_case.py"
BASELINE = {
    "app/gateway/routers/turns.py": "c1dd3720f36e11aa120efd9f11f9509198074e14b94f0bb7a27a7c5eebade698",
    "app/services/rollback_actions.py": "c96f55db3d812775fc9fe1b6c10e3b0ba3d716590f4f69d26b8dc8e0c9b1932b",
    "app/services/rollback_review.py": "d573047942a1acaca730ad3dd6548633b15a5e286e4301d46ec929c27d20ed02",
}


def _function(source, name):
    body = next(n for n in ast.parse(source).body if isinstance(n, ast.AsyncFunctionDef) and n.name == name)
    return "\n".join(source.splitlines()[body.lineno - 1:body.end_lineno])


def _product_baseline(server, env):
    targets = (
        ("gateway/routers/turns.py", "gateway/routers/turn_activity.py",
         "list_session_products", "6da97b14cdbc07c7dc2583ce072379afe66676cdf4d503222bd9c26915e4ab77"),
        ("services/rollback_service.py", "services/rollback_review.py",
         "session_product_paths", "3ef4820a588d9241a8b4c822c9d6506100063f8ce4eef836b853aa2b48488b8c"),
        ("services/rollback_service.py", "services/rollback_diff.py",
         "turn_started_epoch", "8894e262cef17f79a99911c852140810a9cc972a42743bd310b9cf9dd7892046"),
    )
    originals = {}
    for before, current, name, sha in targets:
        if before not in originals:
            originals[before] = subprocess.check_output(
                ["git", "--no-optional-locks", "--no-lazy-fetch", "show", COMMON["BASE"] + ":server/app/" + before],
                cwd=Path.cwd(), env=env, timeout=30,
            ).decode("utf-8-sig")
        body = _function(originals[before], name)
        assert hashlib.sha256(body.encode()).hexdigest() == sha
        path = server / "app" / current
        source = path.read_text(encoding="utf-8-sig")
        fragment = _function(source, name)
        assert source.count(fragment) == 1
        path.write_text(source.replace(fragment, body), encoding="utf8")


def trial(root, version, position, rounds, *, views=False, baseline=None, products=False):
    lane = root / f"{position}-{version}"
    COMMON["source"](lane, False)
    server = lane / "server"
    assert not (server / ".env").exists()
    env = COMMON["isolated_env"](lane)
    env.update(WORKSPACE_ROOT=str(lane / "workspace"), GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1",
               GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1", GIT_OPTIONAL_LOCKS="0",
               HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
               NO_PROXY="localhost,127.0.0.1", GIT_ATTR_NOSYSTEM="1")
    for name in ("profile", "local", "roaming", "uploads", "workspace"):
        (lane / name).mkdir()
    if version == "A" and products:
        _product_baseline(server, env)
    elif version == "A":
        for path in BASELINE if baseline else FILES:
            if baseline:
                old = (baseline / "server" / path).read_bytes()
                if hashlib.sha256(old).hexdigest() != BASELINE[path]:
                    raise ValueError("112 号只读读取基准不匹配")
            else:
                ref = COMMON["BASE"] + ":server/" + path
                old = subprocess.check_output(["git", "--no-optional-locks", "--no-lazy-fetch", "show", ref],
                                              cwd=Path.cwd(), env=env, timeout=30)
            (server / path).write_bytes(old)
    case = PRODUCTS if products else (VIEWS if views else CASE)
    proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-u", str(case),
                           version, str(position), str(rounds)], cwd=server, env=env,
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=600,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if proc.returncode:
        error = proc.stderr.decode("utf8", "replace").replace(str(root), "<synthetic>")
        print(error[-1800:], file=sys.stderr)
        raise RuntimeError(f"trial {position} failed")
    lines = [s for s in proc.stdout.decode("utf8").splitlines() if s.startswith("RESULT=")]
    assert len(lines) == 1
    return json.loads(lines[0].split("=", 1)[1])


def main():
    if not __debug__:
        raise SystemExit("需启用断言")
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 201))
    parser.add_argument("--quick", action="store_true")
    cases = parser.add_mutually_exclusive_group()
    cases.add_argument("--products", action="store_true", help="合成会话产物列表与历史删除记录")
    cases.add_argument("--views", action="store_true", help="额外的只读预览和多轮审核场景")
    parser.add_argument("--views-baseline", type=Path, help="112 号同路径的拆分模块快照，要求精确 SHA")
    args = parser.parse_args()
    if args.views_baseline and not args.views:
        parser.error("--views-baseline 需要 --views")
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-rollback-") as folder:
        root = Path(folder).resolve()
        results = []
        for i, version in enumerate("AB" if args.quick else "ABBA"):
            data = trial(root, version, i, args.rounds, views=args.views, baseline=args.views_baseline,
                         products=args.products)
            if results:
                assert results[0]["contract"] == data["contract"]
            results.append(data)
            print("trial", i, version, data["timing"], flush=True)
        print("ROLLBACK_JSON=" + json.dumps(results))


if __name__ == "__main__":
    main()
