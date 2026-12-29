"""普通包用户入口双壳对照；只检查独立静态构建及合成数据，不连接应用实例。
python -B -X utf8 frontend/tests/design/entry-gate.py DIST OUT --full
python -B -X utf8 frontend/tests/design/entry-gate.py DIST OUT --verify
"""
from argparse import ArgumentParser
from pathlib import Path
import json
import runpy
import sys


TOPICS = {"actions": ("launcher", "connector"), "workspace": ("project", "worktree"),
          "market": ("catalogue", "imports"), "tools": ("workflow", "presets")}
SHELLS = ("new", "legacy")


def make_gate():
    gate = runpy.run_path(str(Path(__file__).with_name("desktop-gate.py")))["make_gate"]()
    gate.ALL = {key: ("design/entry-" + key,) for key in TOPICS}
    gate.SMOKE = {key: gate.ALL[key] for key in ("actions", "workspace")}
    gate.FIXTURES = ("design/desktop-gate.py", "design/entry-gate.py", "design/entry_matrix.py",
                     "design-support/ordinary-gate.py", "workbench.browser.py",
                     "sessions.browser.py", "market/market.browser.py")
    return gate


def read(file):
    return json.loads(file.read_text(encoding="utf8"))


def verify(gate, dist, out):
    if not __debug__:
        raise ValueError("保留断言")
    report = read(out/"gate.json")
    assert report["passed"] and report["inputsUnchanged"] and report["unchanged"]
    assert report["planned"] == list(gate.ALL) and report["mode"] == "full"
    assert report["inputs"] == gate.inputs() and report["build"] == gate.manifest(dist)
    assert set(report["results"]) == set(gate.ALL)
    cases = {}
    for key, (script, *flags) in gate.ALL.items():
        item = report["results"][key]
        assert item["passed"] and item["code"] == 0 and item["scriptUnchanged"] and item["args"] == flags
        log = out/(key+".log")
        assert item["script"] == "frontend/tests/"+script+".browser.py"
        assert item["digest"] == report["inputs"][script+".browser.py"] and item["log"] == log.name
        proof = gate.evidence(out/key, log)
        assert item["screenshots"] == proof["screenshots"] and item["evidence"] == proof["evidence"]
        matrix = out/key/"matrix.json"
        samples = read(matrix)
        trace = log.read_text(encoding="utf8").splitlines()
        expected = [shell+"-"+topic for topic in TOPICS[key] for shell in SHELLS]
        assert list(samples) == expected and [s for s in trace if s.endswith(" PASS")] == [s+" PASS" for s in expected]
        rows = {}
        for name, row in samples.items():
            root = out/key/name
            assert row["passed"] and not row["observed"] and not row["qa"] and row["index"] == report["build"]["index"]
            assert row["readings"] == read(root/"readings.json") and any(root.glob("*.png"))
            rows[name] = row["readings"]
        # 核实关键结果在新旧壳兼容；不要求组件类名、像素坐标、内置控件及交互方法完全相同。
        for shell in SHELLS:
            def result(topic):
                return rows[shell+"-"+topic]
            if key == "actions":
                assert len(result("launcher")["hover"]) == 3
                assert all(not n["blocked"] for n in result("launcher")["hover"])
                assert result("launcher")["pointerOpens"] == "工作流"
                assert result("connector")["rejectedBeforeSubmit"] == 4
                assert result("connector")["partial"] == dict(retained=True, attempts=["记录A", "记录B"], automaticRetry=False)
            elif key == "workspace":
                assert result("project")["writes"].count("PATCH /api/projects/2") == 3
                assert result("worktree")["repos"] == 1
            elif key == "market":
                assert result("catalogue")["removeCancelled"] and result("catalogue")["restored"] == "market"
                assert len(result("imports")["microapp"]) == 4
            elif key == "tools":
                assert result("workflow")["templateCancelled"] and result("presets")["templateRequests"] == 1
        cases[key] = {**proof, "seconds": item["seconds"], "scriptSha256": item["digest"],
                      "matrixSha256": gate.digest(matrix), "verified": expected}
    return {"passed": True, "manifest": report["build"], "inputs": len(report["inputs"]),
            "seconds": report["seconds"], "gateSha256": gate.digest(out/"gate.json"), "cases": cases}


def main():
    gate = make_gate()
    if "--verify" not in sys.argv:
        return gate.main()
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--verify", action="store_true", required=True)
    args = parser.parse_args()
    result = verify(gate, args.dist.resolve(strict=True), args.out.resolve(strict=True))
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
