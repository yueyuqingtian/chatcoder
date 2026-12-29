"""只读复核普通/QA 同源与实际关键路径。单版 --term 只证明本次普通包和终端，不等同于联合或正式安装。"""
from argparse import ArgumentParser
from hashlib import sha256
from html.parser import HTMLParser
from pathlib import Path
import json
import re
import runpy

if not __debug__:
    raise SystemExit("需保留断言")
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
PROOF = runpy.run_path(str(HERE / "journey-evidence.py"))
GATE = PROOF["GATE"]
digest = GATE["digest"]


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def fingerprint(value):
    return sha256(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


class Html(HTMLParser):
    def __init__(self):
        super().__init__()
        self.assets = []

    def handle_starttag(self, tag, attrs):
        for name, value in attrs:
            if name in ("src", "href") and value and value.startswith("./assets/") and value not in self.assets:
                self.assets.append(value)


def inspect_entry(folder, fixture):
    dist = folder / "dist"
    report = read(folder / "artifact.json")
    expected = {"index.html", "microapp.html", "pet.html"}
    if fixture:
        expected.add("performance.html")
    assert report["fixture"] is fixture
    assert {p.name for p in dist.glob("*.html")} == expected
    assert len(report["entries"]) == len(expected)
    summary = {}
    for entry in report["entries"]:
        name = entry["entry"]
        assert name in expected and name not in summary
        html = dist / name
        parser = Html()
        parser.feed(html.read_text(encoding="utf-8"))
        parser.close()
        assert parser.assets and parser.assets == [item["file"] for item in entry["assets"]], name
        size = 0
        for item in entry["assets"]:
            path = (dist / item["file"]).resolve(strict=True)
            assert path.is_relative_to((dist / "assets").resolve(strict=True)) and path.is_file()
            assert path.stat().st_size == item["bytes"] and digest(path) == item["sha256"]
            size += path.stat().st_size
        assert size == entry["bytes"]
        summary[name] = dict(assets=len(parser.assets), bytes=size, sha256=digest(html))
    return dict(entries=summary, artifact=digest(folder / "artifact.json"))


def source(folder):
    report = read(folder / "source.json")
    rows = report["files"]
    assert fingerprint(rows) == report["sha256"]
    hashes = {file: (size, sha) for file, size, sha in rows}
    assert len(hashes) == len(rows) and rows
    assert all(size >= 0 and re.fullmatch("[0-9a-f]{64}", sha) for size, sha in hashes.values())
    # 只读取事先指定的几份源码，不将清单当作任意磁盘路径。
    prefix = "client/src/plugins/dsh/"
    anchors = [prefix + "reviewed-lock.json", prefix + "ReviewedPackages.ts",
               "client/src/components/panel/TerminalPanel.tsx", "client/src/components/panel/ReadingPosition.ts",
               "client/src/components/panel/ResourcePreview.tsx", "client/src/components/collaboration/WorkbenchFiles.tsx",
               "client/src/components/collaboration/Conversation.Actions.tsx"]
    for name in anchors:
        file = ROOT / name
        assert hashes[name] == (file.stat().st_size, digest(file)), name
    lock = read(ROOT / anchors[0])
    assert lock == {"protocol": "dsh-v0.3.0-rc.2", "entries": []}, "受审入口变化，应重新逐项审查"
    declared = (ROOT / anchors[1]).read_text(encoding="utf-8")
    assert re.search(r"reviewedPackages:[^=]+=[ ]*Object.freeze\(\[\]\)", declared)
    reviewed = fingerprint([[p, hashes[p][1]] for p in anchors[:2]])
    return dict(sha256=report["sha256"], files=len(rows), sampled=len(anchors),
                reviewedClients=dict(protocol=lock["protocol"], registrations=0, slots=0, sha256=reviewed))


def confirm(args):
    prod = args.ordinary
    build = GATE["manifest"](prod / "dist")
    ordinary = inspect_entry(prod, False)
    anchor = source(prod)
    terminal = PROOF["inspect_terminal"](args.term, build)
    summary = dict(scope="single ordinary terminal", build=build, source=anchor, ordinary=ordinary, terminal=terminal)
    if args.pair:
        qa, subset, room, edge_dir, first_dir = args.pair
        assert source(qa) == anchor and read(qa / "source.json") == read(prod / "source.json")
        subset_check = runpy.run_path(str(HERE / "ordinary-directory.py"))["verify_subset"]
        edge = runpy.run_path(str(HERE / "edges-evidence.py"))["confirm"](prod / "dist", edge_dir)
        first = runpy.run_path(str(HERE / "first-gate.py"))["verify"](prod / "dist", first_dir)
        assert edge["build"] == first["build"] == build and len(edge["cases"]) == 7 and len(first["cases"]) == 4
        summary.update(scope="paired web entry + three regressions + room + terminal + seven edges + four onboarding",
                       qa=inspect_entry(qa, True), gate=subset_check(subset, build),
                       room=PROOF["inspect_room"](room, build))
        for name, part in (("edges", edge), ("first", first)):
            summary[name] = {key: part[key] for key in ("gate", "screenshots", "samples", "seconds")}
            summary[name].update(names=list(part["cases"]))
        summary["first"]["singleSends"] = first["singleSends"]
        pinned = GATE["inputs"]()
        for block in (summary["room"], terminal, first, edge):
            for name, sha in block["inputs"].items():
                assert pinned.setdefault(name, sha) == sha
        assert all(digest(HERE.parent / name) == sha for name, sha in pinned.items())
        summary["inputs"] = len(pinned)
        summary["screenshots"] = sum(summary[k]["screenshots"] for k in ("gate", "room", "terminal", "first", "edges"))
    assert build == GATE["manifest"](prod / "dist")
    return dict(summary, verifier=digest(Path(__file__)), journey=digest(HERE/"journey-evidence.py"))


if __name__ == "__main__":
    cli = ArgumentParser(description=__doc__)
    cli.add_argument("ordinary", type=Path, help="含 source.json、artifact.json 及 dist/ 的普通构建目录")
    cli.add_argument("--term", type=Path, required=True)
    cli.add_argument("--pair", nargs=5, type=Path, metavar=("QA", "SUBSET", "ROOM", "EDGES", "FIRST"))
    print(json.dumps(confirm(cli.parse_args()), ensure_ascii=False))
