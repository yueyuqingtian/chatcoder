"""只读汇总：普通门禁、前端打包、隔离渲染器、NSIS 静态解包必须是同一组文件。

node ordinary-package.cjs DIST NSIS_DIR/extracted --static |
    python -B -X utf8 ordinary-evidence.py GATE_DIR CANDIDATE_DIR ELECTRON_DIR NSIS_DIR

输出仅为脱敏摘要。不会运行 NSIS、打包应用、后端或修改任何文件。
"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
import json
import runpy
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def digest(file):
    checksum = sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024*1024), b""):
            checksum.update(chunk)
    return checksum.hexdigest()


def gate_summary(folder, build):
    spec = runpy.run_path(str(HERE / "ordinary-gate.py"))
    cases = spec["ALL"]
    report = read(folder / "gate.json")
    assert report["mode"] == "full" and report["passed"] and report["unchanged"], "不是完整且未漂移的普通门禁"
    assert report["build"] == build, "实屏与桌面前端不一致"
    assert report["planned"] == list(cases) and set(report["results"]) == set(cases), "门禁清单已更新，需重跑"
    assert report["inputsUnchanged"] and report["inputs"] == spec["inputs"](), "用于验证的脚本或假接口已变更"
    shots = 0
    for name, (script, *args) in cases.items():
        item = report["results"][name]
        test = (HERE.parent if "/" in script else HERE) / (script + ".browser.py")
        assert item["script"] == test.relative_to(ROOT).as_posix() and item["args"] == args, name
        assert item["digest"] == digest(test) and item["scriptUnchanged"], "用例已变更：" + name
        assert item["passed"] and item["code"] == 0 and (folder / (name + ".log")).is_file(), name
        material = spec["evidence"](folder / name, folder / (name + ".log"))
        assert item["screenshots"] == material["screenshots"] and item["evidence"] == material["evidence"], "图像或日志改变：" + name
        shots += item["screenshots"]
    return {"groups": len(cases), "names": list(cases), "screenshots": shots, "pinnedInputs": len(report["inputs"]),
            "sha256": digest(folder / "gate.json"), "seconds": report["seconds"], "jobs": report["jobs"]}


def renderer_summary(folder, static):
    inspected = read(folder / "fingerprints.json")
    assert inspected["localRendererHarness"] and not static["localRendererHarness"]
    assert not inspected["productionMainLaunched"] and not inspected["installerLaunched"]
    assert dict(inspected, localRendererHarness=False) == static, "解包后的预载或前端与实测不一致"
    report = read(folder / "renderer-results.json")
    assert report["passed"] and report["packaged"] and not report["blocked"] and not report["failures"]
    assert report["electron"] == static["candidate"]["runtime"]["version"]
    steps = ["home", "models", "compact", "returned", "draft", "narrow", "restored"]
    assert [row["name"] for row in report["states"]] == steps
    widths = []
    for row in report["states"]:
        assert row["mode"] == "file:" and row["bridge"] and not row["qa"] and row["overflow"] <= 1
        assert (folder / (row["name"] + ".png")).stat().st_size > 0
        if row["home"]:
            assert row["homeLayout"]["fit"] and row["homeLayout"]["complete"]
        widths.append(row["width"])
    final = report["states"][-3:]
    assert all(r["focus"] == "TEXTAREA" and r["text"] > 0 and r["activity"] == 2 and r["permission"] == 2 for r in final)
    assert len({r["text"] for r in final}) == 1 and widths[-3:] == [640, 320, 1360]
    return {"states": steps, "widths": widths, "sha256": digest(folder / "renderer-results.json"),
            "session": "offline preload + renderer, synthetic IPC/HTTP", "wsDenied": report["wsDenied"]}


def summary(args, static):
    candidate = read(args.candidate / "candidate.json")
    source = digest(args.candidate / "candidate.json")
    assets = args.candidate / "frontend-manifest.json"
    assert digest(assets) == candidate["frontend"]["manifestSha256"]
    bundle = read(assets)
    assert bundle["audit"]["fixture"] is False
    hashes = {row["file"]: row["sha256"] for row in bundle["files"]}
    tree = sha256(json.dumps(hashes, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    assert tree == static["treeSha256"], "桌面包与前端文件树不同"
    assert len(hashes) == len(bundle["files"]) == static["ordinaryFiles"] == candidate["frontend"]["count"]
    assert candidate["files"]["resources/app.asar"]["sha256"] == static["candidate"]["archive"]
    assert candidate["files"]["resources/frontend/index.html"]["sha256"] == hashes["index.html"] == static["index"]
    assert candidate["version"] == static["candidate"]["version"]
    assert candidate["electron"] == static["candidate"]["runtime"]["version"]
    assert len(candidate["modules"]) == static["candidate"]["moduleCount"]
    vendor = static["candidate"]["vendor"]
    assert vendor["archive"] == static["candidate"]["archive"]
    assert vendor["lockSha256"] == candidate["vendor"]["lockSha256"]
    assert vendor["packages"] == vendor["resolved"] == vendor["licenseFiles"] == candidate["vendor"]["packages"]
    assert vendor["roots"] == 5 and vendor["entries"] >= vendor["packages"]
    payload = read(args.nsis / "payload-report.json")
    assert payload["source"] == source and candidate["backend"]["checked"]
    assert payload["backend"] == candidate["backend"]["manifestSha256"], "后端并非同一候选"
    assert not any(payload[k] for k in ("launchedInstaller", "published", "signed"))
    setup, = (args.nsis / "output").glob("*.exe")
    assert setup.stat().st_size == payload["size"]
    build = {"index": hashes["index.html"], "files": len(hashes), "treeSha256": tree}
    renderer = renderer_summary(args.renderer, static)
    gate = gate_summary(args.gate, build)
    # 仅使用本次明确指定的候选和已解出目录。逐块复核安装器内压缩流及所有展开文件，不启动进程。
    compare = runpy.run_path(str(HERE / "ordinary-payload.py"))
    direct = compare["verify_paths"](args.candidate.resolve(strict=True), args.nsis.resolve(strict=True))
    assert direct["source"] == source and direct["frontend"] == build["files"]
    assert direct["server"] == candidate["backend"]["entries"] and direct["files"] == payload["files"]
    assert all(direct[n] == payload[n] for n in ("installer","payload"))
    return {"scope": "desktop resources + isolated renderer; not native installation or production process",
            "ordinary": build, "desktop": static["candidate"], "preload": static["preload"],
            "gate": gate, "renderer": renderer, "payload": payload, "source": source, "byteCheck": direct,
            "nativeInstall": False, "nativeIme": False, "productionServer": False}


if __name__ == "__main__":
    parser = ArgumentParser()
    for name in ("gate", "candidate", "renderer", "nsis"):
        parser.add_argument(name, type=Path)
    if not __debug__:
        parser.error("不能在优化模式下执行核验")
    result = summary(parser.parse_args(), json.load(sys.stdin))
    print(json.dumps(result, ensure_ascii=False, indent=2))
