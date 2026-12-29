"""核对桌面后端来源、候选清单与实际部署文件；只读，不启动后台或桌面。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parent
HOST = runpy.run_path(str(TOOLS / "bench-desktop-backend.py"))
PACKAGE = HOST["PKG"]
HASH = PACKAGE["digest"]
HEX = re.compile("[0-9a-f]{64}")
PYTHON_DIRS = ("app/data", "app/resources", "vendor/desktop-core", "vendor/ms-playwright", "vendor/ripgrep")
RUST_DIRS = ("src", "sql", "assets")


def checked_files(root, entries):
    assert root.resolve(strict=True) == root and not root.is_junction() and not root.is_symlink()
    result = {}
    for path in sorted(set(entries)):
        PACKAGE["verified_path"](path, root)
        rel = path.relative_to(root)
        assert not set(rel.parts) & {".git", "__pycache__", ".links", "node_modules"}
        assert path.suffix.lower() not in {".pyc", ".pyo", ".wal", ".bak"}
        result[rel.as_posix()] = HASH(path)
    return {"count": len(result),
            "sha256": hashlib.sha256(json.dumps(result, sort_keys=True).encode()).hexdigest()}


def program_sources():
    src = ROOT / "server"
    assert (src / ".venv/Scripts/python.exe").samefile(sys.executable)
    files = [src / p for p in ("run_server.py", "chatcoder-server.spec", "chatcoder-index-worker.spec")]
    files.extend((src / "app").rglob("*.py"))
    for name in PYTHON_DIRS:
        assert (src / name).is_dir()
        files.extend(p for p in (src / name).rglob("*")
                     if p.is_file() and ".links" not in p.relative_to(src).parts)
    rust = ROOT / "server-rs"
    sources = [rust / p for p in ("Cargo.toml", "Cargo.lock", "contracts.tsv")]
    for name in RUST_DIRS:
        assert (rust / name).is_dir()
        sources.extend(p for p in (rust / name).rglob("*") if p.is_file())
    return {"python": checked_files(src, files), "rust": checked_files(rust, sources)}


def verify(package, sha, native, candidate, inputs):
    assert HEX.fullmatch(sha) and HEX.fullmatch(native)
    package = package.resolve(strict=True)
    tmp = Path(tempfile.gettempdir()).resolve()
    assert package.parent == tmp / "chatcoder_rust_1216"
    assert package.name.startswith("backend-resources-")
    manifest = package / "backend-manifest.json"
    assert not manifest.is_symlink() and HASH(manifest) == sha
    report = json.loads(manifest.read_bytes())
    assert report["source_fingerprint"] == inputs["python"]["sha256"]
    assert report["source_count"] == inputs["python"]["count"]
    outputs = report["files"]
    assert all(HEX.fullmatch(value) for value in outputs.values())
    assert outputs["chatcoder-native/chatcoder-server-rs.exe"] == native
    assert "chatcoder-server/chatcoder-server.exe" in outputs
    assert "chatcoder-index-worker/chatcoder-index-worker.exe" in outputs
    assert all(".links" not in Path(key).parts for key in outputs)
    staged = package / "source/server"
    files = [p for p in staged.rglob("*") if p.is_file() and "__pycache__" not in p.parts]
    assert checked_files(staged, files) == inputs["python"]
    HOST["validate"](package, None)
    proof = {
        "backendManifestSha256": sha, "files": len(outputs),
        "pythonExe": outputs["chatcoder-server/chatcoder-server.exe"],
        "indexExe": outputs["chatcoder-index-worker/chatcoder-index-worker.exe"],
        "nativeExe": native, "http": report["http"], "ws": report["ws"],
        "nativePending": report["pending"], "deployed": False,
    }
    if not candidate:
        return proof
    candidate = candidate.resolve(strict=True)
    assert candidate.parent == tmp and candidate.name.startswith("chatcoder-candidate-")
    unpacked = candidate / "staging/win-unpacked"
    meta = candidate / "candidate.json"
    assert not meta.is_symlink()
    summary = json.loads(meta.read_bytes())
    assert summary["type"] == "unsigned-win-unpacked" and summary["main"] == "electron/main.cjs"
    assert summary["backend"] == {
        "checked": True, "manifestSha256": sha,
        "entries": len(outputs), "excludedLocalLinks": 0,
    }
    # 不是只对照 candidate.json 里自报的摘要；合并 worker 后再次核完整的目录和每个文件。
    HOST["validate"](package, unpacked)
    proof["deployed"] = True
    proof["candidateSha256"] = HASH(meta)
    proof["frontendSourceSha256"] = summary["frontend"]["sourceSha256"]
    desktop = summary["desktop"]["files"]
    proof["startup"] = {}
    for source in ("electron/main.cjs", "electron/backend-runtime.cjs", "electron/native-preview.cjs"):
        assert HASH(ROOT / source) == desktop[source] == HASH(candidate / source)
        proof["startup"][source] = desktop[source]
    return proof


def main():
    if not __debug__ or os.name != "nt":
        raise SystemExit("Windows 与启用断言的 Python 必需")
    parser = argparse.ArgumentParser()
    parser.add_argument("--package", type=Path)
    parser.add_argument("--backend-sha")
    parser.add_argument("--native-sha")
    parser.add_argument("--candidate", type=Path)
    args = parser.parse_args()
    if args.package and (not args.backend_sha or not args.native_sha):
        parser.error("后端包需要两项独立 SHA256")
    if not args.package and any((args.backend_sha, args.native_sha, args.candidate)):
        parser.error("没有后端包只能做源文件预检")
    inputs = program_sources()
    result = {"inputs": inputs, "stage": None}
    if args.package:
        result["stage"] = verify(args.package, args.backend_sha, args.native_sha, args.candidate, inputs)
    print("STAGE_JSON=" + json.dumps(result))


if __name__ == "__main__":
    main()
