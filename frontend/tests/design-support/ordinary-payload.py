"""Windows 的只读二次验收。按临时槽名核对原始载荷和全目录，绝不运行安装程序或任何包内进程。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
import json
import mmap
import os
import re
import stat

CHUNK = 1024 * 1024


def safe(path):
    assert path.is_absolute() and path.resolve(strict=True) == path
    assert not (path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    return path


def fail(exc):
    raise exc


def enumerate_files(folder):
    safe(folder)
    results = {}
    for root, folders, names in os.walk(folder, followlinks=False, onerror=fail):
        for name in (*folders, *names):
            assert not name.lower().startswith(".env")
            path = Path(root) / name
            assert not (path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
        for name in names:
            child = Path(root) / name
            assert stat.S_ISREG(child.lstat().st_mode)
            results[child.relative_to(folder).as_posix()] = child
    return results


def checked_pair(original, extracted):
    n = original.stat().st_size
    assert n == extracted.stat().st_size
    checksum = sha256()
    compared = 0
    with original.open("rb") as f, extracted.open("rb") as g:
        while True:
            part = f.read(CHUNK)
            assert part == g.read(CHUNK), "载荷文件和原件内容不一致"
            if not part:
                break
            checksum.update(part)
            compared += len(part)
    assert compared == n
    return n, checksum.hexdigest()


def embedded(setup, archive, report):
    # 直接在安装器中查找解出包的前 128 字节，再逐块对比完整压缩流，不依赖另一个脚本计算的偏移。
    digest = sha256()
    with safe(setup).open("rb") as f, safe(archive).open("rb") as z, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
        assert len(data) == report["size"] and sha256(data).hexdigest() == report["installer"]
        prefix = z.read(128)
        assert len(prefix) == 128 and prefix.startswith(b"7z\xbc\xaf\x27\x1c")
        start = data.find(prefix)
        assert start > 0 and data.find(prefix, start + 1) < 0, "安装器内没有唯一对应的压缩流"
        z.seek(0)
        offset = 0
        while part := z.read(CHUNK):
            assert data[start+offset:start+offset+len(part)] == part
            digest.update(part)
            offset += len(part)
    assert offset == archive.stat().st_size and digest.hexdigest() == report["payload"]
    return offset


def verify(slot):
    temp = safe(Path(os.environ["TEMP"]).resolve(strict=True))  # Windows 可使用 8.3 环境变量。
    package = safe(temp / ("chatcoder-candidate-" + slot))
    nsis = safe(temp / "chatcoder_rust_1216" / ("nsis-qa-" + slot))
    return verify_paths(package, nsis)


def verify_paths(package, nsis):
    safe(package)
    safe(nsis)
    slot = package.name.removeprefix("chatcoder-candidate-")
    assert re.fullmatch("[0-9]{1,4}[a-z][0-9]?", slot)
    assert package.name == "chatcoder-candidate-" + slot and nsis.name == "nsis-qa-" + slot
    stamp = safe(package / "candidate.json").read_bytes()
    candidate = json.loads(stamp)
    report = json.loads(safe(nsis / "payload-report.json").read_bytes())
    assert report["source"] == sha256(stamp).hexdigest()
    assert report["backend"] == candidate["backend"]["manifestSha256"] and candidate["backend"]["checked"]
    assert not any(report[key] for key in ("launchedInstaller", "signed", "published"))
    exe, = safe(nsis / "output").glob("*.exe")
    embedded_bytes = embedded(exe, nsis / "embedded.7z", report)
    originals = enumerate_files(package / "staging/win-unpacked")
    extracted = enumerate_files(nsis / "extracted")
    helper = "resources/elevate.exe"
    assert helper not in originals and extracted.keys() - originals.keys() == {helper}
    cache = safe(Path(os.environ["LOCALAPPDATA"]).resolve(strict=True) / "electron-builder/Cache/nsis-3.0.4.1")
    binary, = cache.glob("*/elevate.exe")
    originals[helper] = safe(binary)
    assert originals.keys() == extracted.keys() and len(extracted) == report["files"]
    checked = {key: checked_pair(originals[key], extracted[key]) for key in sorted(extracted)}
    for name, row in candidate["files"].items():
        assert checked[name] == (row["bytes"], row["sha256"])
    web = [size for name, (size, _) in checked.items() if name.startswith("resources/frontend/")]
    server = sum(name.startswith("resources/server/") for name in checked)
    assert len(web) == candidate["frontend"]["count"] and sum(web) == candidate["frontend"]["bytes"]
    assert server == candidate["backend"]["entries"]
    summary = json.dumps(checked, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    return {
        "scope": "independent read-only byte comparisons of embedded archive and unpacked file trees",
        "slot": slot, "source": report["source"], "installer": report["installer"],
        "payload": report["payload"], "embeddedBytes": embedded_bytes, "files": len(checked),
        "frontend": len(web), "server": server, "candidateAnchors": len(candidate["files"]),
        "bytes": sum(n for n, _ in checked.values()), "helper": checked[helper][1],
        "expandedTree": sha256(summary).hexdigest(), "nativeInstall": False,
    }


if __name__ == "__main__":
    cli = ArgumentParser()
    cli.add_argument("slot", help="仅接受本轮预构建的槽名，例如 95a")
    args = cli.parse_args()
    if os.name != "nt" or not __debug__ or not re.fullmatch("[0-9]{1,4}[a-z][0-9]?", args.slot):
        cli.error("需 Windows 非优化模式和有效槽名")
    print(json.dumps(verify(args.slot), indent=2))
