"""市场 / 已安装普通包验收。只接受固定脚本和全新证据目录，绝不启动用户桌面或连接真实服务。
python -I -B -X utf8 frontend/tests/installed/catalog-gate.py DIST OUT --source-hash SHA
新旧页面走地址参数本身；受审客户端、桌面和真实隔离 HTTP 三项另测，不混入普通版统计。
"""
from argparse import ArgumentParser
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
from time import perf_counter
import json
import os
import subprocess
import sys

TEST = Path(__file__).resolve().parents[1]
REPO = TEST.parents[1]
SMOKE = {
    "micro": ("market/micro-catalog",),
    "conflict": ("market/market-receipts", "--conflicts"),
    "market": ("market/market",),
    "inventory": ("installed",),
    "dsh": ("installed/cordis-host", "--filters"),
}
FULL = {
    **SMOKE,
    "legacy-dsh": ("installed/cordis-host", "--filters", "--legacy"),
    "legacy-dto": ("market/market-receipts",),
    "imports": ("market/import-receipts",),
    "catalog-actions": ("installed/catalog-guards",),
    "host-actions": ("installed/cordis-receipts",),
    "host-list": ("installed/cordis",),
    "host-link": ("installed/cordis-connector",),
    "dialogs": ("installed/dialogs",),
    "settings": ("settings-parity",),
}


def digest(data):
    return sha256(data).hexdigest()


def canonical(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf8")


def plain(p, root):
    if p.is_symlink() or getattr(p, "is_junction", lambda: False)() or not p.resolve().is_relative_to(root):
        raise ValueError("非普通测试路径")
    return p


def stamp(p, root):
    plain(p, root)
    if not p.is_file():
        raise ValueError("缺少输入：" + str(p.relative_to(root)))
    return (p.relative_to(root).as_posix(), p.stat().st_size, digest(p.read_bytes()))


def files_at(root):
    rows = []
    for base, dirs, names in os.walk(root):
        folder = Path(base)
        for name in dirs:
            plain(folder / name, root)
        rows.extend(stamp(folder / name, root) for name in names)
    assert rows
    return sorted(rows)


def fixtures(cases):
    roots = {TEST / (name + ".browser.py") for name, *_ in cases.values()}
    roots.update(TEST / key for key in (
        "workbench.browser.py", "market/market.browser.py", "installed/cordis.browser.py",
        "installed/cordis-host.fixture.cjs", "installed/reading-sample.cjs",
        "installed/catalog-gate.py",
    ))
    roots.update(REPO / p for p in ("electron/cordis-host.cjs", "electron/cordis-install.cjs",
                                     "electron/vendor/integrity.json", "electron/vendor/package-lock.json",
                                     "electron/desktop-plugins.cjs", "electron/preload.cjs"))
    return sorted(stamp(p, REPO) for p in roots)


def validate(dist, required):
    assert (dist / "index.html").is_file() and (dist / "microapp.html").is_file()
    assert not (dist / "performance.html").exists()
    evidence = {}
    artifact = dist.parent / "artifact.json"
    info = json.loads(artifact.read_text(encoding="utf8"))
    assert info.get("fixture") is False
    assert set(e["entry"] for e in info["entries"]) == {"index.html", "pet.html", "microapp.html"}
    evidence["artifact"] = stamp(artifact, dist.parent)
    for group in info["entries"]:
        for entry in group["assets"]:
            _, n, actual = stamp(dist / entry["file"], dist)
            assert n == entry["bytes"] and actual == entry["sha256"]
    if required:
        source = dist.parent / "source.json"
        rows = json.loads(source.read_text(encoding="utf8"))
        assert digest(canonical(rows["files"])) == rows["sha256"] == required.lower()
        evidence["source"] = stamp(source, dist.parent)
        evidence.update(sourceHash=rows["sha256"], sourceFiles=len(rows["files"]))
    return evidence


def save(path, data):
    with path.open("x", encoding="utf8") as file:
        json.dump(data, file, ensure_ascii=False, indent=2)


def main():
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--source-hash")
    mode.add_argument("--trial", action="store_true")
    parser.add_argument("--quick", action="store_true")
    args = parser.parse_args()
    dist, out = args.dist.resolve(), args.out.resolve()
    assert not out.is_relative_to(dist) and not out.exists()
    cases = SMOKE if args.quick else FULL
    src = validate(dist, args.source_hash)
    scripts = fixtures(cases)
    assets = files_at(dist)
    out.mkdir(parents=True)
    for key in ("source", "artifact"):
        if src.get(key):
            name = src[key][0]
            data = (dist.parent / name).read_bytes()
            assert digest(data) == src[key][2]
            (out / name).write_bytes(data)
    save(out / "fixture-hashes.json", scripts)
    save(out / "dist-hashes.json", assets)
    index = digest((dist / "index.html").read_bytes())
    print("ordinary", index, "files", len(assets), "inputs", len(scripts), flush=True)
    events = {}
    for tag, (command, *opts) in cases.items():
        case = out / tag
        case.mkdir()
        target = TEST / (command + ".browser.py")
        before = perf_counter()
        with (case / "test.log").open("xb") as stream:
            proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", str(target),
                                   str(dist), str(case / "out"), *opts], cwd=REPO,
                                  stdin=subprocess.DEVNULL, stdout=stream, stderr=subprocess.STDOUT,
                                  timeout=300, check=False)
        elapsed = round((perf_counter() - before) * 1000)
        events[tag] = dict(code=proc.returncode, ms=elapsed, steps=[command, *opts], results=files_at(case))
        print(tag, proc.returncode, elapsed, flush=True)
    stable = scripts == fixtures(cases) and assets == files_at(dist) and src == validate(dist, args.source_hash)
    passed = sum(1 for item in events.values() if item["code"] == 0)
    report = dict(index=index, source=src, trial=args.trial, stable=stable,
                  fixtureHash=digest(canonical(scripts)), distHash=digest(canonical(assets)),
                  utc=datetime.now(timezone.utc).isoformat(), cases=events, passed=passed, total=len(cases))
    save(out / "result.json", report)
    print("passed", passed, "/", len(cases), "stable", stable, flush=True)
    if not stable or passed != len(cases):
        raise SystemExit(1)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("不能关闭断言")
    main()
