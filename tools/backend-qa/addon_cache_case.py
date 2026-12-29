"""Back both reference and Rust offline operations only with generated fixture files."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import time
import zipfile


def offline_reference(profile):
    from app.services import community_service, market_install, market_service

    assert profile.parent.parent.name.startswith("chatcoder-synthetic-")
    assert Path(os.environ["CHATCODER_MARKET_DIR"]) == profile / "market"

    async def detail(kind, ident):
        assert (kind, ident) in {("skill", "note"), ("connector", "local"), ("connector", "missing")}
        return json.loads((profile / f"market/details/{kind}/{ident}.json").read_text(encoding="utf8"))

    async def unavailable(*_, **__):
        raise ValueError("offline fixture")

    async def package(entry, dest):
        expected = entry["sha256"]
        assert len(expected) == 64 and all(k in "0123456789abcdef" for k in expected)
        content = (profile / "packages" / (expected + ".ccapp")).read_bytes()
        if hashlib.sha256(content).hexdigest() != expected:
            raise community_service.CommunityIntegrityError("社区包校验失败：SHA-256 与本机索引不匹配")
        dest.write_bytes(content)
        return len(content)

    community_service._download_package = package
    market_service._fetch_market_page = unavailable
    market_install.fetch_detail = detail
    market_install._download = unavailable


def _alias_page(profile, kind, name, ident):
    assert profile.parent.parent.name.startswith("chatcoder-synthetic-")
    root = profile / "market"
    assert root == Path(os.environ["CHATCODER_MARKET_DIR"])
    root.mkdir(exist_ok=True)
    digest = hashlib.sha1(f"{kind}|1|40|||hot".encode(), usedforsecurity=False).hexdigest()[:16]
    item = {
        "id": f"{kind}:{ident}", "marketId": ident, "name": name, "kind": kind,
        "displayName": "Remote", "localId": 99999, "localName": "stale", "localConflict": True,
    }
    page = {
        "ok": True, "kind": kind, "page": 1, "pageSize": 40, "lastPage": 1, "total": 1,
        "items": [item], "categories": [], "marketUrl": "https://example.invalid",
        "cached": False, "installedCount": 0, "_cached_at": time.time(),
    }
    (root / f"{kind}-{digest}.json").write_text(json.dumps(page), encoding="utf8")


def verify_plugin_alias(request, profile):
    _alias_page(profile, "plugin", "translated-name", "sample-alias")
    page = request("GET", "market/browse?kind=plugin")
    assert page["cached"] and page["installedCount"] == 1
    assert len(page["items"]) == 1, "market-plugin-alias-duplicate"
    item = page["items"][0]
    assert item["name"] == "translated-name" and item["localName"] == "sample"
    assert item["localId"] is None and item["enabled"] is False and "localConflict" not in item


def verify_uninstalled_alias(request):
    page = request("GET", "market/browse?kind=plugin")
    assert len(page["items"]) == 1 and page["installedCount"] == 0
    item = page["items"][0]
    assert not item["installed"] and not item["enabled"] and item["localId"] is None
    assert "localConflict" not in item and "localName" not in item


def _conflicting_skills(request, profile, db):
    with sqlite3.connect(db) as conn:
        rows = conn.execute("SELECT id,name,meta FROM skills WHERE source='local' ORDER BY id").fetchall()
    assert len(rows) == 2

    def verify(name, ident):
        _alias_page(profile, "skill", name, ident)
        page = request("GET", "market/browse?kind=skill")
        remote = page["items"][-1]
        assert remote["installed"] is True and remote["localConflict"] is True
        assert remote["localId"] is None and remote["localName"] is None and remote["enabled"] is False
        local = {i["localId"] for i in page["items"] if i.get("group") == "local"}
        assert local.issuperset({r[0] for r in rows})

    try:
        verify(rows[0][1], rows[1][1])
        if os.environ.get("CHECK_ADDON_EXPORTS") == "1":
            # export_cycle installed a different skill called "guide". The legacy
            # fixture used that name as a remote ID for "guide_one"; it is not a
            # safe match and must now exercise the conflict branch explicitly.
            verify("guide_one", "guide")
        with sqlite3.connect(db) as conn:
            conn.executemany(
                "UPDATE skills SET meta=? WHERE id=? AND source='local'",
                [(json.dumps({"market_id": "duplicate"}), row[0]) for row in rows],
            )
        verify("remote-alias", "duplicate")
    finally:
        with sqlite3.connect(db) as conn:
            conn.executemany(
                "UPDATE skills SET meta=? WHERE id=? AND source='local'",
                [(row[2], row[0]) for row in rows],
            )


def _market_skill_state(request, db):
    # Both records live only in the synthetic library. One is present in the page cache;
    # the other is injected as a local card. Neither is ever executed.
    with sqlite3.connect(db) as conn:
        rows = conn.execute("SELECT id,name,is_active,auto_load FROM skills WHERE source='local'").fetchall()
    assert len(rows) == 2 and "guide_one" in {row[1] for row in rows}
    expected = {row[1]: row[0] for row in rows}
    try:
        for active, auto in ((1, 0), (0, 1), (1, 1), (0, 0)):
            with sqlite3.connect(db) as conn:
                conn.executemany(
                    "UPDATE skills SET is_active=?,auto_load=? WHERE id=? AND source='local'",
                    [(active, auto, row[0]) for row in rows],
                )
            for route in ("market/browse?kind=skill", "market/catalog?kind=skill"):
                cards = request("GET", route)["items"]
                matches = [item for item in cards if item["name"] in expected]
                assert len(matches) == 2 and {item["name"] for item in matches} == set(expected)
                for item in matches:
                    assert item["installed"] is True and item["localId"] == expected[item["name"]]
                    assert item["enabled"] is bool(active and auto), f"market-visible:{route}:{active}:{auto}"
    finally:
        with sqlite3.connect(db) as conn:
            conn.executemany(
                "UPDATE skills SET is_active=?,auto_load=? WHERE id=? AND source='local'",
                [(row[2], row[3], row[0]) for row in rows],
            )


def verify(request, client, events, clean, profile, db):
    assert profile.parent.parent.name.startswith("chatcoder-synthetic-")
    market = profile / "market"
    assert market == Path(os.environ["CHATCODER_MARKET_DIR"])
    for kind in ("connector", "skill"):
        (market / "details" / kind).mkdir(parents=True)

    def cached(kind, name, ident, keyword="", stale=False, page=1, size=40, category="", sort="hot"):
        key = f"{kind}|{page}|{size}|{keyword}|{category}|{sort}"
        code = hashlib.sha1(key.encode(), usedforsecurity=False).hexdigest()[:16]
        value = dict(ok=True, kind=kind, page=page, pageSize=size, lastPage=2, total=2,
                     items=[dict(name=name, kind=kind, id=f"{kind}:{ident}", displayName="Catalog")],
                     categories=[dict(code="code", label="Coding", count=2), dict(code="Other", count=0)],
                     marketUrl="https://example.invalid", cached=False, installedCount=0,
                     _cached_at=1 if stale else time.time())
        (market / (kind + "-" + code + ".json")).write_text(json.dumps(value), encoding="utf8")

    def detail(kind, ident, **fields):
        path = market / "details" / kind / (ident + ".json")
        path.write_text(json.dumps(dict(kind=kind, ident=ident, **fields)), encoding="utf8")

    cached("skill", "guide_one", "catalog-guide-one")
    cached("skill", "guide_one", "catalog-guide-one", keyword="demo", stale=True, page=2, size=60, sort="new")
    cached("plugin", "sample", "addon", keyword="design")
    cached("connector", "Loop", "local")
    browse = "market/browse"
    request("GET", browse + "?kind=invalid", 400)
    request("GET", browse + "?page_size=oops", 422)
    page = request("GET", browse + "?kind=skill&category=全部&sort=other")
    assert page["cached"] and page["categories"][0]["label"] == "代码开发"
    assert page["items"][-1]["installed"]
    _market_skill_state(request, db)
    _conflicting_skills(request, profile, db)
    cached("skill", "guide_one", "catalog-guide-one")
    stale = request("GET", browse + "?kind=skill&keyword=demo&page=2&page_size=90&sort=new")
    assert stale["degraded"] and len(stale["items"]) == 1
    request("GET", browse + "?kind=plugin&keyword=design")
    assert not request("GET", browse + "?kind=connector")["items"][-1]["installed"]
    assert request("GET", browse + "?kind=connector&keyword=absent")["degraded"]

    detail("connector", "missing", config={})
    detail("connector", "local", description_cn="仅限离线", config={
        "servers": [dict(name="Loop", url="http://127.0.0.1:30184/view", protocol="streamable_http")]
    })
    install = "market/install"
    request("POST", install, 400, json={"kind": "unknown", "ident": "unused"})
    request("POST", install, 400, json={"kind": "connector", "ident": "missing"})
    for _ in range(2):
        out = request("POST", install, json={"kind": "connector", "ident": "local"})
        assert out["connectors"] == ["Loop"] and out["enabled"] is False
    assert request("GET", browse + "?kind=connector")["items"][-1]["installed"]
    detail("skill", "note", skill_name="sample-notes", skill_name_cn="示例", description_cn="资料",
           readme_content="# Market note\n\nOnly local Markdown.\n")
    doc = request("POST", install, json={"kind": "skill", "ident": "note", "display_name": "离线说明"})
    assert Path(doc["path"]) == profile / "market-docs/qoder/sample-notes"
    events.append(["market document", (Path(doc["path"]) / "SKILL.md").read_text(encoding="utf8")])
    with sqlite3.connect(db) as conn:
        rows = conn.execute("SELECT name,display_name,description,source,transport,url,is_active FROM mcp_servers WHERE name='Loop'").fetchall()
        assert len(rows) == 1 and rows[0][-1] == 0
        events.append(["market connector", [list(row) for row in rows]])
        rows = conn.execute("SELECT name,display_name,description,source,path FROM skills WHERE name='sample-notes'").fetchall()
        events.append(["market skill", clean([list(row) for row in rows])])
        if profile.name == "rust":
            assert conn.execute("SELECT is_active,auto_load FROM skills WHERE name='sample-notes'").fetchone() == (0, 0)

    package_root = profile / "packages"
    package_root.mkdir()
    path = package_root / "fixture.zip"
    meta = dict(appId="news", version="1.0.1", name="离线包", description="资料",
                entry="info.txt", methods=[dict(name="preview")], permissions=[], runtime={})
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as z:
        for path_in_zip, data in [("archive/manifest.json", json.dumps(meta, ensure_ascii=False)), ("archive/info.txt", "Synthetic")]:
            member = zipfile.ZipInfo(path_in_zip, date_time=(2026, 1, 1, 0, 0, 0))
            member.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(member, data)
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    package = package_root / (digest + ".ccapp")
    package.write_bytes(raw)
    ref = dict(appId="news", version="1.0.1")
    item = dict(**ref, name="离线包", desc="资料", authorId="local", sha256=digest, size=len(raw))
    index = profile / "library/.community/cache.json"

    initial_index = index.read_bytes()

    def update():
        index.write_text(json.dumps({"apps": [item], "_cachedAt": time.time()}), encoding="utf8")

    update()
    route = "community/install"
    request("POST", route, 404, json={"appId": "other", "version": "1.0.1"})
    request("POST", route, 404, json={"appId": "news", "version": "bad"})
    request("PUT", "community/blocklist", json={"apps": ["news"]})
    request("POST", route, 404, json=ref)
    request("PUT", "community/blocklist", json={"apps": []})
    item["size"] += 1
    update()
    request("POST", route, 422, json=ref)
    item["size"] -= 1
    update()
    package.write_bytes(b"archive incomplete")
    request("POST", route, 422, json=ref)
    package.write_bytes(raw)
    result = request("POST", route, json=ref)
    assert result["enabled"] is False and result["sha256"] == digest
    target = Path(result["path"])
    assert (target / "info.txt").read_text(encoding="utf8") == "Synthetic"
    assert result["origin"] == json.loads((target / ".origin.json").read_text(encoding="utf8"))
    assert request("GET", "community/detail?appId=news&version=1.0.1")["installed"]
    request("DELETE", "microapps/news/all")
    index.write_bytes(initial_index)
