"""协作设置：所有数据走本机合成内存结果，不连接真实账户或命令。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy
from playwright.sync_api import sync_playwright,expect

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]

def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    errors,writes,outside,scans=[],[],[],[]
    account_reads=[]
    cfg={"collab_default_strategy":"relay","collab_handoff_include_tools":False,"collab_member_timeout_sec":0}
    first=True
    def route(req):
        nonlocal first
        u=urlsplit(req.request.url)
        verb=req.request.method
        if u.hostname!="local.ui":
            outside.append(u.hostname)
            return req.abort()
        if u.path=="/api/settings/global":
            if verb=="PUT":
                body=req.request.post_data_json
                writes.append(body)
                if first:
                    first=False
                    return req.fulfill(status=400,json={"detail":"合成失败"})
                cfg.update(body)
            return req.fulfill(json=cfg)
        if u.path=="/api/collaboration/capabilities":
            return req.fulfill(json={"contract_version":2,"cli_picker":False,"bounds":{
                "collab_exchange_limit":[1,10000],"collab_handoff_rounds":[0,10000],
                "collab_handoff_max_chars":[1000,1000000],"collab_member_timeout_sec":[0,7200]}})
        if u.path.startswith("/api/collaboration/agents/"):
            scans.append({"agent":u.path.split("/")[-1],"query":u.query,"saved":list(cfg)})
            return req.fulfill(json={"installed":False,"models":[],"path":"","error":"模拟离线"})
        if u.path=="/api/collaboration/accounts" and verb=="GET":
            account_reads.append(u.query)
            # plan-co25-1 首次读不到列表、已有旧值后刷新失败与正常空列表不能显示成同一种状态。
            if len(account_reads) in (1,2,4):
                return req.fulfill(status=503,json={"detail":"离线"})
            if u.query=="snapshot=1":return req.fulfill(json=[])
            if u.query=="refresh=1":
                return req.fulfill(json=[dict(id=41,label="模拟配额",provider="codex",plan_type="",
                    email="",account_uid="demo",is_active=False,status="ok",min_remaining_pct=52,
                    buckets=[dict(id="offline",label="模拟周期",window="day",remaining_pct=52,used_pct=48,
                                  reset_at="")],quota_stale=False,error="")])
            outside.append("unexpected account mode")
            return req.abort()
        if u.path.startswith("/api/collaboration/"):
            if verb!="GET" or "login" in u.path:outside.append(u.path)
            return req.fulfill(json=[])
        if u.path.startswith("/api/"):return req.fulfill(json=api(u.path,False))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):return req.abort()
        return req.fulfill(path=item)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1280,"height":800},service_workers="block")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:150]))
        page.set_default_timeout(9000)
        page.goto("http://local.ui/index.html",timeout=90000)
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        nav=page.locator(".wb-settings")
        nav.locator('button[data-page="collaboration"]').click()
        root=page.locator(".wb-collaboration")
        root.wait_for()
        def press(text):
            root.get_by_role("button",name=text,exact=True).click()
        def choose(label,item):
            root.get_by_role("combobox",name=label,exact=True).click()
            page.get_by_role("option",name=item,exact=True).click()
        def section(label):
            if root.locator(".co2-narrow").is_visible():
                choose("协作设置分区",label)
            else:
                root.get_by_role("tab",name=label,exact=True).click()
        expect(root.get_by_role("tab")).to_have_count(8)
        assert not writes
        section("接入与账号")
        root.get_by_text("0 / 3 可用",exact=True).wait_for()
        accounts=root.locator('[data-widget="accounts"] .co-acct-wrap')
        expect(accounts.get_by_role("alert")).to_contain_text("未能读取协作账号")
        expect(accounts.get_by_text("没有已登记的",exact=False)).to_have_count(0)
        assert account_reads==["snapshot=1","refresh=1"],account_reads
        press("重新读取")
        accounts.get_by_text("剩余 52%",exact=True).wait_for()
        expect(accounts.get_by_text("没有已登记的 Antigravity 账号。",exact=True)).to_be_visible()
        press("刷新额度")
        expect(accounts.get_by_role("alert")).to_contain_text("当前显示上次读取的结果")
        expect(accounts.get_by_text("剩余 52%",exact=True)).to_be_visible()
        expect(accounts.get_by_text("上次成功额度",exact=False)).to_be_visible()
        press("重新读取")
        expect(accounts.get_by_role("alert")).to_have_count(0)
        expect(accounts.get_by_text("上次成功额度",exact=False)).to_have_count(0)
        assert account_reads==["snapshot=1"]+["refresh=1"]*4,account_reads
        page.set_viewport_size({"width":640,"height":710})
        page.wait_for_timeout(360)
        assert accounts.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
        page.set_viewport_size({"width":1280,"height":800})
        section("团队模板")
        expect(root.get_by_text("还没有团队模板",exact=True)).to_be_visible()
        section("角色库")
        expect(root.get_by_label("搜索角色",exact=True)).to_be_visible()
        section("外观与动效")
        expect(root.get_by_role("combobox",name="外观",exact=True)).to_be_visible()
        section("执行权限")
        choose("Codex 沙盒范围","只读")
        page.locator(".n-dialog").get_by_text("取消",exact=True).click()
        page.locator(".n-dialog").wait_for(state="hidden")
        assert not writes
        section("协作偏好")
        choose("默认协作方式","独立回答")
        root.get_by_role("alert").wait_for()
        press("重试")
        root.get_by_text("已保存",exact=True).wait_for()
        assert writes==[{"collab_default_strategy":"parallel"}]*2,writes
        section("上下文与交接")
        expect(root.get_by_label("无进展超时",exact=True)).to_have_value("0")
        prompt=root.get_by_label("协作附加提示词",exact=True)
        prompt.fill("草稿甲")
        prompt.fill("草稿乙")
        page.wait_for_timeout(510)
        assert writes[-1]=={"collab_system_prompt":"草稿乙"}
        page.set_viewport_size({"width":640,"height":710})
        page.wait_for_timeout(410)
        assert root.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        page.screenshot(path=str(out/"collaboration.png"))
        section("消息展示")
        root.get_by_label("显示实时上下文占用条",exact=True).first.click()
        root.get_by_text("已保存",exact=True).wait_for()
        assert writes[-1]=={"collab_show_context_bar":False}
        section("接入与账号")
        press("自定义命令行路径")
        expect(root.get_by_text("请在新版桌面端选择程序",exact=True)).to_have_count(2)
        assert root.locator("#cc-custom-cli input").count()==0
        press("重新扫描")
        page.wait_for_timeout(620)
        refreshed=[s for s in scans if s["query"]=="refresh=true"]
        assert len(refreshed)==3 and all("collab_show_context_bar" in s["saved"] for s in refreshed),scans
        page.set_viewport_size({"width":1280,"height":800})
        page.wait_for_timeout(400)
        section("上下文与交接")
        prompt.fill("退出前输入")
        nav.locator('button[data-page="appearance"]').click()
        root.wait_for(state="detached")
        page.wait_for_timeout(440)
        assert writes[-1]=={"collab_system_prompt":"退出前输入"}
        result={"sections":8,"writes":writes,"accountReads":account_reads,"permissionCancel":True,"refreshAfterWrite":3,
            "unmountFlush":True,"narrow":True,"errors":errors,"outside":outside}
        assert len(writes)==5 and not errors and not outside,result
        print(result)
        (out/"collaboration.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    args=p.parse_args()
    run(args.dist.resolve(),args.out.resolve())
