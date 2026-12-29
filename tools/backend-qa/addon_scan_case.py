"""Only synthetic skill documents and inert loopback declarations. No real IDE profile."""
import json
import os
from pathlib import Path
import sqlite3


def verify(request, client, events, clean, profile, db):
    assert profile.parent.parent.name.startswith("chatcoder-synthetic-")
    source = profile / "selected"
    assert source == Path(os.environ["CHATCODER_ADDON_SCAN_ROOT"])
    workspace = source / "fixture"
    skills = workspace / ".claude/skills"
    (skills / "outline").mkdir(parents=True)
    (skills / ".hidden").mkdir()
    (skills / ".hidden/SKILL.md").write_text("non-user", encoding="utf-8")
    (skills / "outline/SKILL.md").write_text(
        "---\nname: Outline\ndesc: 示例\nwhen: demo\ntags: x, y\ntools: read, list\n---\n# Body\n", encoding="utf-8"
    )
    (skills / "local.md").write_text("# Title\n\nBody\n", encoding="utf-8")
    (skills / "yml_item.yaml").write_text("title: Test\ncontent: short note\n", encoding="utf-8")
    (skills / "manual.md").write_text("not replacing the custom row", encoding="utf-8")
    with sqlite3.connect(db) as conn:
        conn.execute("INSERT INTO skills(name,source,content,is_active,auto_load) VALUES('manual','custom','keep',1,1)")
    opts = {"params": {"workspace": str(workspace)}}
    assert request("POST", "skills/scan", **opts) == dict(added=3, updated=0, unchanged=1, total_scanned=4)
    assert request("POST", "skills/scan", **opts)["unchanged"] == 4
    (skills / "local.md").write_text("# Changed\n\nDifferent body\n", encoding="utf-8")
    assert request("POST", "skills/scan", **opts)["updated"] == 1
    with sqlite3.connect(db) as conn:
        rows = conn.execute("SELECT name,display_name,description,source,path,content,[trigger],tools,tags,meta FROM skills "
                            "WHERE source='claude' ORDER BY name").fetchall()
        assert len(rows) == 3
        assert conn.execute("SELECT content FROM skills WHERE name='manual'").fetchone() == ("keep",)
        events.append(["scan projection", clean([list(row[:7]) + [json.loads(v) for v in row[7:]] for row in rows])])
        if profile.name == "rust":
            assert conn.execute("SELECT count(*) FROM skills WHERE source='claude' AND (is_active OR auto_load)").fetchone() == (0,)
            assert client.post("/api/skills/scan", params={"workspace": str(profile)}).status_code == 403
    first = {"mcpServers": {"alpha": {"type": "sse", "url": "http://127.0.0.1:30181/events"}}}
    second = {"mcp_servers": {"alpha": {"type": "http", "url": "http://127.0.0.1:30182/view"},
                              "beta": {"type": "http", "url": "http://127.0.0.1:30183/view"}}}
    (source / "first.json").write_text(json.dumps(first), encoding="utf-8")
    (source / "second.json").write_text(json.dumps(second), encoding="utf-8")
    rows = request("POST", "mcp-servers/scan")
    assert [r["name"] for r in rows] == ["alpha", "beta"]
    (source / "first.json").write_text("{", encoding="utf-8")
    assert request("POST", "mcp-servers/scan")[0]["url"].endswith("30182/view")
    with sqlite3.connect(db) as conn:
        assert conn.execute("SELECT count(*) FROM mcp_servers WHERE name IN ('alpha','beta')").fetchone() == (0,)
