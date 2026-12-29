"""目录版专项复核，不代替完整交付门禁/安装器。
node ordinary-package.cjs DIST CANDIDATE/staging/win-unpacked --static |
    python -B -X utf8 ordinary-directory.py GATE CANDIDATE ELECTRON_DIR
仅核对普通包、只读静态证据及已产出的隔离渲染器记录。不会启动任何程序。
"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
import json
import runpy
import sys

if not __debug__:raise SystemExit("验证依赖断言，不能在 -O 下运行")

HERE = Path(__file__).resolve().parent
PROOF = runpy.run_path(str(HERE/"ordinary-evidence.py"))
GATE = runpy.run_path(str(HERE/"ordinary-gate.py"))
read, digest = PROOF["read"], PROOF["digest"]
CASES = ("edges", "longpath", "longpathLegacy")


def verify_subset(folder, build):
    report = read(folder/"gate.json")
    assert report["mode"] == "subset" and report["planned"] == list(CASES)
    assert report["passed"] and report["unchanged"] and report["build"] == build
    assert report["inputsUnchanged"] and report["inputs"] == GATE["inputs"]()
    assert set(report["results"]) == set(CASES)
    shots = 0
    for name in CASES:
        item = report["results"][name]
        script, *args = GATE["ALL"][name]
        path = HERE/(script+".browser.py")
        assert item["script"] == path.relative_to(GATE["REPO"]).as_posix() and item["args"] == args
        assert item["digest"] == digest(path) and item["passed"] and item["code"] == 0 and item["scriptUnchanged"]
        material = GATE["evidence"](folder/name, folder/(name+".log"))
        assert all(item[key] == value for key, value in material.items()) and material["screenshots"] > 0
        shots += material["screenshots"]
    return dict(names=CASES, screenshots=shots, inputs=len(report["inputs"]), seconds=report["seconds"],
                sha256=digest(folder/"gate.json"))


def check_desktop(folder, static):
    candidate = read(folder/"candidate.json")
    assets = folder/"frontend-manifest.json"
    assert digest(assets) == candidate["frontend"]["manifestSha256"]
    manifest = read(assets)
    assert manifest["audit"]["fixture"] is False
    files = {row["file"]:row["sha256"] for row in manifest["files"]}
    assert len(manifest["files"]) == len(files) == static["ordinaryFiles"] == candidate["frontend"]["count"]
    tree = sha256(json.dumps(files, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
    assert tree == static["treeSha256"] and files["index.html"] == static["index"]
    unpacked = (folder/"staging"/"win-unpacked").resolve(strict=True)
    for rel, item in candidate["files"].items():
        file = (unpacked/rel).resolve(strict=True)
        assert file.is_relative_to(unpacked) and file.is_file()
        assert item["bytes"] == file.stat().st_size and item["sha256"] == digest(file), rel
    package = static["candidate"]
    assert candidate["files"]["resources/app.asar"]["sha256"] == package["archive"]
    assert candidate["files"]["resources/frontend/index.html"]["sha256"] == files["index.html"]
    assert candidate["version"] == package["version"] and candidate["electron"] == package["runtime"]["version"]
    assert len(candidate["modules"]) == package["moduleCount"] and candidate["backend"]["checked"]
    vendor = package["vendor"]
    assert vendor["archive"] == package["archive"] and vendor["lockSha256"] == candidate["vendor"]["lockSha256"]
    assert vendor["roots"] == 5 and vendor["entries"] >= vendor["packages"]
    assert vendor["packages"] == vendor["licenseFiles"] == vendor["resolved"] == candidate["vendor"]["packages"]
    build = dict(index=static["index"], files=len(files), treeSha256=tree)
    metadata = dict(candidate=digest(folder/"candidate.json"), pinnedFiles=len(candidate["files"]),
                    source=candidate["frontend"]["sourceSha256"], manifest=digest(assets),
                    vendor=candidate["vendor"], backendManifest=candidate["backend"]["manifestSha256"])
    return build, metadata


def summary(args, static):
    build, desktop = check_desktop(args.candidate, static)
    gate = verify_subset(args.gate, build)
    renderer = PROOF["renderer_summary"](args.renderer, static)
    return dict(scope="directory only; three ordinary regressions, static ASAR and isolated preload",
                ordinary=build, desktop=desktop, package=static["candidate"], preload=static["preload"],
                gate=gate, renderer=renderer, fullGate=False, nativeInstall=False, nativeIme=False,
                productionMain=False, productionServer=False)


if __name__ == "__main__":
    cli=ArgumentParser()
    for arg in ("gate", "candidate", "renderer"):
        cli.add_argument(arg, type=Path)
    print(json.dumps(summary(cli.parse_args(), json.load(sys.stdin)), ensure_ascii=True))
