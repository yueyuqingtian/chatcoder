"""plan-20261216-native-qa：仅从本轮私有普通包复制构建 NSIS；解出内嵌 7z，绝不运行安装器。"""
import argparse
import json
import mmap
import os
import re
import runpy
import shutil
import struct
import subprocess
import tempfile
import zlib
from pathlib import Path, PureWindowsPath

TOOLS = Path(__file__).resolve().parent
HOST = runpy.run_path(str(TOOLS / "bench-desktop-backend.py"))
PKG = HOST["PKG"]
DIGEST = PKG["digest"]
SIG = b"7z\xbc\xaf\x27\x1c"


def inspect(folder):
    assert folder.resolve(strict=True) == folder
    entries = {}
    for p in sorted(folder.rglob("*")):
        rel = p.relative_to(folder)
        assert not p.is_symlink() and not p.is_junction()
        assert not any(part.lower().startswith(".env") for part in rel.parts)
        assert p.resolve(strict=True) == p
        if p.is_file():
            entries[rel.as_posix()] = DIGEST(p)
    assert {"chatcoder.exe", "resources/app.asar", "resources/frontend/index.html"} <= entries.keys()
    return entries


def archive_at(data, start):
    if start + 32 > len(data) or data[start + 6] != 0:
        return None
    crc, offset, size, final = struct.unpack_from("<IQQI", data, start + 8)
    if crc != zlib.crc32(data[start + 12:start + 32]) or size > 64 * 1024 * 1024:
        return None
    head = start + 32 + offset
    if head + size > len(data):
        return None
    if zlib.crc32(data[head:head + size]) != final:
        return None
    return head + size


def extract_payload(setup, dest):
    # 7z 起始头和末端元数据必须分别通过 CRC；拒绝依靠文件名或魔数猜测。
    with setup.open("rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
        assert data[:2] == b"MZ"
        pe = struct.unpack_from("<I", data, 60)[0]
        assert data[pe:pe + 4] == b"PE\x00\x00"
        optional = pe + 24
        kind = struct.unpack_from("<H", data, optional)[0]
        table = optional + {0x10B: 96, 0x20B: 112}[kind]
        assert struct.unpack_from("<II", data, table + 4 * 8) == (0, 0), "QA 候选不应附带签名"
        pos, found = 0, []
        while (pos := data.find(SIG, pos)) >= 0:
            end = archive_at(data, pos)
            if end and end - pos > 32 * 1024 * 1024:
                found.append((pos, end))
            pos += 6
        assert len(found) == 1, ("7z payload count", len(found))
        begin, end = found[0]
        with dest.open("xb") as out:
            for offset in range(begin, end, 1024 * 1024):
                out.write(data[offset:min(end, offset + 1024 * 1024)])
    print("payload bytes:", dest.stat().st_size, flush=True)


def cached(cache, name, pattern):
    choices = [p for p in (cache / name).glob(pattern) if p.is_file()]
    assert len(choices) == 1, f"需要本机已缓存的唯一工具：{name}"
    asset = choices[0]
    assert asset.resolve() == asset and asset.is_relative_to(cache)
    return asset


def isolated_env(work):
    cache = Path(os.environ["LOCALAPPDATA"]).resolve() / "electron-builder/Cache"
    nsis = cached(cache, "nsis-3.0.4.1", "*/makensis.exe").parent
    bundles = [p.parent for p in (cache / "nsis-resources-3.4.1").glob("*/plugins")]
    assert len(bundles) == 1 and bundles[0].resolve() == bundles[0]
    seven = cached(cache, "7zip@1.0.0", "7zip-win-x64-*/bin/7za.exe")
    env = PKG["COMMON"]["isolated_env"](work)
    env.update(ELECTRON_BUILDER_7ZIP_PATH=str(seven), ELECTRON_BUILDER_NSIS_DIR=str(nsis),
               ELECTRON_BUILDER_NSIS_RESOURCES_DIR=str(bundles[0]),
               ELECTRON_BUILDER_CACHE=str(work / "cache"), CSC_IDENTITY_AUTO_DISCOVERY="false",
               CI="false", GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="",
               HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
               NO_PROXY="127.0.0.1,localhost", npm_config_offline="true")
    return env, seven, nsis / "elevate.exe"


def unpack(seven, archive, output, expected, opts):
    out = subprocess.run([seven, "l", "-slt", "-ba", "-sccUTF-8", archive],
                         stdout=subprocess.PIPE, timeout=120, check=True, **opts)
    seen = set()
    allowed = {PureWindowsPath(k) for k in expected}
    folders = {parent for file in allowed for parent in file.parents}
    assert len(allowed) == len(expected)
    for line in out.stdout.decode("utf8").splitlines():
        if line.startswith(("Symbolic Link = ", "Hard Link = ")):
            raise AssertionError("安装包包含链接")
        if not line.startswith("Path = "):
            continue
        path = PureWindowsPath(line[7:])
        assert not path.anchor and ".." not in path.parts and path.parts
        assert path in allowed or path in folders
        if path in allowed:
            assert path not in seen
            seen.add(path)
    assert seen == allowed
    assert not output.exists()
    subprocess.run([seven, "x", "-bd", "-bb0", "-o" + str(output), archive],
                   stdout=subprocess.DEVNULL, check=True, timeout=600, **opts)
    assert inspect(output) == expected, "NSIS 解包载荷与预打包目录不一致"


def main():
    if os.name != "nt" or not __debug__:
        raise SystemExit("需要 Windows 和开启断言的 Python")
    p = argparse.ArgumentParser()
    p.add_argument("--candidate", type=Path, required=True)
    p.add_argument("--candidate-sha", required=True)
    p.add_argument("--backend", type=Path, required=True)
    p.add_argument("--backend-sha", required=True)
    p.add_argument("--node", type=Path, required=True)
    p.add_argument("--tag", required=True)
    args = p.parse_args()
    assert re.fullmatch("[a-zA-Z0-9-]{1,32}", args.tag)
    tmp = Path(tempfile.gettempdir()).resolve()
    candidate = args.candidate.resolve(strict=True)
    assert candidate.parent == tmp and candidate.name.startswith("chatcoder-candidate-")
    package = args.backend.resolve(strict=True)
    stamp = candidate / "candidate.json"
    assert DIGEST(stamp) == args.candidate_sha.lower()
    assert DIGEST(package / "backend-manifest.json") == args.backend_sha.lower()
    info = json.loads(stamp.read_text(encoding="utf8"))
    assert info["type"] == "unsigned-win-unpacked" and info["appId"] == "com.chatcoder.desktop"
    release = json.loads((TOOLS.parent / "package.json").read_text(encoding="utf8"))
    assert info["version"] == release["version"] and info["main"] == release["main"]
    source = candidate / "staging/win-unpacked"
    original = inspect(source)
    for item, detail in info["files"].items():
        assert original[item] == detail["sha256"] and (source / item).stat().st_size == detail["bytes"]
    HOST["validate"](package, source)
    work = tmp / "chatcoder_rust_1216" / ("nsis-qa-" + args.tag)
    work.mkdir(exist_ok=False)
    assert work.resolve() == work
    env, seven, helper = isolated_env(work)
    node = args.node.resolve(strict=True)
    assert node.name.lower() == "node.exe"
    opts = {"cwd": work, "env": env, "stdin": subprocess.DEVNULL,
            "creationflags": subprocess.CREATE_NO_WINDOW}
    copied = work / "win-unpacked"
    shutil.copytree(source, copied)
    assert inspect(copied) == original
    print("verified and copied", len(original), "files to a new isolated directory", flush=True)
    subprocess.run([node, "--experimental-require-module", TOOLS / "backend-qa/build-nsis.cjs"],
                   timeout=1800, check=True, **opts)
    setup = work / "output" / ("ChatCoder-QA-Setup-" + info["version"] + ".exe")
    archive = work / "embedded.7z"
    extract_payload(setup, archive)
    expected = dict(original)
    if (copied / "resources/elevate.exe").exists():
        expected["resources/elevate.exe"] = DIGEST(helper)
    assert inspect(copied) == expected
    extracted = work / "extracted"
    unpack(seven, archive, extracted, expected, opts)
    assert inspect(source) == original
    HOST["validate"](package, extracted)
    subprocess.run([node, TOOLS / "verify-package.cjs", extracted], timeout=120, check=True, **opts)
    stamp_data = {"source": DIGEST(stamp), "backend": args.backend_sha.lower(),
                  "installer": DIGEST(setup), "payload": DIGEST(archive),
                  "size": setup.stat().st_size, "files": len(expected),
                  "launchedInstaller": False, "published": False, "signed": False}
    (work / "payload-report.json").write_text(json.dumps(stamp_data, indent=2) + "\n",
                                              encoding="utf8")
    print("PASS: NSIS payload (not installed)", json.dumps(stamp_data))


if __name__ == "__main__":
    main()
