"""只运行在 bench-rust-idea.py 建好的独立目录。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
import json
import os
import sqlite3
import sys
import time
import xml.etree.ElementTree as ET

import httpx
import differential as qa


HOME = Path.home()
assert HOME.parent == qa.ROOT and qa.ROOT.parent.name.startswith("chatcoder-synthetic-")
PROJECT = HOME / "project"
WORKSPACE = PROJECT / ".idea" / "workspace.xml"
FILES = "src/测试&A.java"
SOURCE = """package demo.logic;
class Example {
    private String name = "a}b{";
    Example(int i) {
        this.name = String.valueOf(i);
    }
    public void load(
        String value) {
        /* } */
        if (value == null) {
            throw new IllegalArgumentException("value");
        }
        return;
    }
    class Nested {
        int twice(int i) {
            return i * 2;
        }
    }
    private static String title = build();
}
"""
OTHER = '<component name="Preserve"><option name="example" value="art" /></component>'
XML = f"""<?xml version="1.0" encoding="UTF-8"?>
<project version="4">{OTHER}<!--保留-->
    <component name="XDebuggerManager">
        <breakpoint-manager><breakpoints>
            <line-breakpoint url="file://$PROJECT_DIR$/src/Base.java" enabled="false" line="45"/>
        </breakpoints></breakpoint-manager>
    </component>
</project>"""


def exercise(base, native):
    answers = []
    with httpx.Client(base_url=base + "/api/debug/idea/", trust_env=False, timeout=10) as client:
        def run(action="breakpoints", code=200, **fields):
            response = client.post(action, json={"project_path": str(PROJECT), **fields})
            assert response.status_code == code, (action, code, response.status_code)
            return response.json()
        def record(data):
            answers.append(data)
        assert not WORKSPACE.exists()
        record(run())
        record(run("breakpoints/add", file=FILES, line=10))
        WORKSPACE.write_bytes(b"<project>")
        broken = run()
        assert not broken["available"] and broken["breakpoints"] == []
        assert "workspace.xml" in broken["reason"]
        record(["broken", broken["ok"]])
        WORKSPACE.write_bytes(XML.encode())
        def listing():
            reply = run()
            assert reply["ok"] and reply["available"] and Path(reply.pop("path")) == WORKSPACE
            assert reply["count"] == len(reply["breakpoints"])
            record(reply)
            return reply["breakpoints"]
        assert listing()[0]["enabled"] is False
        for action in ("add", "add", "remove", "remove"):
            before = WORKSPACE.read_bytes()
            data = run("breakpoints/" + action, file=FILES, line=10)
            assert data["ok"]
            if "backup" in data:
                backup = Path(data.pop("backup"))
                assert backup.is_file() and backup.parent == WORKSPACE.parent and backup.read_bytes() == before
                if native:
                    assert OTHER in WORKSPACE.read_text("utf-8") and "<!--保留-->" in WORKSPACE.read_text("utf-8")
                assert ET.parse(WORKSPACE).getroot().tag == "project"
            else:
                assert WORKSPACE.read_bytes() == before
            if "warning" in data:
                assert "重启" in data.pop("warning")
            record(data)
            assert any(b["file"] == FILES for b in listing()) == (action == "add")
        for line in [3, 5, 7, 8, 10, 11, 13, 17, 20, 0, 300]:
            response = run("method-at-line", file=FILES, line=line)
            if line in (5, 7, 8, 10, 11, 13, 17):
                expected = "Example#<init>" if line == 5 else "Example$Nested#twice" if line == 17 else "Example#load"
                assert response["target"] == "demo.logic." + expected
            else:
                assert response["ok"] is False
            record(response)
        record(run("method-at-line", file="src/Missing.java", line=1))
        if native:
            before = WORKSPACE.read_bytes()
            run("breakpoints/add", code=422, file=FILES)
            run("method-at-line", code=403, file="../Other.java", line=5)
            run("method-at-line", code=403, file=".idea/workspace.xml", line=1)
            run(code=403, project_path=str(HOME))
            assert before == WORKSPACE.read_bytes()
            with ThreadPoolExecutor(4) as pool:
                results = list(pool.map(lambda _: run("breakpoints/add", file=FILES, line=12), range(4)))
            assert sum(r["added"] for r in results) == 1 and sum(bool(r.get("duplicated")) for r in results) == 3
            assert run()["count"] == 2
            WORKSPACE.write_bytes(b" " * (4 * 1024 ** 2 + 1))
            run(code=413)
            WORKSPACE.write_bytes(XML.encode())
            for n, xml in enumerate(("<project/>", "<project><component name='XDebuggerManager'/></project>")):
                WORKSPACE.write_bytes(xml.encode())
                reply = run("breakpoints/add", file=FILES, line=n + 1)
                assert reply["added"] and run()["count"] == 1
                assert run("breakpoints/remove", file=FILES, line=n + 1)["removed"] == 1
    return answers


def verify(side, exe):
    db = qa.HERE / f"{side}.db"
    assert HOME.name == side and side in ("python", "rust") and not db.exists()
    assert os.environ["CHATCODER_IDEA_ROOT"] == str(PROJECT)
    assert os.environ["CHATCODER_IDEA_DATABASE"] == str(db)
    assert os.environ["DATABASE_URL"] == f"sqlite+aiosqlite:///./{side}.db"
    PROJECT.mkdir()
    WORKSPACE.parent.mkdir()
    (PROJECT / "src").mkdir()
    (PROJECT / FILES).write_bytes(SOURCE.encode())
    with qa.start("fresh", {}, [exe, "--init-empty"], db):
        pass
    with closing(sqlite3.connect(db)) as c, c:
        c.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'qa',?,0,0,0,0)",
                  [str(PROJECT)])
    cmd = [sys.executable, "-B", "-u", __file__, "serve"] if side == "python" else [exe, "--writable"]
    with qa.start(side, {}, cmd, db) as base:
        start = time.perf_counter()
        results = exercise(base, side == "rust")
    fixture = qa.ROOT / "expected.json"
    if side == "python":
        fixture.write_text(json.dumps(results), encoding="utf8")
    elif fixture.exists():
        expected = json.loads(fixture.read_text("utf8"))
        assert expected == results, [i for i, (a, b) in enumerate(zip(expected, results)) if a != b]
    print(side, len(results), "paired cases" if fixture.exists() else "cases", round(time.perf_counter() - start, 3), "s")
    if side == "rust":
        origin = WORKSPACE.read_bytes()
        for name, flags in (("readonly", []), ("unapproved", ["--writable"])):
            if name == "unapproved":
                del os.environ["CHATCODER_IDEA_ROOT"]
            with qa.start(name, {}, [exe, *flags], db) as base:
                with httpx.Client(base_url=base + "/api/debug/idea/", trust_env=False, timeout=10) as client:
                    data = {"project_path": str(PROJECT), "file": FILES, "line": 5}
                    assert client.post("breakpoints/add", json=data).status_code == 403
                    assert client.post("breakpoints", json=data).json()["available"]
            assert origin == WORKSPACE.read_bytes()
        print("native: scoped paths + size + create + concurrent add + readonly + unapproved: passed")


if __name__ == "__main__":
    if sys.argv[1] == "serve":
        from app.services import idea_service
        idea_service.is_idea_running = lambda: False
        qa.baseline_server()
    else:
        verify(*sys.argv[1:])
