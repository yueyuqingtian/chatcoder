"""双壳文件树引用与上下文菜单，用普通包执行。
python -B -X utf8 frontend/tests/design/file-actions-gate.py DIST OUT --full
python -B -X utf8 frontend/tests/design/file-actions-gate.py DIST OUT --verify
"""
from argparse import ArgumentParser
from pathlib import Path
import json
import runpy
import sys


ENTRY = runpy.run_path(str(Path(__file__).with_name("entry-gate.py")))
read = ENTRY["read"]


def make_gate():
    gate = ENTRY["make_gate"]()
    gate.ALL = {"file-reference": ("design/file-reference",), "file-menu": ("design/file-menu",)}
    gate.SMOKE = gate.ALL
    gate.FIXTURES = (*gate.FIXTURES, "design/file-actions-gate.py")
    return gate


def verify(gate, dist, out):
    if not __debug__:
        raise ValueError("保留断言")
    report = read(out/"gate.json")
    assert report["passed"] and report["unchanged"] and report["inputsUnchanged"]
    assert report["mode"] == "full" and report["planned"] == list(gate.ALL)
    assert set(report["results"]) == set(gate.ALL)
    assert report["build"] == gate.manifest(dist) and report["inputs"] == gate.inputs()
    result = {}
    for key, (script, *args) in gate.ALL.items():
        row = report["results"][key]
        folder, log = out/key, out/(key+".log")
        assert row["passed"] and row["code"] == 0 and row["scriptUnchanged"]
        assert row["log"] == log.name and row["script"] == "frontend/tests/"+script+".browser.py"
        assert row["args"] == args and row["digest"] == report["inputs"][script+".browser.py"]
        proof = gate.evidence(folder, log)
        assert proof["screenshots"] == row["screenshots"] and proof["evidence"] == row["evidence"]
        detail = {**proof, "scriptSha256": row["digest"], "seconds": row["seconds"],
                  "matrixSha256": gate.digest(folder/"matrix.json")}
        trace = log.read_text(encoding="utf8").splitlines()
        matrix = read(folder/"matrix.json")
        keyboard = key == "file-menu"
        topic = "keyboard" if keyboard else "files"
        names = ["new-"+topic, "legacy-"+topic]
        assert list(matrix) == names and [s for s in trace if s.endswith(" PASS")] == [n+" PASS" for n in names]
        for name, sample in matrix.items():
            assert sample["passed"] and not sample["observed"] and not sample["qa"]
            assert sample["index"] == report["build"]["index"]
            data = read(folder/name/"readings.json")
            assert sample["readings"] == data
            if keyboard:
                assert data == {"escapeRestored": True, "enterRestored": True}
                assert all((folder/name/(k+".png")).is_file() for k in ["enter", "cancel"])
            else:
                assert list(data) == ["dock", "narrow", "fullscreen"]
                for mode, value in data.items():
                    assert value["same"] and value["active"] and value["preserved"] and value["position"] == [1, 3]
                    assert value["chip"] == 1 and value["typedAtCaret"]
                    assert not value["hit"]["cut"] and not value["hit"]["blocked"]
                    assert (folder/name/(mode+".png")).is_file()
        if keyboard:
            detail["keys"] = ["Shift+F10", "Escape", "ArrowDown", "Enter"]
        result[key] = {**detail, "states": 4 if keyboard else 6}
    assert report["build"] == gate.manifest(dist) and report["inputs"] == gate.inputs()
    return {"scope": "ordinary, synthetic file context menu only", "passed": True, "seconds": report["seconds"],
            "inputs": len(report["inputs"]), "build": report["build"], "gateSha256": gate.digest(out/"gate.json"),
            "results": result}


def main():
    gate = make_gate()
    if "--verify" not in sys.argv:
        return gate.main()
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--verify", action="store_true", required=True)
    args = parser.parse_args()
    summary = verify(gate, args.dist.resolve(strict=True), args.out.resolve(strict=True))
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
