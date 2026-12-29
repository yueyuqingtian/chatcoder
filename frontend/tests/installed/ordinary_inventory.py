"""双端合成目录，仅用于 installed/catalog-live.browser.py，不启动任何外部插件或 MCP。"""
from contextlib import contextmanager
from pathlib import Path
from queue import Queue
from threading import Thread
import hashlib
import io
import json
import os
import runpy
import subprocess
import sys
import tempfile
import time
import zipfile

ROOT = Path(__file__).resolve().parents[3]
QA = ROOT / "tools/backend-qa"
LANES = ("python", "rust")
PAGES = ("plugins/installed", "skills?summary=true", "mcp-servers?summary=true", "microapps")


@contextmanager
def catalog(side, exe, digest, market=False, aliases=False):
    """复用后端离线工具，主页面无法选择回环端口或真实个人目录。"""
    assert side in LANES and exe.name == "chatcoder-server-rs.exe"
    assert hashlib.sha256(exe.read_bytes()).hexdigest() == digest.lower()
    common = runpy.run_path(str(ROOT / "tools/bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as td:
        folder = Path(td).resolve() / "diff"
        common["source"](folder, False)
        profile = folder / side
        profile.mkdir()
        env = common["isolated_env"](folder)
        env.pop("CHATCODER_QA_PROOF", None)
        env.update(HOME=str(profile), USERPROFILE=str(profile),
                   CHATCODER_ADDON_PLUGIN_ROOT=str(profile / ".chatcoder/plugins"),
                   CHATCODER_ADDON_SOURCE_ROOT=str(profile / "imports"),
                   CHATCODER_MICROAPP_ROOT=str(profile / "library"),
                   CHATCODER_COMMUNITY_REPO="offline/fixture",
                   DATABASE_URL=f"sqlite+aiosqlite:///./{side}.db")
        if market:
            env.update(CHECK_ADDON_MARKET="1", CHATCODER_MARKET_DIR=str(profile / "market"))
            if aliases:
                env["CHECK_UI_ALIASES"] = "1"
            build_market(profile / "market", aliases)
        python = ROOT / "server/.venv/Scripts/python.exe"
        with subprocess.Popen(
            [str(python), "-B", "-u", str(Path(__file__).resolve()), side, str(exe), digest], cwd=folder / "server",
            env=env, text=True, encoding="utf8", stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ) as proc:
            q = Queue()

            def reader():
                for line in proc.stdout:
                    if line.startswith("fixture:"):
                        q.put(json.loads(line[8:]))
                q.put(None)

            def invoke(method, route, payload=None):
                proc.stdin.write(json.dumps([method, route, payload]) + "\n")
                proc.stdin.flush()
                response = q.get(timeout=30)
                assert response and response[:2] == [method, route], (method, route)
                return response[2]

            Thread(target=reader, daemon=True).start()
            try:
                seed = q.get(timeout=90)
                assert seed and seed["side"] == side
                yield invoke, seed
            finally:
                proc.stdin.close()
                assert proc.wait(timeout=30) == 0


BROWSE = "market/browse?kind={}&page=1&page_size=40&sort=hot"


def build_market(folder, aliases=False):
    """两端只读事先构造的缓存；Python 走 addon_cache_case.offline_reference。"""
    assert folder.parent.parent.parent.name.startswith("chatcoder-synthetic-")
    (folder / "details/connector").mkdir(parents=True)
    for kind in ("plugin", "skill", "connector"):
        # 与被测后端缓存文件名约定相同，只作为目录索引。
        digest = hashlib.sha1(f"{kind}|1|40|||hot".encode(), usedforsecurity=False).hexdigest()[:16]
        rows = []
        if aliases and kind in ("plugin", "skill"):
            is_plugin = kind == "plugin"
            ident = "edition" if is_plugin else "proof-two"
            # 老缓存中的定位信息是过期的；服务必须重算。技能名与标识分别对应两个本机登记。
            rows.append(dict(name="paper-translation" if is_plugin else "proof", kind=kind,
                             id=f"{kind}:{ident}", marketId=ident, localId=99999,
                             localName="stale", localConflict=True, category="", tags=[],
                             displayName="文稿笔记" if is_plugin else "同名待核对",
                             description="Offline QA", featured=False))
        if kind == "connector":
            rows.append(dict(name="Loop", kind=kind, id="connector:local", displayName="读者目录",
                             category="", tags=[], description="Offline QA", featured=False))
        page = dict(ok=True, kind=kind, page=1, pageSize=40, lastPage=1, total=len(rows),
                    items=rows, categories=[], marketUrl="", cached=False, installedCount=0,
                    _cached_at=time.time())
        (folder / f"{kind}-{digest}.json").write_text(json.dumps(page), encoding="utf8")
    config = dict(servers=[dict(name="Loop", url="http://127.0.0.1:30184/view", protocol="streamable_http")])
    (folder / "details/connector/local.json").write_text(json.dumps(dict(kind="connector", ident="local",
        description_cn="仅限离线", config=config)), encoding="utf8")


def initial(client, profile):
    """只包含文本、声明和回环地址元数据；没有脚本、凭据或可执行入口。"""
    source = profile / "imports/paper"
    outline = source / "skills/outline"
    outline.mkdir(parents=True)
    (outline / "SKILL.md").write_text(
        "---\ndescription: 大纲\ntrigger: demo\n---\n\n# 缩略图外的章节正文\n", encoding="utf8"
    )
    plugin = dict(name="paper", displayName="文稿笔记", version="1.2.3", description="Local text",
                  defaultEnabled=False, skills="skills",
                  mcpServers={"view": {"url": "http://127.0.0.1:30180/metadata", "type": "http"}})
    aliases = os.environ.get("CHECK_UI_ALIASES") == "1"
    if aliases:
        plugin["marketId"] = "edition"
    (source / "plugin.json").write_text(json.dumps(plugin, ensure_ascii=False), encoding="utf8")
    installed = client.post("/api/plugins/install-dir", json={"path": str(source)}).raise_for_status().json()
    assert installed["name"] == "paper" and installed["skills"] == installed["connectorCount"] == 1
    manual = client.post("/api/skills", json={
        "name": "proof", "display_name": "校读助手", "content": "不应进入列表的私有正文", "auto_load": False,
    }).raise_for_status().json()
    if aliases:
        second = client.post("/api/skills", json={
            "name": "proof-two", "display_name": "第二份校读", "content": "离线合成", "auto_load": False,
        }).raise_for_status().json()
        assert manual["id"] != second["id"]
    manifest = dict(appId="demo-app", version="1.0.0", name="读者便笺", description="QA",
                    entry="note.txt", runtime={}, methods=[{"name": "preview"}], permissions=[])
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zip_:
        zip_.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
        zip_.writestr("note.txt", "本地文本")
    client.post("/api/microapps/import", files={
        "file": ("note.zip", archive.getvalue(), "application/zip"),
    }).raise_for_status()
    skill, = [r for r in client.get("/api/skills?summary=true").json() if r["source"] == "plugin"]
    connector, = client.get("/api/mcp-servers?summary=true").json()
    assert not connector["is_active"] and connector["name"].startswith("paper:")
    assert skill["name"].startswith("paper:") and type(skill["is_active"]) is bool
    return dict(side=profile.name, manual=manual["id"], skill=skill["id"], connector=connector["id"],
                initialActive=skill["is_active"], aliases=aliases, second=second["id"] if aliases else None)


def emit(value):
    print("fixture:" + json.dumps(value), flush=True)


def serve(side, exe, digest):
    assert side in LANES and Path(exe).name == "chatcoder-server-rs.exe"
    assert hashlib.sha256(Path(exe).read_bytes()).hexdigest() == digest.lower()
    sys.path.insert(0, str(QA))
    import httpx
    from addon_case import profile, start, db, clean

    assert side == profile.name and not db.exists()
    with start("fresh", {}, [exe, "--init-empty"], db):
        pass
    cmd = ([sys.executable, "-B", "-u", str(QA / "addon_case.py"), "serve"]
           if side == "python" else [exe, "--writable"])
    with start(side, {}, cmd, db) as url, httpx.Client(base_url=url, trust_env=False, timeout=12) as client:
        seed = initial(client, profile)
        reads = {*PAGES, f"skills?id={seed['manual']}", f"skills?id={seed['skill']}",
                 f"mcp-servers?id={seed['connector']}"}
        writes = {
            ("PATCH", "plugins/paper/enabled"): [{"enabled": True}, {"enabled": False}],
            ("PATCH", f"skills/{seed['manual']}"): [{"is_active": False}, {"is_active": True, "auto_load": True}],
            ("DELETE", "plugins/paper"): [None],
        }
        if os.environ.get("CHECK_ADDON_MARKET") == "1":
            reads.update(BROWSE.format(k) for k in ("plugin", "skill", "connector"))
            reads.add(f"skills?summary=true&id={seed['manual']}")
            writes["POST", "market/install"] = [dict(kind="connector", ident="local", description="Offline QA",
                                                        display_name="读者目录")]
        emit(seed)
        for line in sys.stdin:
            method, route, payload = json.loads(line)
            if method == "GET":
                assert route in reads and payload is None, route
            else:
                assert (method, route) in writes
                assert json.dumps(payload, sort_keys=True) in [
                    json.dumps(option, sort_keys=True) for option in writes[method, route]
                ]
            r = client.request(method, "/api/" + route, **({} if payload is None else {"json": payload}))
            assert r.status_code == 200, (route, r.status_code)
            data = clean(r.json())
            if route.startswith("market/browse"):
                assert data["cached"] is True
            if route == "market/install":
                assert data["name"] == "Loop" and data["enabled"] is False
                added, = [r for r in client.get("/api/mcp-servers?summary=true").json() if r["name"] == "Loop"]
                assert not added["is_active"] and added["source"] == "qoder"
                writes["DELETE", f"mcp-servers/{added['id']}"] = [None]
                reads.add(f"mcp-servers?summary=true&id={added['id']}")
            if route in PAGES[1:3] or "?summary=true&id=" in route:
                if "&id=" in route:
                    assert len(data) <= 1 and all(r["id"] == int(route.rsplit("=", 1)[1]) for r in data)
                for row in data:
                    assert not {"env", "url", "tools", "args", "command", "content", "path"} & set(row)
                    assert not row.get("meta") or list(row["meta"]) == ["market_icon_url"]
            if route.startswith("mcp-servers?id="):
                one, = data
                assert one["name"].startswith("paper:") and not any(one.get(k) for k in ("command", "env", "args"))
            assert str(profile) not in json.dumps(data, ensure_ascii=False)
            emit([method, route, data])


if __name__ == "__main__":
    serve(*sys.argv[1:])
