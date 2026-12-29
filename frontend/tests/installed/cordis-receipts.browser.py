"""只用人工合成的内存桌面桥；按两个入口核对陈旧、异常与歧义的回执。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

fixtures = runpy.run_path(str(Path(__file__).resolve().with_name("cordis.browser.py")))
api, bridge = fixtures["api"], fixtures["bridge"]


def trial(browser,args,legacy):
    dist=args.dist.resolve()
    page=browser.new_page(viewport={"width":1280,"height":820},service_workers="block")
    errors=[]
    def serve(req):
        u=urlsplit(req.request.url)
        if u.hostname!="local.ui" or req.request.method!="GET":
            errors.append("意外请求 "+u.path)
            return req.abort()
        if u.path.startswith("/api/"):
            return req.fulfill(json=api(u.path,False))
        item=(dist / unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        return req.fulfill(path=item)
    page.route(re.compile(r"^https?://"),serve)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:160]))
    page.set_default_timeout(13000)
    page.goto("http://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    if legacy:
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        nav=page.locator(".app-pane-left").get_by_text(re.compile("^(拓展|扩展|扩展管理)$")).first
    else:
        page.get_by_role("button",name="连接模型",exact=True).click()
        nav=page.locator('.wb-settings [data-page="extensions"]')
    nav.wait_for()
    try:
        page.evaluate(bridge)
        page.evaluate("""()=>{
          const f=testPlugins,b=window.chatcoderAPI;
          f.items=f.items.slice(0,1);
          b.cordisInstall=async()=>{
            f.edits.push('install');
            return {ok:true,plugin:{...f.items[0],name:'other'},plugins:f.items.slice()};
          };
          b.cordisUninstall=async name=>{
            f.edits.push('uninstall');
            return {ok:true,plugins:f.items.slice()};
          };
        }""")
        nav.click()
        panel=page.locator(".cx-plugins" if legacy else ".wb-dsh")
        panel.wait_for()
        page.wait_for_function("!!testPlugins.first")
        page.evaluate("testPlugins.publish()")
        switch=panel.get_by_role("switch",name="reading-1 启用状态",exact=True)
        expect(switch).to_be_enabled()
        page.evaluate("testPlugins.first()")
        page.evaluate("()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
        expect(switch).to_be_enabled()
        expect(panel).not_to_contain_text("reading-9000")
        switch.evaluate("b=>{b.click();b.click();b.click()}")
        page.wait_for_function("!!testPlugins.toggle")
        page.evaluate("testPlugins.toggle()")
        expect(switch).to_have_attribute("aria-checked","false")
        expect(switch).to_be_enabled()
        assert page.evaluate("testPlugins.edits.length")==1
        panel.get_by_role("button",name="安装插件",exact=True).click()
        if args.before:
            expect(panel).to_contain_text("插件已安装")
        else:
            page.wait_for_function("testPlugins.reads===2")
            expect(panel.get_by_role("alert")).to_contain_text("结果与插件列表不一致")
            expect(panel).not_to_contain_text("插件已安装")
        def remove_dialog():
            if legacy:
                panel.locator(".inst-hit").first.click()
            else:
                panel.get_by_role("button",name="查看插件 reading-1",exact=True).click()
            page.get_by_role("dialog").last.get_by_role("button",name="卸载",exact=True).click()
            page.get_by_text("卸载插件",exact=True).wait_for()
        remove_dialog()
        page.locator('[role="alertdialog"],[role="dialog"]').last.get_by_role("button",name="卸载",exact=True).click()
        if args.before:
            expect(panel).to_contain_text("已卸载")
            expect(switch).to_have_attribute("aria-checked","false")
            result={"legacy":legacy,"incorrectInstallNotice":True,"incorrectRemovalNotice":True,
                    "stillListed":True,"errors":errors}
            print(result,flush=True)
            return result
        page.wait_for_function("testPlugins.reads===3")
        expect(panel.get_by_role("alert")).to_contain_text("结果与插件列表不一致")
        expect(panel).not_to_contain_text("已卸载")
        expect(switch).to_have_attribute("aria-checked","false")
        remove_dialog()
        page.evaluate("""()=>{
          testPlugins.items[0]={...testPlugins.items[0],version:'1.1'};
          testPlugins.publish();
        }""")
        page.get_by_text("卸载插件",exact=True).wait_for(state="hidden")
        page.evaluate("""()=>{
          const f=testPlugins;
          f.items.push({...f.items[0],dir:'another',id:'second'});
          f.publish();
        }""")
        expect(switch).to_have_count(2)
        for i in range(2):
            expect(switch.nth(i)).to_be_disabled()
        actions=page.evaluate("testPlugins.edits")
        assert actions==[{"name":"reading-1","enabled":False},"install","uninstall"],actions
        if legacy: page.locator(".app-pane-left").get_by_text("常规",exact=True).first.click()
        else: page.locator('.wb-settings [data-page="general"]').click()
        page.wait_for_function("!testPlugins.listeners.size&&!testPlugins.notices.size")
        assert not errors,errors
        result={"legacy":legacy,"actions":actions,"reads":3,"mixedResultsRejected":2,
                "duplicateTargetsBlocked":2,"unmountedListeners":0}
        print(result,flush=True)
        return result
    finally:
        page.close()


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--before",action="store_true")
    args=parser.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True)
        results=[trial(browser,args,legacy) for legacy in ((False,) if args.before else (False,True))]
        (args.out/"result.json").write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()
