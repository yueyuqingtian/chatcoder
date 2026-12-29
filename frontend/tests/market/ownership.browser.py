"""市场卡操作前后核对合成登记。服务只在内存中，所有意外请求直接中止，不访问用户目录。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

ref = runpy.run_path(str(Path(__file__).parent / "market.browser.py"))
button = ref["button"]
KINDS = {"skill": ("skills", 7), "connector": ("mcp-servers", 8)}


def trial(browser, dist, out, legacy, prior):
    page = browser.new_page(viewport={"width": 1240, "height": 790}, service_workers="block")
    page.set_default_timeout(7000)
    lane = "old" if legacy else "vue"
    bad, writes, reads, browsed = [], [], [], []
    stage, group = "initial", "plugin"
    active = True
    result = dict(lane=lane, bad=bad, writes=writes, reads=reads)

    def serve(req):
        nonlocal active
        request = req.request
        u = urlsplit(request.url)
        query = parse_qs(u.query)
        if u.hostname != "local.ui":
            bad.append("external")
            return req.abort()
        if request.method != "GET":
            path, number = KINDS[group]
            if u.path != f"/api/{path}/{number}" or request.method not in {"PATCH", "DELETE"}:
                bad.append((request.method, u.path))
                return req.abort()
            writes.append([stage, request.method, u.path])
            if not stage.startswith("valid"):
                return req.fulfill(status=409, json={"message": "仅合成：旧登记已更改"})
            if request.method == "PATCH":
                assert request.post_data_json == {"is_active": False}
                active = False
                return req.fulfill(json={"name": "local-view", "id": number, "is_active": False})
            return req.fulfill(json={"ok": True})
        if u.path == "/api/market/browse":
            which = query["kind"][0]
            browsed.append((stage, which))
            items = []
            if which in KINDS:
                n = KINDS[which][1]
                items = [dict(ref["item"](which, 1), id=which + ":view", name="registry-view",
                              localId=n, localName="local-view", marketId="view", displayName="校对条目",
                              source="qoder", group=None, enabled=True)]
            return req.fulfill(json=dict(ok=True, kind=which, items=items, page=1, lastPage=1,
                                         total=len(items), categories=[]))
        if u.path.startswith("/api/"):
            if group in KINDS and stage != "initial":
                path, number = KINDS[group]
                if u.path == "/api/" + path:
                    reads.append([stage, group, u.query])
                    assert query.get("summary") == ["true"]
                    assert query.get("id", [str(number)]) == [str(number)]
                    row = dict(id=number, name="local-view", is_active=active, auto_load=True)
                    if stage.startswith("renamed"):
                        row["name"] = "other-record"
                    if stage.startswith("switched"):
                        row["is_active"] = False
                    if stage.startswith("manual"):
                        row["auto_load"] = False
                    values = [] if stage.startswith("absent") else [row]
                    if stage.startswith("duplicate"):
                        values.append(dict(row, name="another"))
                    return req.fulfill(json=values)
            return req.fulfill(json=ref["base"](u.path, False))
        item = (dist / unquote(u.path.lstrip("/"))).resolve()
        return req.fulfill(path=item) if item.is_file() and item.is_relative_to(dist) else req.abort()

    page.route(re.compile("^https?://"), serve)
    page.route_web_socket(re.compile("^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: bad.append(str(e)[:120]))
    panel = page.locator(".market-panel")
    tabs = panel.locator('.mkt-topbar [aria-label="拓展类型"] button')
    card = panel.locator(".mkt-card").filter(has_text="校对条目")
    control = card.get_by_role("switch")

    def refreshed():
        for _ in range(200):
            if (stage, group) in browsed:
                break
            page.wait_for_timeout(35)
        assert (stage, group) in browsed, (browsed, writes, bad)
        expect(control).to_have_attribute("aria-disabled", "false")
        expect(control).to_have_attribute("aria-checked", "true")

    try:
        page.goto("http://local.ui/index.html" + ("?legacy=1" if legacy else ""), timeout=90000)
        if legacy:
            page.locator(".sb-nav-item").filter(has_text=re.compile("拓展|扩展")).first.click()
        else:
            page.locator('.wb-primary [data-nav="skills"]').click()
        expect(tabs).to_have_count(4)
        for index, kind in enumerate(KINDS, 1):
            stage, group, active = "initial", kind, True
            tabs.nth(index).click()
            expect(control).to_have_attribute("aria-checked", "true")
            problems = ["renamed", "switched", "absent", "duplicate"]
            if group == "skill":
                problems.append("manual")
            stages = [(v, how) for v in problems for how in ("toggle", "delete")]
            if prior:
                stages = stages[:2]
            for problem, action in stages:
                count = len(writes)
                stage = problem + ":" + action
                if action == "toggle":
                    control.click()
                else:
                    card.get_by_text("校对条目", exact=True).first.click()
                    button(page.get_by_role("dialog").first, "删除").click()
                    button(page, "删除").last.click()
                refreshed()
                if not prior:
                    assert len(writes) == count and reads[-1][:2] == [stage, group], writes
            if prior:
                continue
            stage = "valid:" + group
            control.click()
            expect(control).to_have_attribute("aria-checked", "false")
            expect(control).to_have_attribute("aria-disabled", "false")
            assert writes[-1] == [stage, "PATCH", "/api/" + KINDS[group][0] + "/" + str(KINDS[group][1])]
        assert not bad and (prior or len(writes) == len(KINDS)), result
    finally:
        (out / (lane + ".json")).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
        print(lane, "writes", writes, "reads", len(reads), "bad", bad, flush=True)
        page.close()


if __name__ == "__main__":
    options = ArgumentParser()
    options.add_argument("dist", type=Path)
    options.add_argument("out", type=Path)
    options.add_argument("--prior", action="store_true")
    args = options.parse_args()
    dist = args.dist.resolve()
    assert not (dist / "performance.html").exists()
    print("ordinary", sha256((dist / "index.html").read_bytes()).hexdigest(), flush=True)
    args.out.mkdir(parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for old in (False, True):
            trial(browser, dist, args.out, old, args.prior)
        browser.close()
