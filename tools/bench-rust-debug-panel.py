"""plan-20261216-86：只用临时目录下的占位文件做设置往返，不运行 Java 程序。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent


def case(exe: Path, reference: bool):
    sys.path.insert(0, str(TOOLS / "backend-qa"))
    import differential as qa
    import httpx

    assert qa.ROOT.parent.name.startswith("chatcoder-synthetic-")
    assert Path.home().parent == qa.ROOT
    db = qa.HERE / "qa_bench.db"
    assert not db.exists()
    project = qa.ROOT / "workspace"
    jdk = project / "demoJDK"
    (jdk / "bin").mkdir(parents=True)
    (jdk / "bin" / "java.exe").touch()
    cache = project / "cache"
    cache.mkdir()
    os.environ.update(CHATCODER_ARTHAS_JAVA_HOME=str(jdk), CHATCODER_ARTHAS_DIR=str(cache))
    results = []
    with qa.start("fresh", {}, [str(exe), "--init-empty"], db):
        pass
    if reference:
        stages = ["python"]
    else:
        stages = ["python", "rust", "readonly"]
    for label in stages:
        file = qa.ROOT / ("python.config.json" if label == "python" else "candidate.config.json")
        arguments = [sys.executable, "-u", "-B", qa.__file__, "serve"] if label == "python" else [str(exe)]
        if label == "rust":
            arguments.append("--writable")
        with qa.start(label, {}, arguments, db) as base:
            with httpx.Client(base_url=base + "/api/", trust_env=False, timeout=10) as client:
                route = "debug/arthas/config"
                if label == "readonly":
                    before = file.read_bytes()
                    assert client.post(route).json()["repo_mirror"] == "central"
                    assert client.put(route, json={"repo_mirror": "other"}).status_code == 403
                    assert before == file.read_bytes()
                    print("readonly: POST read + PUT denied + unchanged")
                    break
                rows = []
                before = file.read_bytes()
                value = client.post(route, json={}).json()
                assert value["java_home_resolved"] == str(jdk) and value["idle_timeout_sec"] == 900
                assert value["cache_dir"] == str(cache) and value["repo_mirror"] == "aliyun"
                assert file.read_bytes() == before
                rows.append(value)
                patch = {"java_home": str(jdk), "boot_jar": str(cache / "fake.jar"),
                         "http_port": 8131, "idle_timeout_sec": 17, "repo_mirror": " central ",
                         "arthas_dir": str(cache)}
                assert client.put(route, json=patch).json() == {"ok": True}
                stored = json.loads(file.read_bytes())
                after = client.post(route).json()
                if reference:
                    print("old Python returns ok but keeps defaults:", after["repo_mirror"] == "aliyun")
                    assert after["repo_mirror"] == "aliyun" and "arthas_repo_mirror" not in stored
                    return
                assert stored["other"]["kind"] == "do-not-change"
                assert stored["arthas_dir"] == str(cache) and "arthas_arthas_dir" not in stored
                assert after["repo_mirror"] == "central" and after["idle_timeout_sec"] == 60
                assert after["http_port"] == "8131" and after["java_home_source"] == "配置 arthas_java_home"
                rows.append(after)
                (cache / "arthas-boot.jar").write_bytes(b"PK" + bytes(51000))
                cached = client.post(route).json()
                assert cached["boot_jar_source"] == "本地缓存"
                rows.append(cached)
                (cache / "arthas-boot.jar").unlink()
                with ThreadPoolExecutor(3) as pool:
                    replies = list(pool.map(lambda body: client.put(route, json=body),
                                            [{"idle_timeout_sec": 120}, {"http_port": 8250}, {"repo_mirror": None}]))
                assert all(r.status_code == 200 and r.json()["ok"] for r in replies)
                old = file.read_bytes()
                assert client.put(route, json={"repo_mirror": "other", "http_port": "bad"}).status_code == 422
                assert file.read_bytes() == old
                final = client.post(route).json()
                assert final["idle_timeout_sec"] == 120 and final["http_port"] == "8250"
                assert final["repo_mirror"] == "central"
                rows.append(final)
                results.append(rows)
                print(label, "initial + patch + cache + 3-way merge + invalid: passed")
    assert results[0] == results[1]
    print("paired: all four response bodies equal")


def run():
    cli = argparse.ArgumentParser()
    cli.add_argument("--exe", type=Path, required=True)
    cli.add_argument("--case", action="store_true")
    cli.add_argument("--reference", action="store_true", help="仅在修复前的隔离 Python 快照上验证基线")
    args = cli.parse_args()
    exe = args.exe.resolve(strict=True)
    if args.case:
        return case(exe, args.reference)
    common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as name:
        root = Path(name).resolve() / "diff"
        common["source"](root, args.reference)
        env = common["isolated_env"](root)
        cmd = [sys.executable, "-B", "-u", str(Path(__file__).resolve()), "--case", "--exe", str(exe)]
        subprocess.run(cmd + (["--reference"] if args.reference else []), cwd=root / "server",
                       env=env, check=True, timeout=120)


if __name__ == "__main__":
    run()
