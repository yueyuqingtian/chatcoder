"""同一普通构建的设计入口验收。串联现有脚本，不复制套件，不接受外部命令。
执行：python -B -X utf8 frontend/tests/design/bundle-gate.py DIST OUT --full [--jobs 2]
复查：python -B -X utf8 frontend/tests/design/bundle-gate.py DIST OUT --verify
仅使用静态页面与内存接口。不启动桌面端、后端、真实账号或个人目录。
"""
from argparse import ArgumentParser
from pathlib import Path
from time import perf_counter
import json
import os
import runpy
import sys


HERE = Path(__file__).resolve().parent
ENTRY = runpy.run_path(str(HERE/"entry-gate.py"))
FILES = runpy.run_path(str(HERE/"file-actions-gate.py"))
PANEL = runpy.run_path(str(HERE/"panel-paths-gate.py"))
DESKTOP = runpy.run_path(str(HERE/"desktop-evidence.py"))


def plans():
    native = ENTRY["make_gate"]()
    native.ALL = native.SMOKE = {"native": ("panels/native", "--ordinary")}
    native.FIXTURES = ("design/desktop-gate.py", "design-support/ordinary-gate.py", "design/bundle-gate.py",
                       "workbench.browser.py", "sessions.browser.py", "panels/panel_fixture.py")
    surfaces = ENTRY["make_gate"]()
    surfaces.ALL = surfaces.SMOKE = {"layout": ("design/point-surfaces",), "path": ("design/point-tip", "--shell", "new")}
    surfaces.FIXTURES = (*surfaces.FIXTURES, "design/bundle-gate.py")
    return {"reference": FILES["make_gate"](), "native": native, "surface": surfaces, "panel": PANEL["make_gate"](),
            "desktop": DESKTOP["RUN"], "entry": ENTRY["make_gate"]()}


def read(path):
    return json.loads(path.read_text(encoding="utf8"))


def snapshot(gates):
    inputs, specs = {}, set()
    for gate in gates.values():
        for name, digest in gate.inputs().items():
            assert inputs.setdefault(name, digest) == digest, "脚本在取样中改变："+name
        for spec in gate.ALL.values():
            assert spec not in specs, "重复测试："+repr(spec)
            specs.add(spec)
    return inputs


def native_result(gate, root, report):
    """空白标签页仍能唤起、退出及重新打开菜单。不连接网页、终端或微应用。"""
    item = report["results"]["native"]
    log = root/"native.log"
    assert item["scriptUnchanged"] and item["script"] == "frontend/tests/panels/native.browser.py"
    assert item["digest"] == report["inputs"]["panels/native.browser.py"]
    assert item["args"] == ["--ordinary"] and item["log"] == log.name
    assert item["passed"] and item["code"] == 0 and report["passed"]
    proof = gate.evidence(root/"native", log)
    assert item["evidence"] == proof["evidence"] and item["screenshots"] == proof["screenshots"]
    text = log.read_text(encoding="utf8")
    assert "browser tabs: create, keyboard selection, context, pin, middle, double-click and close passed" in text
    assert "offline shell and microapp fallback heights, no guest or external action passed" in text
    assert all((root/"native"/(name+".png")).is_file() for name in ["browser", "micro"])
    return {**proof, "scriptSha256": item["digest"], "keys": ["Shift+F10", "ArrowDown", "Escape", "Shift+F10"]}


def surface_result(gate, root, report):
    """首个快捷键、窗口缩放、长菜单首尾项和路径气泡。鼠标命中不是视觉无遮挡的充分条件。"""
    names = {"layout": ["new-files", "legacy-files", "new-browser", "legacy-browser"], "path": ["new-tip"]}
    result = {}
    for key, (script, *flags) in gate.ALL.items():
        item, folder, log = report["results"][key], root/key, root/(key+".log")
        assert item["passed"] and item["code"] == 0 and item["scriptUnchanged"]
        assert item["log"] == log.name and item["script"] == "frontend/tests/"+script+".browser.py"
        assert item["args"] == flags and item["digest"] == report["inputs"][script+".browser.py"]
        proof = gate.evidence(folder, log)
        assert proof["screenshots"] == item["screenshots"] and proof["evidence"] == item["evidence"]
        rows = read(folder/"matrix.json")
        assert list(rows) == names[key]
        passes = [s for s in log.read_text(encoding="utf8").splitlines() if s.endswith(" PASS")]
        assert passes == [name+" PASS" for name in names[key]]
        states = 0
        for name, row in rows.items():
            assert row["passed"] and not row["observed"] and not row["qa"] and row["index"] == report["build"]["index"]
            data = row["readings"]
            assert data == read(folder/name/"readings.json")
            if key == "path":
                assert data == {"shownBefore": True, "overlap": False, "shownDuring": False, "shownAfter": True}
                assert all((folder/name/(part+".png")).is_file() for part in ("before", "open", "after"))
                states += 3
                continue
            if name.endswith("-files"):
                assert list(data) == ["1360x790", "held-960x480", "held-1360x790", "960x640", "960x480", "390x640"]
            else:
                assert list(data) == ["tab", "bookmark"] and data["tab"]["owner"] == {"same": True, "opened": True}
            for mode, reading in data.items():
                assert (folder/name/(mode+".png")).is_file()
                assert reading["active"] and reading["entries"] >= 3
                assert reading["vue"] == (0 if name.startswith("legacy-") else reading["entries"])
                assert all(PANEL["visible"](reading[part]) for part in ["menu", "first", "last"])
                states += 1
        result[key] = {**proof, "states": states, "matrixSha256": gate.digest(folder/"matrix.json"),
                       "scriptSha256": item["digest"]}
    return result


def run(gates, dist, out, jobs):
    stamp = perf_counter()
    sample = gates["reference"]
    inputs = snapshot(gates)
    build = sample.manifest(dist)
    out.mkdir(parents=True, exist_ok=False)
    status = {"passed": False, "build": build, "inputs": inputs, "jobs": jobs, "results": {}}

    def save():
        (out/"bundle.json").write_text(json.dumps(status, ensure_ascii=False, indent=2)+"\n", encoding="utf8")

    save()
    for name, gate in gates.items():
        print(f"BEGIN {name} [{len(gate.ALL)}]", flush=True)
        root = out/name
        previous = sys.argv
        try:
            # main() 读进程参数。一次只执行一个套件；内部并发由共享普通门禁统一控制。
            sys.argv = [previous[0], str(dist), str(root), "--full", "--jobs", str(jobs)]
            code = gate.main()
        finally:
            sys.argv = previous
        report = read(root/"gate.json")
        same = report["build"] == build and report["inputs"] == gate.inputs() and report["unchanged"]
        status["results"][name] = {
            "passed": code == 0 and same and report["passed"],
            "sha256": gate.digest(root/"gate.json"), "seconds": report["seconds"],
        }
        save()
        # 保留单例失败后的其余证据，但发现换包或共享脚本变更时停止，不能合拼结果。
        if not same or snapshot(gates) != inputs:
            print("输入发生变化，终止后续套件", flush=True)
            return 1
    status["seconds"] = round(perf_counter()-stamp, 2)
    status["passed"] = (all(row["passed"] for row in status["results"].values())
                        and sample.manifest(dist) == build and snapshot(gates) == inputs)
    save()
    return 0 if status["passed"] else 1


def verify(gates, dist, out):
    status = read(out/"bundle.json")
    sample = gates["reference"]
    build = sample.manifest(dist)
    assert status["passed"] and status["build"] == build and status["jobs"] in (1, 2)
    assert list(status["results"]) == list(gates) and status["inputs"] == snapshot(gates)
    summaries = {}
    for name, gate in gates.items():
        root = out/name
        report = read(root/"gate.json")
        marked = status["results"][name]
        assert marked["passed"] and marked["sha256"] == gate.digest(root/"gate.json")
        assert report["mode"] == "full" and report["planned"] == list(gate.ALL)
        assert set(report["results"]) == set(gate.ALL) and report["jobs"] == status["jobs"]
        assert report["build"] == build and report["inputs"] == gate.inputs() and report["inputsUnchanged"]
        assert report["passed"] and report["unchanged"] and report["seconds"] == marked["seconds"]
        if name == "reference":
            detail = FILES["verify"](gate, dist, root)["results"]
        elif name == "native":
            detail = native_result(gate, root, report)
        elif name == "surface":
            detail = surface_result(gate, root, report)
        elif name == "desktop":
            result = DESKTOP["verify"](dist, root)
            detail = result["measurements"]
        elif name == "panel":
            detail = PANEL["verify"](gate, dist, root, True)["cases"]
        else:
            detail = ENTRY["verify"](gate, dist, root)["cases"]
        summaries[name] = {
            **marked, "groups": len(gate.ALL), "inputs": len(report["inputs"]),
            "screenshots": sum(n["screenshots"] for n in report["results"].values()), "detail": detail,
        }
    assert sample.manifest(dist) == build and status["inputs"] == snapshot(gates)
    return {
        "scope": "普通静态包，隔离浏览器与合成数据，不代替桌面安装、原生输入法或真实服务。",
        "passed": True, "build": build, "bundleSha256": sample.digest(out/"bundle.json"),
        "scripts": len(status["inputs"]), "groups": sum(v["groups"] for v in summaries.values()),
        "screenshots": sum(v["screenshots"] for v in summaries.values()),
        "jobs": status["jobs"], "seconds": status["seconds"], "results": summaries,
    }


def main():
    parser = ArgumentParser(description="工作台普通版的同包设计回归与证据复查")
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--full", action="store_true")
    group.add_argument("--verify", action="store_true")
    parser.add_argument("--jobs", type=int, choices=(1, 2), default=1)
    args = parser.parse_args()
    if not __debug__ or os.getenv("PYTHONOPTIMIZE"):
        parser.error("请启用 Python 断言")
    dist = args.dist.resolve(strict=True)
    out = args.out.resolve()
    if args.verify:
        print(json.dumps(verify(plans(), dist, out), ensure_ascii=False, indent=2))
        return 0
    if out.exists() or out.is_relative_to(dist):
        parser.error("执行必须使用构建目录以外的新目录，不能覆盖旧证据")
    return run(plans(), dist, out, args.jobs)


if __name__ == "__main__":
    raise SystemExit(main())
