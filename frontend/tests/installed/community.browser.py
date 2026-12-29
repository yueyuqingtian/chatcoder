"""两壳设置 → 拓展 → 微应用。全内存路由，不访问实际社区、目录、浏览器或剪贴板。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("catalog-guards.browser.py")))
button = base["button"]
API = base["API"]


def until(page, f):
    for _ in range(150):
        if f():
            return
        page.wait_for_timeout(50)
    raise AssertionError("没有收到预期的本地动作")


def go(page, classic):
    page.goto("http://local.ui/index.html" + ("?legacy=1" if classic else ""), timeout=90000)
    if classic:
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        page.locator(".app-pane-left").get_by_text(re.compile("^(拓展|扩展|扩展管理)$")).first.click()
    else:
        button(page, "连接模型").click()
        page.locator('.wb-settings [data-page="extensions"]').click()
    tabs = page.locator('[aria-label="按类型筛选"]').first
    tabs.wait_for()
    return tabs


def pick(tabs, text):
    tabs.get_by_text(re.compile("^" + text + r"(\s*\d+)?$")).first.click()


def trial(browser, dist, out, classic, before):
    page = browser.new_page(viewport={"width": 1390, "height": 800}, service_workers="block")
    page.set_default_timeout(9000)
    page.emulate_media(reduced_motion="reduce")
    errors, reads, writes, delayed, block_calls, removals = [], [], [], [], [], []
    state = {"repo": "sample/first", "stage": "boot", "hold": True,
             "blocked": {"users": [f"作者{i:03}" for i in range(270)], "apps": ["demo.learn"]}}
    result = dict(classic=classic, writes=writes, removals=removals, errors=errors, widths=[])

    def serve(r):
        req = r.request
        u = urlsplit(req.url)
        if u.hostname != "local.ui":
            errors.append("external")
            return r.abort()
        if u.path == "/api/microapps" and req.method == "GET":
            reads.append("root")
            return r.fulfill(json={"root": "C:/synthetic/" + "book/" * 26, "apps": []})
        if u.path == "/api/settings/global" and state["stage"] != "boot":
            if req.method == "GET":
                reads.append("repo")
                if state["stage"] == "missing":
                    return r.fulfill(status=503, json={"detail":"合成读取失败"})
                return r.fulfill(json={"community_repo":state["repo"]})
            if req.method == "PUT":
                body = req.post_data_json
                assert set(body) == {"community_repo"}
                value = body["community_repo"]
                writes.append(value)
                if value == "sample/second" and state["hold"]:
                    delayed.append((r, body))
                    return
                if value == "sample/conflict":
                    return r.fulfill(json={"community_repo":"not/confirmed"})
                state["repo"] = value
                return r.fulfill(json=body)
        if u.path == "/api/community/blocklist":
            block_calls.append(req.method)
            if req.method == "GET":
                return r.fulfill(json=state["blocked"])
            if req.method == "PUT":
                patch = req.post_data_json
                assert list(patch) in (["users"], ["apps"])
                kind = next(iter(patch))
                removals.append([kind,len(patch[kind])])
                if state["stage"] == "hold":
                    delayed.append((r,patch))
                    return
                if state["stage"] != "wrong":
                    state["blocked"].update(patch)
                return r.fulfill(json=state["blocked"])
        if req.method != "GET":
            errors.append([req.method,u.path])
            return r.abort()
        if u.path in ("/api/skills", "/api/plugins/installed", "/api/mcp-servers"):
            return r.fulfill(json=[])
        if u.path.startswith("/api/"):
            return r.fulfill(json=API(u.path, False))
        path=(dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=path) if path.is_relative_to(dist) and path.is_file() else r.abort()

    page.route(re.compile(r"^https?://"), serve)
    page.route_web_socket(re.compile(r"^wss?://"),lambda w:None)
    page.on("pageerror", lambda e:errors.append(str(e)[:160]))
    try:
        tabs = go(page,classic)
        until(page,lambda: "root" in reads)
        page.wait_for_timeout(240)
        start_roots=reads.count("root")
        state["stage"]="missing"
        pick(tabs,"微应用")
        area=page.locator(".mas").first
        repo=area.get_by_label("社区仓库地址", exact=True)
        repo.wait_for()
        until(page,lambda: "repo" in reads)
        page.wait_for_timeout(280)
        result["editableAfterFailedRead"] = repo.is_enabled()
        result["additionalRootReads"] = reads.count("root") - start_roots
        assert result["editableAfterFailedRead"] is before
        state["stage"]="read"
        if before:
            pick(tabs,"全部")
            repo.wait_for(state="hidden")
            pick(tabs,"微应用")
        else:
            expect(button(area,"打开目录")).to_be_disabled()
            button(area,"重读仓库").click()
        expect(repo).to_have_value("sample/first")
        assert not block_calls
        await_name="sample/second"
        await_later="sample/third"
        await_final="sample/fourth"
        repo.fill(await_name)
        until(page, lambda: len(delayed)==1)
        repo.fill(await_later)
        page.wait_for_timeout(480)
        repo.fill(await_final)
        pick(tabs,"全部")
        repo.wait_for(state="hidden")
        page.wait_for_timeout(350)
        result["writesBeforeFirstAcknowledgement"]=len(writes)
        assert len(writes)==(3 if before else 1),writes
        r,body=delayed.pop()
        state["repo"]=body["community_repo"]
        r.fulfill(json=body)
        if not before:
            until(page,lambda: state["repo"]==await_final)
            assert writes==[await_name,await_final]
        page.wait_for_timeout(260)
        pick(tabs,"微应用")
        expected=await_name if before else await_final
        expect(repo).to_have_value(expected)
        result["reopened"]=expected
        if not before:
            repo.fill("sample/")
            page.wait_for_timeout(510)
            assert len(writes)==2
            repo.fill("sample/conflict")
            expect(button(area,"重读仓库")).to_be_visible()
            expect(repo).to_have_value("sample/conflict")
            button(area,"重读仓库").click()
            button(area,"使用当前设置").click()
            expect(repo).to_have_value(await_final)
            assert len(writes)==3
        button(area,"查看与解除").click()
        rows=area.locator(".mas-blocklist-row")
        rows.first.wait_for()
        result["blockedMounted"]=rows.count()
        assert len(block_calls)==1
        if not before:
            assert rows.count()<=25
            search=area.get_by_label("搜索屏蔽清单",exact=True)
            search.fill("作者269")
            expect(rows).to_have_count(1)
            expect(rows.first).to_contain_text("作者269")
            search.fill("")
            expect(rows).to_have_count(25)
            for width in (320,390,640,1390):
                page.set_viewport_size({"width":width,"height":680})
                page.wait_for_timeout(250)
                diff=area.evaluate("e=>e.scrollWidth-e.clientWidth")
                result["widths"].append([width,diff])
                assert diff<=1
                if width==320:
                    repo.scroll_into_view_if_needed()
                    page.screenshot(path=str(out/("classic.png" if classic else "vue.png")))
            state["blocked"]["users"].append("新作者")
            rows.first.get_by_role("button").click()
            expect(area).to_contain_text("清单已更改")
            assert not removals
        else:
            assert rows.count()==271
        state["stage"]="hold"
        rows.first.get_by_role("button").click()
        until(page,lambda:len(delayed)==1)
        result["otherUnblockEnabled"]=rows.nth(1).get_by_role("button").is_enabled()
        assert result["otherUnblockEnabled"] is before
        r,patch=delayed.pop()
        state["blocked"].update(patch)
        r.fulfill(json=state["blocked"])
        expect(rows.first).to_contain_text("作者001")
        if not before:
            state["stage"]="wrong"
            rows.last.get_by_role("button").click()
            expect(area).to_contain_text("未确认解除结果")
            button(area,"重读清单").click()
            expect(rows.last).to_contain_text("demo.learn")
            assert removals==[["users",270],["apps",0]]
        result.update(reads=reads,blockRequests=block_calls)
        assert not errors, errors
        return result
    finally:
        (out/("classic.json" if classic else "vue.json")).write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        page.close()


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--before",action="store_true")
    opts=p.parse_args()
    dist=opts.dist.resolve(strict=True)
    assert not (dist / "performance.html").exists()
    opts.out.mkdir(parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        trials=[trial(browser,dist,opts.out,classic,opts.before) for classic in (False,True)]
        browser.close()
    data=dict(trials=trials,index=sha256((dist/"index.html").read_bytes()).hexdigest(),before=opts.before)
    print(data)
    (opts.out/"result.json").write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding="utf8")
