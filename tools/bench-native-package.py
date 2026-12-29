"""plan-20261216-native-qa：隔离构建桌面后端三件套，不触碰现有 dist 或用户配置。"""
import argparse
import json
import os
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
from hashlib import file_digest, sha256
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
BINARY = "chatcoder-server-rs.exe"


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def verified_path(path, base):
    assert path.is_relative_to(base)
    part = path
    while part != base:
        assert not part.is_symlink() and not part.is_junction(), part.name
        part = part.parent
    assert path.resolve(strict=True) == path and path.is_file()
    forbidden = {".db", ".sqlite", ".sqlite3", ".log", ".pem", ".key", ".p12", ".pfx"}
    if path.relative_to(base).as_posix() == "chatcoder-server/_internal/certifi/cacert.pem":
        # 只允许锁定依赖 certifi 的公开 CA 数据原件，其他 PEM 与私钥一律拦截。
        ca = ROOT / "server/.venv/Lib/site-packages/certifi/cacert.pem"
        assert ca.is_file() and digest(path) == digest(ca)
    else:
        assert path.suffix.lower() not in forbidden
    assert not any(piece.lower().startswith(".env") for piece in path.relative_to(base).parts)
    assert ".links" not in path.relative_to(base).parts


def registry(exe, env, work):
    manifest = ROOT / "server-rs/contracts.tsv"
    lines = manifest.read_text(encoding="utf8").splitlines()[1:]
    expected = [" ".join(row.split("\t")[:2]) for row in lines]
    run = subprocess.run([exe, "--routes"], check=True, timeout=30, cwd=work, env=env,
                         stdin=subprocess.DEVNULL, capture_output=True,
                         creationflags=subprocess.CREATE_NO_WINDOW)
    report = json.loads(run.stdout)
    active = {row["method"] + " " + row["path"] for row in report["routes"]}
    assert report["engine"] == "rust"
    assert len(active) == report["registered"] == len(report["routes"])
    assert len(expected) == report["reference"] == len(set(expected)) and active <= set(expected)
    ws = sum(1 for key in active if key.startswith("WS "))
    return {"reference": len(expected), "registered": len(active),
            "extensions": report["extensions"], "registeredHTTP": len(active) - ws,
            "registeredWS": ws, "pending": [key for key in expected if key not in active],
            "readiness": "仅按实际注册关系生成，不代表已验证行为或生产可用"}


def stage(root, include):
    folder = root / "source/server"
    folder.mkdir(parents=True)
    src = (ROOT / "server").resolve(strict=True)
    assert (src / ".venv/Scripts/python.exe").samefile(sys.executable)
    entries = [src / p for p in ("run_server.py", "chatcoder-server.spec",
                                 "chatcoder-index-worker.spec")]
    entries += sorted((src / "app").rglob("*.py"))
    for name in ("app/data", "app/resources", "vendor/desktop-core", "vendor/ms-playwright",
                 "vendor/ripgrep"):
        assert (src / name).is_dir()
        entries.extend(sorted(x for x in (src / name).rglob("*")
                              if x.is_file() and ".links" not in x.relative_to(src).parts))
    for source in sorted(set(entries)):
        verified_path(source, src)
        rel = source.relative_to(src)
        target = folder / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        include[rel.as_posix()] = digest(source)
        assert include[rel.as_posix()] == digest(target)
    return folder


def build(root, exe, expected):
    env = COMMON["isolated_env"](root)
    env.update(PYINSTALLER_CONFIG_DIR=str(root / "pyi-cache"), PYTHONDONTWRITEBYTECODE="1",
               PIP_NO_INDEX="1", PYINSTALLER_STRICT_UNPACK_MODE="1")
    fingerprints = {}
    src = stage(root, fingerprints)
    dist = root / "dist"
    native = dist / "chatcoder-native"
    native.mkdir(parents=True)
    assert digest(exe) == expected
    shutil.copyfile(exe, native / BINARY)
    assert digest(native / BINARY) == expected
    coverage = registry(native / BINARY, env, src)
    (native / "coverage.json").write_text(json.dumps(coverage, ensure_ascii=False,
                                                    indent=2) + "\n", encoding="utf8")
    print("staged:", len(fingerprints), "inputs;", coverage["registeredHTTP"],
          "HTTP;", coverage["registeredWS"], "WS", flush=True)
    for name in ("chatcoder-server", "chatcoder-index-worker"):
        log = root / f"{name}.build.log"
        with log.open("xb") as out:
            run = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-m", "PyInstaller",
                                  "--distpath", dist, "--workpath", root / "build",
                                  "--clean", f"{name}.spec"],
                                 check=False, cwd=src, env=env, stdin=subprocess.DEVNULL, stdout=out,
                                 stderr=subprocess.STDOUT, timeout=900,
                                 creationflags=subprocess.CREATE_NO_WINDOW)
        assert run.returncode == 0, f"{name} failed: inspect private build log"
        assert (dist / name / f"{name}.exe").stat().st_size > 0
        print("built:", name, flush=True)
    manifest_for(root, coverage, fingerprints)


def manifest_for(root, coverage, fingerprints):
    dist = root / "dist"
    assert not (root / "backend-manifest.json").exists()
    internal = dist / "chatcoder-server/_internal"
    worker = dist / "chatcoder-index-worker"
    assert not (worker / "_internal").exists()
    assert (worker / "_index_runtime/base_library.zip").is_file()
    assert (internal / "base_library.zip").is_file()
    assert (internal / "desktop-core/desktop-core.exe").is_file()
    assert (internal / "ripgrep/rg.exe").is_file()
    assert any((path / "chrome-win64/chrome.exe").is_file()
               and (path / "INSTALLATION_COMPLETE").is_file()
               for path in (internal / "ms-playwright").glob("chromium-*"))
    assert all(digest(ROOT / "server" / rel) == value for rel, value in fingerprints.items())
    outputs = {}
    for p in sorted(dist.rglob("*")):
        assert not p.is_symlink() and not p.is_junction()
        if p.is_file():
            verified_path(p, dist)
            outputs[p.relative_to(dist).as_posix()] = digest(p)
    deployed = {name.replace("chatcoder-index-worker/", "chatcoder-server/", 1)
                if name.startswith("chatcoder-index-worker/") else name for name in outputs}
    assert len(deployed) == len(outputs), "主程序与索引进程部署路径冲突"
    meta = {"source_count": len(fingerprints), "source_fingerprint": sha256(json.dumps(
        fingerprints, sort_keys=True).encode()).hexdigest(), "files": outputs,
        "http": coverage["registeredHTTP"], "ws": coverage["registeredWS"],
        "pending": len(coverage["pending"])}
    manifest = root / "backend-manifest.json"
    manifest.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    print("PASS:", len(outputs), "files; backend-manifest SHA256", digest(manifest))
    print("BACKEND_ROOT=" + str(dist))


def main():
    if os.name != "nt" or not __debug__:
        raise SystemExit("需要 Windows 和启用断言的 Python")
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--sha256", required=True, type=str)
    parser.add_argument("--tag", required=True, type=str)
    args = parser.parse_args()
    assert re.fullmatch("[a-zA-Z0-9-]{1,36}", args.tag)
    assert re.fullmatch("[a-fA-F0-9]{64}", args.sha256)
    exe = args.exe.resolve(strict=True)
    assert exe.name == BINARY and exe.is_file()
    parent = Path(tempfile.gettempdir()).resolve() / "chatcoder_rust_1216"
    parent.mkdir(exist_ok=True)
    assert parent.resolve(strict=True) == parent
    slot = parent / ("backend-resources-" + args.tag)
    slot.mkdir(exist_ok=False)
    assert slot.resolve() == slot
    build(slot, exe, args.sha256.lower())


if __name__ == "__main__":
    main()
