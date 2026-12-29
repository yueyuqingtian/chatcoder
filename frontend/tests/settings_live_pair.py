"""隔离设置双端样本：固定程序名与脚本；复用后端差分环境，每轮临时空库。"""
from contextlib import closing, contextmanager
from hashlib import sha256
from pathlib import Path
from queue import Queue
from threading import Thread
import json
import runpy
import sqlite3
import subprocess
import sys
import sysconfig
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]

def emit(data):
    print("ui-replay:" + json.dumps(data, ensure_ascii=True), flush=True)


@contextmanager
def database(side, exe):
    """在临时工作目录分配独立数据库和回环服务，浏览器不接收端口。"""
    assert side in ("python", "rust") and exe.name == "chatcoder-server-rs.exe"
    sys.path.insert(0, str(ROOT / "tools" / "backend-qa"))
    import differential as qa
    import httpx

    assert qa.ROOT.parent.name.startswith("chatcoder-synthetic-") and Path.home().parent == qa.ROOT
    db = qa.SEED if side == "python" else qa.COPY
    assert not db.exists()
    with qa.start("fresh", {}, [str(exe), "--init-empty"], db):
        pass
    launch = ("import runpy,site,sys;site.addsitedir(sys.argv.pop(1));"
              "sys.argv.pop(0);runpy.run_path(sys.argv[0],run_name='__main__')")
    cmd = ([sys._base_executable, "-B", "-u", "-c", launch, sysconfig.get_path("purelib"), qa.__file__, "serve"]
           if side == "python" else [str(exe), "--writable"])
    with closing(sqlite3.connect(db)) as anchor:
        assert anchor.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"

        @contextmanager
        def start():
            with qa.start(side, {}, cmd, db) as url, httpx.Client(base_url=url, trust_env=False, timeout=10) as client:
                yield client

        yield start, anchor


@contextmanager
def isolated(case, side, exe, digest):
    assert side in ("python", "rust") and exe.name == "chatcoder-server-rs.exe"
    assert sha256(exe.read_bytes()).hexdigest() == digest.lower()
    scripts = {"roles": "role-directory-live.browser.py", "models": "setting-models-live.browser.py",
               "community": "installed/community-live.browser.py",
               "registration": "installed/cordis-register-live.py"}
    entry = HERE / scripts[case]
    common = runpy.run_path(str(ROOT / "tools" / "bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as folder:
        root = Path(folder).resolve() / "diff"
        common["source"](root, False)
        env = common["isolated_env"](root)
        env.pop("CHATCODER_QA_PROOF", None)
        # 此夹具永不请求社区服务。即使测试向临时配置写入地址，联网入口仍被显式关闭。
        if case == "community":
            env["CHATCODER_COMMUNITY_REPO"] = ""
            library = root / "synthetic-library"
            library.mkdir()
            env["CHATCODER_MICROAPP_ROOT"] = str(library)
        env.update(HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1", NO_PROXY="127.0.0.1,localhost")
        cmd = [str(ROOT / "server" / ".venv" / "Scripts" / "python.exe"), "-I", "-B", "-X", "utf8", "-u",
               str(entry), "--worker", side, "--exe", str(exe), "--sha256", digest]
        with subprocess.Popen(cmd, env=env, cwd=root / "server", text=True, encoding="utf8",
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as proc:
            answers = Queue()

            def read():
                for line in proc.stdout:
                    if line.startswith("ui-replay:"):
                        answers.put(json.loads(line[10:]))
                answers.put(None)

            def invoke(method):
                proc.stdin.write(json.dumps(method) + "\n")
                proc.stdin.flush()
                response = answers.get(timeout=30)
                assert response and response[0] == method
                return response[1]

            Thread(target=read, daemon=True).start()
            try:
                assert answers.get(timeout=90) == {"ready": side}
                yield invoke
            finally:
                proc.stdin.close()
                status = proc.wait(timeout=30)
            assert status == 0
