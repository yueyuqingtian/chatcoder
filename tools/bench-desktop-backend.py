"""plan-20261216-native-qa：对新临时资源或已解包副本核验载荷、桌面启动器及独立索引进程。"""
import argparse
import json
import os
import runpy
import shutil
import sqlite3
import subprocess
import tempfile
from contextlib import closing
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
PKG = runpy.run_path(str(TOOLS / "bench-native-package.py"))
digest = PKG["digest"]


def validate(package, unpacked):
    tmp = Path(tempfile.gettempdir()).resolve()
    assert package.parent == tmp / "chatcoder_rust_1216"
    assert package.name.startswith("backend-resources-")
    manifest = package / "backend-manifest.json"
    report = json.loads(manifest.read_text(encoding="utf8"))
    if unpacked:
        assert unpacked.is_relative_to(tmp) and unpacked.relative_to(tmp).parts[0].startswith(
            ("chatcoder_workbench_", "chatcoder_rust_", "chatcoder-candidate-", "chatcoder-synthetic-host-"))
    dist = unpacked / "resources/server" if unpacked else package / "dist"
    assert dist.resolve(strict=True) == dist
    expected, duplicates = {}, 0
    for item, fingerprint in report["files"].items():
        rel = Path(item)
        assert not rel.is_absolute() and ".." not in rel.parts
        if rel.parts[:4] == ("chatcoder-server", "_internal", "ms-playwright", ".links"):
            # 88b 的旧中间产物清单包含本机安装登记；部署与新打包都不得保留。
            assert unpacked, "请重新构建已排除浏览器本地登记的后端"
            continue
        if unpacked and rel.parts[0] == "chatcoder-index-worker":
            rel = Path("chatcoder-server", *rel.parts[1:])
        if rel in expected:
            duplicates += 1
            assert expected[rel] == fingerprint, f"runtime file collision: {rel}"
        expected[rel] = fingerprint
    files = {}
    for p in sorted(dist.rglob("*")):
        assert not p.is_symlink() and not p.is_junction()
        if p.is_file():
            PKG["verified_path"](p, dist)
            files[p.relative_to(dist)] = digest(p)
    assert files == expected, ("resource mismatch", len(expected), len(files))
    server = dist / "chatcoder-server"
    native = dist / "chatcoder-native"
    worker = server if unpacked else dist / "chatcoder-index-worker"
    print("verified:", len(files), "files,", duplicates, "shared identical inputs", flush=True)
    return server, native, worker / "chatcoder-index-worker.exe"


def integrity(db):
    assert db.is_file()
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as c:
        assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not c.execute("PRAGMA foreign_key_check").fetchall()


def main():
    if not __debug__ or os.name != "nt":
        raise SystemExit("Windows 和 Python 断言必需")
    p = argparse.ArgumentParser()
    p.add_argument("--package", type=Path, required=True)
    p.add_argument("--unpacked", type=Path)
    p.add_argument("--node", type=Path, required=True)
    args = p.parse_args()
    package = args.package.resolve(strict=True)
    unpacked = args.unpacked.resolve(strict=True) if args.unpacked else None
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-host-") as folder:
        tmp = Path(folder).resolve()
        assert tmp.name.startswith("chatcoder-synthetic-host-")
        if unpacked:
            # 先核对候选，再只复制后端载荷并复核。不能直接从冻结的目录版执行子进程。
            validate(package, unpacked)
            replica = tmp / "copy"
            shutil.copytree(unpacked / "resources/server", replica / "resources/server", symlinks=True)
            unpacked = replica
        server, native, worker = validate(package, unpacked)
        for sub in ("profile", "roaming", "local", "workspace", "uploads", "worker"):
            (tmp / sub).mkdir()
        env = PKG["COMMON"]["isolated_env"](tmp)
        env.update(CHATCODER_USER_CONFIG=str(tmp / "local/chatcoder/config.json"),
                   GIT_ALLOW_PROTOCOL="", GIT_TERMINAL_PROMPT="0", GIT_NO_LAZY_FETCH="1",
                   HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
                   NO_PROXY="127.0.0.1,localhost")
        opts = {"cwd": tmp, "env": env, "stdin": subprocess.DEVNULL,
                "creationflags": subprocess.CREATE_NO_WINDOW}
        runner = TOOLS / "backend-qa/desktop-backend.cjs"
        node = args.node.resolve(strict=True)
        assert node.name.lower() == "node.exe"
        subprocess.run([node, runner, server, native], check=True, timeout=220, **opts)
        integrity(tmp / "local/chatcoder/chatcoder.db")
        integrity(tmp / "synthetic-rust.db")
        if args.unpacked:
            integrity(tmp / "workspace/.chatcoder/index_state.db")
        ws = tmp / "worker"
        state = tmp / "state.db"
        (ws / "synthetic.py").write_text("def multiply(a, b):\n    return a * b\n", encoding="utf8")
        with (tmp / "worker.log").open("xb") as out:
            subprocess.run([worker, "--workspace", ws, "--state-db", state,
                            "--job-id", "fixture-only", "--force"],
                           check=True, stdout=out, stderr=subprocess.STDOUT, timeout=60, **opts)
        integrity(state)
        with closing(sqlite3.connect(state.as_uri() + "?mode=ro", uri=True)) as db:
            values = dict(db.execute("SELECT key,value FROM index_state"))
        assert values["status"] == "ready" and values["job_id"] == "fixture-only"
        assert int(values["files"]) == 1 and int(values["symbols"]) > 0
        print(f"PASS: desktop → native test → desktop; {4 if args.unpacked else 3} integrity/FK "
              "checks; index ready:",
              values["files"], "files,", values["symbols"], "symbols")


if __name__ == "__main__":
    main()
