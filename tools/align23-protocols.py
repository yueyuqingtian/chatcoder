"""在独立临时目录复验本批 Rust 测试程序的供应商协议，不读取或变更桌面资料。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("test_exe", type=Path)
    cli.add_argument("sha256")
    args = cli.parse_args()
    exe = args.test_exe.resolve(strict=True)
    if hashlib.sha256(exe.read_bytes()).hexdigest() != args.sha256.lower():
        raise ValueError("测试程序已变化，请重新编译后核对")
    tools = Path(__file__).resolve().parent
    results = {}
    with tempfile.TemporaryDirectory(prefix="align23-model-") as tmp:
        base = Path(tmp).resolve()
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("CHATCODER_", "CC_TEST_"))
               and k.upper() not in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY")}
        env.update({k: str(base) for k in ("TEMP", "TMP", "USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA")})
        env.update(NO_PROXY="127.0.0.1,localhost", PYTHONUTF8="1")
        for fixture in ("byok-tls", "ta3-tls", "workbuddy-tls", "trae-tls", "kiro-tls", "antigravity-tls", "byok-protocols"):
            script = tools / ("bench-" + fixture + ".py")
            result = subprocess.run([sys.executable, "-I", "-B", str(script), str(exe), str(base / fixture)],
                                    cwd=base, env=env, capture_output=True, timeout=150)
            report = base / fixture / "report.json"
            results[fixture] = {"exit": result.returncode, "report": report.exists()}
            if fixture == "byok-protocols" and report.exists():
                data = json.loads(report.read_text(encoding="utf-8"))
                results[fixture].update(recovery=data["recovery"], count=len(data["requests"]),
                                        bad=[r["protocol"] for r in data["requests"] if not r["system_ok"]])
        mcp = subprocess.run([str(exe), "--ignored", "--exact",
                              "mcp_runtime::mcp_loopback::tests::authorized_single_loopback_round_trip"],
                             cwd=base, env=env, capture_output=True, timeout=45)
        results["mcp"] = {"exit": mcp.returncode, "report": b"1 passed" in mcp.stdout}
    print(json.dumps({"test_exe_sha256": args.sha256.lower(), "tests": results}, ensure_ascii=False))
    return int(any(r["exit"] or not r["report"] for r in results.values()))


if __name__ == "__main__":
    raise SystemExit(main())
