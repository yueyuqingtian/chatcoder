"""独立空白 Electron 应用实测 Windows 单实例交接。绝不加载用户安装包或产品入口。"""
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import time

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))


def run():
    if os.name != "nt" or not __debug__:
        raise RuntimeError("requires Windows with assertions enabled")
    binary = ROOT / "node_modules/electron/dist/electron.exe"
    assert binary.resolve(strict=True) == binary
    version = json.loads((ROOT / "node_modules/electron/package.json").read_text(encoding="utf8"))["version"]
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-lock-") as folder:
        root = Path(folder).resolve()
        assert root.name.startswith("chatcoder-synthetic-lock-")
        for name in ("app", "profile", "local", "roaming/chatcoder", "roaming/preview"):
            (root / name).mkdir(parents=True)
        app = root / "app"
        shutil.copyfile(TOOLS / "backend-qa/single-instance.cjs", app / "entry.cjs")
        (app / "package.json").write_text(json.dumps({"name": root.name, "version": "0.0.0",
                                                    "main": "entry.cjs"}), encoding="utf8")
        env = COMMON["isolated_env"](root)
        env.update(HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
                   GIT_ALLOW_PROTOCOL="", GIT_TERMINAL_PROMPT="0")
        opts = dict(cwd=app, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)

        def start(role):
            data = root / "roaming" / ("preview" if role == "separate" else "chatcoder")
            assert data.resolve(strict=True).is_relative_to(root)
            args = [binary, "--disable-background-networking", "--user-data-dir=" + str(data), app]
            return subprocess.Popen(args, env={**env, "CHATCODER_FIXTURE_ROLE": role}, **opts)

        def require_mark(name):
            marker = root / (name + ".json")
            assert marker.is_file(), name
            return json.loads(marker.read_text(encoding="utf8"))

        def once(role):
            with start(role) as child:
                try:
                    assert child.wait(timeout=25) == 0, (role, child.returncode)
                finally:
                    if child.poll() is None:
                        child.terminate()
            assert require_mark(role)["got"] == (role != "secondary")

        with start("primary") as main:
            try:
                deadline = time.monotonic() + 25
                while not (root / "primary.json").is_file():
                    assert main.poll() is None and time.monotonic() < deadline, ("primary", main.returncode)
                    time.sleep(.04)
                once("separate")
                assert main.poll() is None and not (root / "handover.json").exists()
                try:
                    once("secondary")
                except AssertionError:
                    print("primary", main.poll(), "events", sorted(p.name for p in root.glob("*.json")))
                    raise
                assert main.poll() is None
                (root / "release").touch(exist_ok=False)
                assert main.wait(timeout=15) == 0, ("main", main.returncode)
            finally:
                if main.poll() is None:
                    main.terminate()
        assert require_mark("primary")["ready"] and require_mark("handover")["received"]
        once("reopen")
        print("LOCK_JSON=" + json.dumps({"electron": version, "primary": True, "isolated": True,
                                          "secondaryRejected": True, "handover": True, "reopen": True}))


if __name__ == "__main__":
    run()
