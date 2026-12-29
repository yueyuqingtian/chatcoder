"""本机合成工作区：比较 Python 协作差异的完整 HTTP 契约、SQL 与 Git 开销。"""
import argparse
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
FILES = ("app/services/collaboration_review.py", "app/gateway/routers/preview.py")
CASE = TOOLS / "backend-qa/python_comparison_case.py"


def trial(root, version, position, rounds, batch_baseline, pipeline_baseline=False):
    lane = root / f"{position}-{version}"
    COMMON["source"](lane, False)
    server = lane / "server"
    assert not (server / ".env").exists()
    env = COMMON["isolated_env"](lane)
    env.update(WORKSPACE_ROOT=str(root / "workspace"), GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1",
               GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1", GIT_OPTIONAL_LOCKS="0",
               HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
               NO_PROXY="localhost,127.0.0.1", GIT_ATTR_NOSYSTEM="1")
    for name in ("profile", "local", "roaming", "uploads"):
        (lane / name).mkdir()
    if version == "A" and not (batch_baseline or pipeline_baseline):
        for path in FILES:
            ref = COMMON["BASE"] + ":server/" + path
            old = subprocess.check_output(["git", "--no-optional-locks", "show", ref],
                                          cwd=Path.cwd(), env=env, timeout=30)
            (server / path).write_bytes(old)
    proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-u", str(CASE),
                           version, str(position), str(rounds), str(int(batch_baseline)),
                           str(int(pipeline_baseline))], cwd=server, env=env,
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
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 201))
    parser.add_argument("--quick", action="store_true")
    baseline = parser.add_mutually_exclusive_group()
    baseline.add_argument("--pipeline-baseline", action="store_true",
                          help="两方共用当前代码，A 关闭预热回到串行路径，B 按正常并行预算执行")
    baseline.add_argument("--batch-baseline", action="store_true",
                        help="基准保留第 34 轮 SQL/状态优化，只对照原双进程读对象与新双向协议")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-comparison-") as folder:
        root = Path(folder).resolve()
        (root / "workspace").mkdir()
        results = []
        for i, version in enumerate("AB" if args.quick else "ABBA"):
            data = trial(root, version, i, args.rounds, args.batch_baseline, args.pipeline_baseline)
            if results:
                assert results[0]["contract"] == data["contract"]
            results.append(data)
            print("trial", i, version, data["timing"], flush=True)
        print("PREVIEW_JSON=" + json.dumps(results))


if __name__ == "__main__":
    main()
