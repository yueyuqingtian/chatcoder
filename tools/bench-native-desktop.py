"""plan-20261216-native-qa：Windows 桌面 HTTP 仅使用自建内核替身和新库，绝不触碰真实桌面。"""

import argparse
import json
import os
import runpy
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from hashlib import sha256
from http.client import HTTPConnection
from pathlib import Path
from time import perf_counter, sleep

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
ORIGIN = "chatcoder-ui://workspace"
PROBE = "desktop/probe"
PICK = "utils/pick-directory"
REVEAL = "utils/open-path"
STATUS = "desktop/status"


def compile_fixture(tmp):
    csc = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    core = tmp / "desktop-core.exe"
    assert csc.is_file() and not core.exists()
    subprocess.run([csc, "/nologo", "/target:exe", "/out:" + str(core),
                    TOOLS / "backend-qa/synthetic_desktop.cs"],
                   cwd=tmp, env=COMMON["isolated_env"](tmp), check=True, timeout=30,
                   creationflags=subprocess.CREATE_NO_WINDOW)
    assert core.is_file() and not core.is_symlink() and core.resolve().parent == tmp
    return core


@contextmanager
def server(tmp, exe, mode, core, *, interactive=True, desktop=True):
    folder = tmp / mode
    folder.mkdir()
    (tmp / "fixture-only").write_text(mode, encoding="ascii")
    env = COMMON["isolated_env"](folder)
    env.update(CHATCODER_SQLITE=str(folder / "local.db"), CHATCODER_DESKTOP_CORE_EXE=str(core),
               CHATCODER_DESKTOP_INTERACTIVE="1" if interactive else "0", SERVER_PORT="0")
    if desktop:
        env["CHATCODER_DESKTOP_ORIGIN"] = ORIGIN
    with subprocess.Popen([exe, "--init-empty"], cwd=folder, env=env,
                          creationflags=subprocess.CREATE_NO_WINDOW,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc, ThreadPoolExecutor(1) as pool:
        try:
            hello = json.loads(pool.submit(proc.stdout.readline).result(timeout=15))
            assert hello["event"] == "ready" and hello["pid"] == proc.pid
            assert hello["engine"] == "rust" and 0 < hello["port"] <= 65535
            client = HTTPConnection("127.0.0.1", hello["port"], timeout=15)
            try:
                yield client
            finally:
                client.close()
        finally:
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=10)


def release_fixture(tmp, core):
    # Windows 关闭最后一个管道句柄后，替身可能还没退出。只等待本次新建的测试文件。
    assert tmp.name.startswith("chatcoder-synthetic-desktop-")
    assert core == tmp / "desktop-core.exe" and core.resolve(strict=True) == core
    deadline = perf_counter() + 5
    while True:
        try:
            core.unlink()
            return
        except PermissionError:
            if perf_counter() >= deadline:
                raise
            sleep(0.025)


def main():
    if os.name != "nt" or not __debug__:
        raise SystemExit("需要 Windows 与开启断言的 Python")
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--reveal-guards", action="store_true")
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    digest = sha256(exe.read_bytes()).hexdigest()
    counts, hot, first = {}, {}, {}

    def call(route, code=200, *, body=None, origin=ORIGIN):
        # 即使辅助脚本被改错，也不允许发送可实际打开目录选择器的请求。
        assert route != PICK or mode == "off"
        assert route != REVEAL or mode in ("off", "web", "absent")
        method = "POST" if route in (PROBE, PICK, REVEAL) else "GET"
        headers = {"Content-Type": "application/json"}
        if origin:
            headers["Origin"] = origin
        started = perf_counter()
        client.request(method, "/api/" + route, json.dumps(body) if body is not None else None, headers)
        response = client.getresponse()
        data = json.loads(response.read())
        elapsed = 1000 * (perf_counter() - started)
        assert response.status == code, (mode, route, code, response.status)
        key = f"{method} {route} {code}"
        counts[key] = counts.get(key, 0) + 1
        if mode == "normal" and code == 200:
            first.setdefault(f"{method} /api/{route}", round(elapsed, 3))
        if mode == "normal" and route in (STATUS, "update-check"):
            hot.setdefault(route, []).append(elapsed)
        return data

    with ExitStack() as cleanup:
        folder = cleanup.enter_context(tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-desktop-"))
        tmp = Path(folder).resolve()
        assert tmp.name.startswith("chatcoder-synthetic-desktop-")
        mock = compile_fixture(tmp)
        cleanup.callback(release_fixture, tmp, mock)
        for mode in ("absent", "off", "web", "old", "broken", "normal"):
            path = tmp / "missing/desktop-core.exe" if mode == "absent" else mock
            with server(tmp, exe, mode, path, interactive=mode != "off", desktop=mode != "web") as client:
                found = mode != "absent"
                expected = {"core_found": found, "core_path": str(mock) if found else "",
                            "running": False, "info": {}}
                assert call(STATUS) == expected
                assert call("update-check") == {"ok": True, "current": "0.4.0",
                                                "latest": None, "has_update": False}
                if args.reveal_guards and mode in ("off", "web", "absent"):
                    # 环境未配置目录根；目标也始终不存在。正向定位只在 Rust 替身闭包中验收。
                    fake = {"path": str(tmp / "never-created" / "missing.txt")}
                    call(REVEAL, 403, body=fake, origin=None)
                    call(REVEAL, 403, body=fake)
                if mode in ("absent", "broken"):
                    call(PROBE, 400)
                    assert call(STATUS) == expected
                elif mode == "off":
                    call(PROBE, 403)
                    assert call(PICK, body={"initial": "", "title": ""})["unsupported"]
                    call(PICK, 422, body={"title": 123})
                    call(PICK, 403, origin=None)
                elif mode == "web":
                    call(PROBE, 403)
                else:
                    call(PROBE, 403, origin=None)
                    call(PROBE, 403, origin="http://127.0.0.1:5173")
                    assert call(STATUS) == expected
                    for n in (1, 2):
                        assert call(PROBE) == {"ok": True,
                                              "info": {"synthetic": True, "counter": n},
                                              "calib": {} if mode == "old" else {"simulated": True}}
                    expected["running"] = True
                    assert call(STATUS) == expected
                    if mode == "normal":
                        for _ in range(20):
                            assert call(STATUS) == expected
                            assert call("update-check")["current"] == "0.4.0"
    assert sha256(exe.read_bytes()).hexdigest() == digest
    print(json.dumps({"exe_sha256": digest, "cases": counts, "normal_first_ms": first,
                      "last20_p95_ms": {k: round(sorted(v[-20:])[18], 3) for k, v in hot.items()}}))


if __name__ == "__main__":
    main()
