"""设置→记忆真实 UI：只走假网络和本次 Chromium 的内存配置。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs,  unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import expect, sync_playwright

api = runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]


def run(dist, out):
    out.mkdir(exist_ok=True, parents=True)
    rows=[{"id":i,"text":"样例记录 %03d"%i,"kind":"fact","scope":["global","project","session"][(i-1)%3],
        "session_id":1,"candidate":i==1,"usage_count":3,"generated_at":"2026-12-12T01:00:00Z"} for i in range(1,1201)]
    errors, lists, counts, changes, held = [], [], [], [], []
    preference = {"memory_enabled":True}
    stale = False
    pref_mode, wrong_receipt = "legacy", True
    pref_reads, pref_writes = [], []

    def route(req):
        nonlocal wrong_receipt
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            return req.abort()
        method=req.request.method
        query=parse_qs(url.query)
        if url.path == "/api/settings/global":
            if method=="PUT":
                assert not query and req.request.post_data_json=={"memory_enabled":False}
                pref_writes.append(req.request.post_data_json)
                if wrong_receipt:
                    wrong_receipt=False
                    return req.fulfill(json={"memory_enabled":True})
                preference.update(req.request.post_data_json)
                changes.append("toggle")
            if query:
                assert method=="GET" and query=={"include_memory_runtime":["1"]}
                pref_reads.append(pref_mode)
                if pref_mode=="unsupported":
                    return req.fulfill(json={**preference,"memory_runtime":{"version":1,"automatic_generation":"not_available"}})
                if pref_mode=="unknown":
                    return req.fulfill(json={**preference,"memory_runtime":{"version":2}})
                if pref_mode=="bad_preference":
                    return req.fulfill(json={"memory_enabled":"false"})
            return req.fulfill(json=preference)
        if url.path.startswith("/api/memories"):
            visible=[r for r in rows if query.get("include_candidate")!=["false"] or not r["candidate"]]
            if url.path.endswith("/counts"):
                counts.append(query)
                values={name:sum(r["scope"]==name for r in visible) for name in ("session","global","project")}
                return req.fulfill(json={**values,"all":len(visible)})
            if url.path=="/api/memories":
                lists.append(query)
                if query.get("q")==["过期"]:
                    held.append(req)
                    return
                if "scope" in query:
                    visible=[r for r in visible if r["scope"]==query["scope"][0]]
                if "q" in query:
                    visible=[r for r in visible if query["q"][0] in r["text"]]
                if stale:
                    visible=[dict(r,text="变化后的记录") for r in visible]
                return req.fulfill(json=visible[:500])
            idx=int(url.path.split("/")[3])
            target=next(row for row in rows if row["id"]==idx)
            if method=="PATCH":
                assert idx==1 and req.request.post_data_json=={"text":"样例记录 001"}
                target["candidate"]=False
                changes.append(["confirm",idx])
            elif method=="POST":
                assert idx==2 and req.request.post_data_json=={"target_scope":"global"}
                target["scope"]="global"
                changes.append(["global",idx])
            elif method=="DELETE":
                changes.append(["delete",idx])
                if idx==2:
                    return req.fulfill(status=422,json={"detail":"合成失败"})
                rows.remove(target)
            else:
                return req.abort()
            return req.fulfill(json={"ok":True})
        if url.path.startswith("/api/"):
            return req.fulfill(json=api(url.path, False))
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width":1400,"height":900}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:240]))
        page.set_default_timeout(7000)
        page.goto("http://local.ui/index.html", wait_until="load", timeout=90000)
        page.locator('.wb-shell[data-native-shell="vue"]').wait_for()
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        nav = page.locator(".wb-settings")
        nav.locator('button[data-page="appearance"]').wait_for()
        page.wait_for_timeout(600)
        nav.locator('[data-page="memory"]').click()
        view=page.locator(".wb-memory")
        view.locator(".mr-row").first.wait_for()
        assert view.locator(".mr-row").count()==30
        view.get_by_text("仅展示最常用的 500",exact=False).wait_for()
        assert len(counts)==1
        expect(view.get_by_role("heading",name="全局记忆",exact=True)).to_be_visible()
        automatic=view.get_by_role("switch",name="AI 主动生成记忆",exact=True)
        expect(view.get_by_text("未核实自动生成是否运行",exact=False)).to_be_visible()
        expect(automatic).to_have_attribute("aria-checked","true")
        automatic.click()
        expect(view.get_by_text("未确认保存",exact=False)).to_be_visible()
        expect(view.get_by_text("上次读取偏好：开启",exact=False)).to_be_visible()
        assert not changes and len(pref_writes)==1
        view.get_by_role("button",name="重新读取",exact=True).click()
        expect(automatic).to_have_attribute("aria-checked","true")
        automatic.click()
        expect(automatic).to_have_attribute("aria-checked","false")
        assert changes==["toggle"] and len(pref_writes)==2
        def check_page():
            return view.evaluate("""e=>{
              const scroll=e.querySelector(".mr-scroll"), pager=e.querySelector(".n-pagination")
              return {visible:Math.round(scroll.clientHeight),full:scroll.scrollHeight,
                bottom:Math.round(pager.getBoundingClientRect().bottom),height:window.innerHeight}
            }""")
        initial=check_page()
        assert initial["visible"]<initial["full"] and initial["bottom"]<=initial["height"],initial
        view.locator(".n-pagination").get_by_text("2",exact=True).first.click()
        view.get_by_text("样例记录 091",exact=True).wait_for()
        view.locator(".n-pagination").get_by_text("1",exact=True).first.click()
        view.locator(".mr-text").filter(has_text="样例记录 001").wait_for()
        page.screenshot(path=str(out/"memory.png"))
        view.locator(".mr-text").first.click()
        dialog=page.locator(".wb-memory-modal").last
        label=dialog.locator("textarea")
        label.fill("🐘"*501)
        assert dialog.get_by_role("button",name="保存",exact=True).is_disabled()
        label.fill("样例记录 001")
        dialog.get_by_role("button",name="保存",exact=True).click()
        dialog.wait_for(state="hidden")
        view.locator(".mr-row").first.wait_for()
        assert changes[-1]==["confirm",1]
        assert not view.get_by_text("候选",exact=True).count()
        search=view.get_by_label("搜索记忆",exact=True)
        search.fill("过期")
        page.wait_for_timeout(600)
        assert held
        search.fill("1178")
        view.get_by_text("样例记录 1178",exact=True).wait_for()
        expect(view.get_by_role("heading",name="项目记忆",exact=True)).to_be_visible()
        held.pop().fulfill(json=[rows[0]])
        page.wait_for_timeout(400)
        assert view.get_by_text("样例记录 1178",exact=True).count()==1
        assert len(counts)==2,counts
        search.fill("002")
        view.get_by_text("样例记录 002",exact=True).click()
        dialog.get_by_role("button",name="提升为全局记忆").click()
        dialog.get_by_text("所有项目都可使用",exact=False).wait_for()
        assert len(changes)==2
        dialog.get_by_role("button",name="确认变更").click()
        dialog.wait_for(state="hidden")
        assert changes[-1]==["global",2]
        search.fill("")
        view.get_by_text("样例记录 001",exact=True).wait_for()
        view.locator(".mr-row").first.get_by_role("button",name="删除").click()
        stale=True
        dialog.get_by_role("button",name="确认删除").click()
        dialog.get_by_text("记录已更新",exact=False).wait_for()
        assert len(changes)==3
        stale=False
        dialog.get_by_role("button",name="取消").click()
        dialog.wait_for(state="hidden")
        view.get_by_text("样例记录 001",exact=True).wait_for()
        view.get_by_text("选择本页",exact=True).click()
        view.get_by_role("button",name="删除所选",exact=True).click()
        assert dialog.locator("li").count()==30
        dialog.get_by_role("button",name="确认删除").click()
        dialog.wait_for(state="hidden")
        view.get_by_text("已删除 1 条。操作已停止",exact=False).wait_for()
        assert changes[3:]==[["delete",1],["delete",2]]
        view.get_by_role("switch",name="显示候选记忆",exact=True).click()
        view.locator(".mr-row").first.wait_for()
        assert counts[-1]=={"include_candidate":["false"]}
        view.get_by_role("button",name="项目 ",exact=False).first.click()
        view.locator(".mr-row").first.wait_for()
        assert lists[-1]=={"scope":["project"],"include_candidate":["false"]},lists[-1]
        expect(view.locator(".mr-scope-heading")).to_have_count(0)
        page.set_viewport_size({"width":640,"height":840})
        page.wait_for_timeout(400)
        assert view.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        narrow=check_page()
        assert narrow["visible"]<narrow["full"] and narrow["bottom"]<=narrow["height"],narrow
        page.screenshot(path=str(out/"memory-narrow.png"))
        def reopen_memory(mode):
            nonlocal pref_mode
            pref_mode=mode
            nav.locator('button[data-page="appearance"]').click()
            view.wait_for(state="detached")
            nav.locator('button[data-page="memory"]').click()
            view.wait_for()

        reopen_memory("unsupported")
        expect(view.get_by_text("当前后端不支持自动提取",exact=False)).to_be_visible()
        expect(view.get_by_text("已保存偏好：关闭",exact=False)).to_be_visible()
        expect(automatic).to_have_count(0)
        view.get_by_role("switch",name="显示候选记忆",exact=True).click()
        view.locator(".mr-row").first.wait_for()
        assert lists[-1]=={"include_candidate":["false"]}
        reopen_memory("unknown")
        expect(view.get_by_text("未能核对自动生成设置",exact=False)).to_be_visible()
        expect(automatic).to_have_count(0)
        reopen_memory("bad_preference")
        expect(view.get_by_text("偏好未核对",exact=True)).to_be_visible()
        expect(automatic).to_have_count(0)
        assert pref_reads==["legacy","legacy","unsupported","unknown","bad_preference"]
        assert len(pref_writes)==2
        report={"initialBox":initial,"narrowBox":narrow,"errors":errors,"initial":1200,"limit":500,"mounted":30,"staleSearchDiscarded":True,
            "searchedBeyondCap":True,"staleChangeBlocked":True,"partialDeleteStopped":True,
            "optInCapabilityGate":True,"checkedPreferenceReceipt":True,"visibleScopeHeadings":True,
            "listReads":len(lists),"countReads":len(counts),"writes":changes}
        assert not errors,errors
        (out/"memory.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
        print(json.dumps(report,ensure_ascii=False))
        browser.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
