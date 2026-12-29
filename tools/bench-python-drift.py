"""本机合成工作区：比较 Python 工作流漂移的 HTTP 契约、查询与磁盘工作量。"""
import argparse
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
FILES = ("app/orchestration/workflow/runtime.py", "app/orchestration/workflow/drift.py",
         "app/gateway/routers/workflows.py")
CASE = TOOLS / "backend-qa/python_drift_case.py"


def trial(root, version, position, rounds):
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
    if version == "A":
        for path in FILES:
            ref = COMMON["BASE"] + ":server/" + path
            old = subprocess.check_output(["git", "--no-optional-locks", "show", ref],
                                          cwd=Path.cwd(), env=env, timeout=30)
            (server / path).write_bytes(old)
    proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-u", str(CASE),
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
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 201))
    parser.add_argument("--quick", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-drift-") as folder:
        root = Path(folder).resolve()
        results = []
        for i, version in enumerate("AB" if args.quick else "ABBA"):
            data = trial(root, version, i, args.rounds)
            if results:
                assert results[0]["contract"] == data["contract"]
            results.append(data)
            print("trial", i, version, data["timing"], flush=True)
        print("DRIFT_JSON=" + json.dumps(results))


if __name__ == "__main__":
    main()
