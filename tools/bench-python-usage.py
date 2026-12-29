"""本机合成数据：比较 Python 用量分析、活动热图与调用明细的契约、查询与延迟。"""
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
FILES = {
    "app/gateway/routers/usage.py": "4734e1d6e4538742159e33efd45001122fe154f77beef27ad84f1e23f07e18f3",
    "app/services/usage_service.py": "e2d84f73ff72b7880d1ccbd176c0baf400715595d7dc5014a6738bf1ad100cbf",
}
STREAM_FILES = {
    "app/gateway/routers/usage.py": "9331acbad0d94b39d5ff6eaff3e07ae094ec976a3a43f3b9ae81fde30385e4dd",
    "app/services/usage_service.py": "759b0957b489ea2d2e28e6222acb46a11d0b40914340b064a8df1f0a021ea9ff",
}
ROLLUP_FILES = {
    "app/services/usage_service.py": "10b6de830ba846931eb272ddc27ec08e37fe24561719f9f0e538b0abe4816d72",
    "app/gateway/routers/usage.py": "633495df6d714ed9d44ee75654e6d33acb8ada8346cac229e9bb155ceabbf411",
    "app/services/usage_rollup.py": "756fffa3d26bf894e9ce2c3c09496a2f69ac133df9ad7c4e3b71ff4a0454c07f",
}
CASE = TOOLS / "backend-qa/python_usage_case.py"


def trial(root, version, position, rounds, baseline, stream=None, compare_index=False, history=None, rollup=None, pool=None):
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
    if version == "A" and pool:
        path = "app/persistence/database.py"
        raw = (pool / "server" / path).read_bytes().replace(b"\r\n", b"\n")
        if hashlib.sha256(raw).hexdigest() != "2f1a4443608019726ab397c47010394d6c4c1031c211bf42ff1f52060358d23c":
            raise ValueError("明细连接池基线不符")
        (server / path).write_bytes(raw)
    if version == "A" and not (compare_index or pool):
        files = STREAM_FILES if stream else FILES
        if history:
            service = "app/services/usage_service.py"
            files = {service: STREAM_FILES[service]}
        if rollup:
            files = ROLLUP_FILES
        baseline = rollup or history or stream or baseline
        for path, digest in files.items():
            if baseline is None:
                ref = COMMON["BASE"] + ":server/" + path
                old = subprocess.check_output(["git", "--no-optional-locks", "show", ref],
                                              cwd=Path.cwd(), env=env, timeout=30)
            else:
                old = (baseline / "server" / path).read_bytes()
                if rollup:
                    old = old.replace(b"\r\n", b"\n")  # 跨 Windows / LF 工作树校验同一内容
                if hashlib.sha256(old).hexdigest() != digest:
                    raise ValueError("基准文件校验不通过")
            (server / path).write_bytes(old)
    method = "4" if pool else "3" if rollup else "2" if history else str(int(compare_index))
    proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-u", str(CASE),
                           version, str(position), str(rounds), method], cwd=server, env=env,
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
        raise SystemExit("需要启用断言")
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 201))
    parser.add_argument("--quick", action="store_true")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--record-baseline", type=Path, help="比较明细 IO 连接与借用空闲席位，附带并发审计卡片")
    group.add_argument("--rollup-baseline", type=Path, help="同版迁移后比对用量汇总；基线为升级前 120 号三文件快照")
    group.add_argument("--history-baseline", type=Path, help="输入原 110 服务模块目录，比对同一迁移后的估算读取")
    group.add_argument("--compare-index", action="store_true", help="同版读接口，合成新库开启或不建历史流水复合索引")
    group.add_argument("--stream-baseline", type=Path, help="108 号原始投影基准副本根目录（两文件须匹配）")
    group.add_argument("--baseline", type=Path, help="可选：95 号两个原始模块的精确副本根目录；默认 git 基准")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-usage-") as folder:
        root = Path(folder).resolve()
        results = []
        for i, version in enumerate("AB" if args.quick else "ABBA"):
            data = trial(root, version, i, args.rounds, args.baseline, args.stream_baseline,
                         args.compare_index, args.history_baseline, args.rollup_baseline, args.record_baseline)
            if results:
                if results[0]["contract"] != data["contract"]:
                    raise AssertionError("统计或明细返回内容发生变化")
            results.append(data)
            print("trial", i, version, data["timing"], flush=True)
        print("USAGE_JSON=" + json.dumps(results))


if __name__ == "__main__":
    main()
