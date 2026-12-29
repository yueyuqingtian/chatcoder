"""只读联合核验：同一普通构建的主路径、协作文件、窄屏设置、首次上手和合成宿主终端。
没有启动应用或执行测试；各组的原日志、图像、清单及当时脚本须保留。
python -B -X utf8 frontend/tests/design-support/journey-evidence.py DIST MAIN ROOM --edges EDGE --first FIRST --terminal TERM
"""
from argparse import ArgumentParser
from pathlib import Path
import json
import runpy

if not __debug__:
    raise SystemExit("不得关闭断言")
HERE = Path(__file__).resolve().parent
GATE = runpy.run_path(str(HERE / "ordinary-gate.py"))
digest = GATE["digest"]
STEPS = ["tree", "preview", "scroll", "back", "wide", "narrow", "restored", "exit",
         "reopen", "drawer", "drawerRestored", "redock"]
NARROW = {"drawer", "narrow"}


def inspect_room(folder, build):
    """读取文件名、首条可见代码、同壳分支及截图指纹，拒绝较早的仅检查标题版本。"""
    name = "room-files.json"
    src = folder / name
    report = json.loads(src.read_text(encoding="utf-8"))
    assert report["build"] == build and not report["before"]
    scripts = [HERE / "room-files.browser.py", HERE / "ordinary-gate.py",
               HERE.parent / "design/room.browser.py", HERE.parent / "workbench.browser.py"]
    inputs = {f.relative_to(HERE.parent).as_posix(): digest(f) for f in scripts}
    assert report["inputs"] == inputs, "协作工作台用例漂移"
    expected = {f"{mode}-{step}.png" for mode in ("current", "legacy") for step in STEPS}
    images = {p.name: digest(p) for p in folder.glob("*.png")}
    assert images == report["images"] and set(images) == expected, "协作图像或断点数量变化"
    rows = report["reports"]
    assert len(rows) == 2
    result = {}
    for legacy, row in zip((False, True), rows):
        states = row["states"]
        assert row["legacy"] is legacy and row["vue"] is not legacy and not row["errors"]
        assert list(states) == STEPS
        assert any(item["name"] == "resource" for item in row["reads"])
        for step, data in states.items():
            assert data["width"] == (390 if step in NARROW else 1390)
            assert data["vue"] is not legacy and data["overflow"] <= 1 and data["bounds"] > 165
            if step == "tree":
                assert data["rows"] is not legacy
            else:
                assert data["title"] == "position.ts" and data["editor"] >= 100 and data["preview"] is not legacy
        held = [int(states[k]["line"]) for k in STEPS[2:8]]
        assert min(held) > 30 and max(held) - min(held) <= 1, "退回了其他位置"
        assert int(states["reopen"]["line"]) == 1, "主动重开意外使用上一次的位置"
        result["legacy" if legacy else "current"] = dict(lines=held, states=len(states), reads=len(row["reads"]))
    return dict(sha256=digest(src), cases=result, screenshots=len(images), inputs=inputs)


def inspect_terminal(folder, build):
    """模拟预载响应，普通 DOM 和 xterm，绝不调用系统进程。"""
    src = folder / "terminal.json"
    report = json.loads(src.read_text(encoding="utf-8"))
    assert report["build"] == build and not report["observe"], "不能将故障观测用作通过判据"
    scripts = [HERE / "terminal-lifetime.browser.py", HERE / "ordinary-gate.py",
               HERE.parent / "panels/panel_fixture.py", HERE.parent / "sessions.browser.py",
               HERE.parent / "workbench.browser.py"]
    inputs = {f.relative_to(HERE.parent).as_posix(): digest(f) for f in scripts}
    assert report["inputs"] == {Path(name).name: value for name, value in inputs.items()}
    expected = {f"{mode}-{step}.png" for mode in ("current", "legacy") for step in ("live", "retry")}
    shots = {p.name: digest(p) for p in folder.glob("*.png")}
    assert shots == report["shots"] and set(shots) == expected
    assert set(report["results"]) == {"current", "legacy"}
    cases = {}
    for mode, item in report["results"].items():
        late, denied, pending = item["late"], item["rejected"], item["pending"]
        final, done = item["final"], item["natural"]
        assert len(late["requests"]) == 1 and late["released"] == [7001] and late["subscribers"] == [0, 0]
        assert len(denied["requests"]) == 2 and denied["subscribers"] == [1, 1]
        assert pending["fits"] and pending["fits"][-1][2] != pending["requests"][-1][1]
        assert len(final["requests"]) == 3 and final["released"] == [7001, 7002]
        assert not item["stale"] and not done["pending"] and not done["writes"]
        assert len(done["requests"]) == 5 and done["released"] == [7001, 7002] and done["subscribers"] == [0, 0]
        fits = final["fits"]
        assert fits and all(i == 7002 and x > 0 and y > 0 for i, x, y in fits)
        assert all(a != b for a, b in zip(fits, fits[1:]))
        cases[mode] = dict(requests=5, lateReleased=True, subscribers=done["subscribers"],
                           simulatedWrites=done["writes"], resizes=len(fits))
    return dict(sha256=digest(src), cases=cases, screenshots=len(shots), inputs=inputs)


def inspect(args):
    dist = args.dist.resolve(strict=True)
    build = GATE["manifest"](dist)
    evidence = runpy.run_path(str(HERE / "ordinary-evidence.py"))
    main = evidence["gate_summary"](args.main, build)
    room = inspect_room(args.room, build)
    inputs = dict(GATE["inputs"]())
    checks = {"main": main, "room": room}
    if not args.preflight:
        checks["terminal"] = inspect_terminal(args.terminal, build)
        edges = runpy.run_path(str(HERE / "edges-evidence.py"))["confirm"](dist, args.edges)
        first = runpy.run_path(str(HERE / "first-gate.py"))["verify"](dist, args.first)
        for key, part in (("edges", edges), ("first", first)):
            assert part["build"] == build
            checks[key] = {name: part[name] for name in ("gate", "screenshots", "samples", "seconds")}
            checks[key]["names"] = list(part["cases"])
            checks[key]["inputs"] = part["inputs"]
        checks["first"]["singleSends"] = first["singleSends"]
    for key, data in checks.items():
        for name, expected in data.get("inputs", {}).items():
            assert inputs.setdefault(name, expected) == expected, key + "输入不一致：" + name
    assert all(digest(HERE.parent / name) == sha for name, sha in inputs.items()), "脚本已变化"
    assert build == GATE["manifest"](dist), "读取期间构建发生变化"
    compact = {k: {name: value for name, value in v.items() if name != "inputs"} for k, v in checks.items()}
    return dict(stage="main+room" if args.preflight else "complete-browser-evidence",
                build=build, inputs=len(inputs), verifier=digest(Path(__file__)),
                screenshots=sum(row["screenshots"] for row in compact.values()), checks=compact)


if __name__ == "__main__":
    cli = ArgumentParser(description=__doc__)
    for name in ("dist", "main", "room"):
        cli.add_argument(name, type=Path)
    cli.add_argument("--edges", type=Path)
    cli.add_argument("--first", type=Path)
    cli.add_argument("--terminal", type=Path)
    cli.add_argument("--preflight", action="store_true", help="明确只核验主闸门和协作文件，不作其余三组结论")
    opt = cli.parse_args()
    if opt.preflight and (opt.first or opt.edges or opt.terminal):
        cli.error("预验参数与专项结果互斥")
    if not opt.preflight and not (opt.first and opt.edges and opt.terminal):
        cli.error("完整浏览器验收必须提供 --first、--edges 和 --terminal")
    print(json.dumps(inspect(opt), ensure_ascii=False))
