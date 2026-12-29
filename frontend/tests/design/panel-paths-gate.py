"""普通版的文件、Git、引用和微应用入口。和 desktop-gate.py、entry-gate.py 不重复执行同一脚本。
python -B -X utf8 frontend/tests/design/panel-paths-gate.py DIST OUT [--full]
使用相同目录和相同的 --full 选项，追加 --verify 独立核验。默认仅三项微应用。
"""
from argparse import ArgumentParser
from pathlib import Path
import json
import re
import runpy
import sys


MICRO = {
    "prefill": ("design/prefill",),
    "install": ("design/microapp-entry",),
    "slash": ("composer-menus/microapp",),
}
PATHS = {
    "file-hints": ("design/file-hints",),
    "git-hints": ("design/git-hints",),
    "files": ("panels/files", "--ordinary"),
    "git": ("panels/git", "--ordinary"),
}
CASES = {
    "1360-tile", "640-tile", "390-menu", "320-tile", "1280-full", "320-reduced",
}


def make_gate():
    make = runpy.run_path(str(Path(__file__).with_name("entry-gate.py")))["make_gate"]
    gate = make()
    gate.ALL = {"quote": ("design/quote-actions",), **MICRO, **PATHS}
    gate.SMOKE = MICRO
    gate.FIXTURES = (*gate.FIXTURES, "design/panel-paths-gate.py",
                     "design/entry-tools.browser.py", "panels/panel_fixture.py", "composer-menus/menu_fixture.py")
    return gate


def read(file):
    return json.loads(file.read_text(encoding="utf8"))


def visible(rect):
    return rect["w"] > 0 and rect["h"] > 0 and not rect["blocked"] and not rect["cut"]


def check_entry(key, folder, trace, index):
    matrix = read(folder/"matrix.json")
    topics = ["prefill"] if key == "prefill" else ["tile", "menu", "slash"]
    names = [shell+"-"+topic for topic in topics for shell in ("new", "legacy")]
    assert list(matrix) == names
    assert [s for s in trace.splitlines() if s.endswith(" PASS")] == [n+" PASS" for n in names]
    checked = 0
    for name, row in matrix.items():
        root = folder/name
        assert row["passed"] and not row["observed"] and not row["qa"] and row["index"] == index
        data = row["readings"]
        assert data == read(root/"readings.json")
        if key == "install":
            assert data["writes"] == 0 and data["draftRetained"] and visible(data["import"])
            assert {".ccapp", ".zip"} <= set(data["accept"].split(","))
            assert (root/"market.png").is_file()
            checked += 1
            continue
        assert set(data) == CASES and (root/"restored.png").is_file()
        for state, entry in data.items():
            assert entry["sameInput"] and entry["mounted"] and entry["active"] and not entry["inert"]
            assert entry["typedAtCaret"] and visible(entry["hit"]) and visible(entry["button"])
            assert entry["draftRetained"] == (state == "390-menu")
            assert entry["selection"] == ([2, 4] if entry["draftRetained"] else [10, 10])
            assert (root/(state+".png")).is_file()
            checked += 1
    return {"verified": names, "states": checked}


def check_quotes(folder, trace, index):
    matrix = read(folder/"matrix.json")
    names = [s+"-"+topic for topic in ("workflow", "side") for s in ("new", "legacy")]
    assert list(matrix) == names
    assert [s for s in trace.splitlines() if s.endswith(" PASS")] == [n+" PASS" for n in names]
    states = ("docked", "sheet", "existing", "fullscreen")
    for name, row in matrix.items():
        assert row["passed"] and row["index"] == index and not row["observed"] and not row["qa"]
        data = row["readings"]
        root = folder/name
        assert data == read(root/"readings.json") and data["writes"] == 0
        if name.endswith("-side"):
            assert data["sideDraftUntouched"]
        for state in states:
            item = data[state]
            assert item["sameInput"] and item["preserved"] and item["active"] and item["typedAtCaret"]
            assert visible(item["button"]) and visible(item["hit"]) and (root/(state+".png")).is_file()
            if state in ("docked", "fullscreen"):
                assert item["oneQuote"]
    return {"verified": names, "states": len(names) * len(states)}


def check_hints(key, folder, trace):
    hits = read(folder/"hit.json")
    files = key == "file-hints"
    assert list(hits) == (["src", "components", "reader"] if files else ["dock", "full"])
    under_arrow = 0
    for name, rect in hits.items():
        assert name+" "+repr(rect) in trace and rect["center"]
        assert all(rect[k] == "none" for k in ("body", "content", "arrow"))
        if files:
            # 气泡因实际布局避让时，箭头下没有下一行可命中，不能算覆盖过。
            assert rect["underArrow"] is not False and rect["chevron"] and "preview reached center" in trace
            under_arrow += rect["underArrow"] is True
        else:
            assert name+" center and keyboard" in trace
    return {"centerHits": len(hits), **({"underArrow": under_arrow} if files else {})}


def verify(gate, dist, out, full):
    report = read(out/"gate.json")
    plan = gate.ALL if full else gate.SMOKE
    assert report["mode"] == ("full" if full else "smoke")
    assert report["passed"] and report["unchanged"] and report["inputsUnchanged"]
    assert report["planned"] == list(plan) and set(report["results"]) == set(plan)
    assert report["inputs"] == gate.inputs() and report["build"] == gate.manifest(dist)
    cases = {}
    for key, (script, *flags) in plan.items():
        result = report["results"][key]
        log, folder = out/(key+".log"), out/key
        assert result["passed"] and result["code"] == 0 and result["scriptUnchanged"]
        assert result["script"] == "frontend/tests/"+script+".browser.py" and result["args"] == flags
        assert result["digest"] == report["inputs"][script+".browser.py"] and result["log"] == log.name
        proof = gate.evidence(folder, log)
        assert proof["screenshots"] == result["screenshots"] and proof["evidence"] == result["evidence"]
        case = cases[key] = {**proof, "seconds": result["seconds"], "scriptSha256": result["digest"]}
        trace = log.read_text(encoding="utf8")
        if key in ("prefill", "install"):
            case.update(check_entry(key, folder, trace, report["build"]["index"]))
            case["matrixSha256"] = gate.digest(folder/"matrix.json")
        elif key == "quote":
            case.update(check_quotes(folder, trace, report["build"]["index"]))
            case["matrixSha256"] = gate.digest(folder/"matrix.json")
        elif key.endswith("-hints"):
            case.update(check_hints(key, folder, trace))
            case["matrixSha256"] = gate.digest(folder/"hit.json")
        elif key == "slash":
            assert "prompt focus, caret and does not send" in trace
        elif key == "files":
            match = re.search(r"12000 records, (\d+) rows", trace)
            assert match and 5 < int(match[1]) < 100 and "preview: passed" in trace
            case["mounted"] = int(match[1])
        elif key == "git":
            assert "10,002 rows -> 66 mounted" in trace and "GET-only synthetic requests passed" in trace
            case["mounted"] = 66
        else:
            raise AssertionError(key)
    return {"passed": True, "manifest": report["build"], "inputs": len(report["inputs"]),
            "seconds": report["seconds"], "gateSha256": gate.digest(out/"gate.json"),
            "scope": "microapp+quotes+paths" if full else "microapp", "cases": cases}


def main():
    gate = make_gate()
    if "--verify" not in sys.argv:
        return gate.main()
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--verify", action="store_true", required=True)
    parser.add_argument("--full", action="store_true")
    args = parser.parse_args()
    if not __debug__:
        parser.error("复查必须保留断言")
    result = verify(gate, args.dist.resolve(strict=True), args.out.resolve(strict=True), args.full)
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
