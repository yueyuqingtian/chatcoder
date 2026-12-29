"""V55 Native Rules UI. All HTTP is intercepted; no real rules, host, browser bridge, or app is touched."""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
import re
import runpy
from playwright.sync_api import expect, sync_playwright

base=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]
A,B,C=("D:/isolated/rules-a","D:/isolated/rules-b","D:/isolated/rules-c")
paths={"A":A,"B":B,"C":C}
catalog={name:dict(id=i,name=name,path=path,archived=False)
         for i,(name,path) in enumerate(paths.items(),1)}
texts={A:"A original",B:"B original",C:"C original"}


def scenario(page,dist):
    active=["A","B","C"]
    reads,scans,writes,errors,unexpected=[],[],[],[],[]
    put,scan=[],[]
    enabled=True
    hold_scan=False
    port="127.0.0.1:19996"
    cors={"access-control-allow-origin":"http://local.ui","access-control-allow-methods":"GET,PUT,OPTIONS",
          "access-control-allow-headers":"*","access-control-allow-private-network":"true"}

    def config(path):
        return dict(project_path=path,global_rules="global fixture",workdir_rules=texts.get(path,""),
                    sources=[dict(source="demo",label="示范来源",enabled=enabled)])

    def respond(route):
        req=route.request
        url=urlsplit(req.url)
        local_api=url.netloc==port and url.path.startswith("/api/")
        if not local_api and url.netloc!="local.ui":
            unexpected.append((req.method,url.netloc,url.path))
            return route.abort()
        headers=cors if local_api else {}
        if local_api and req.method=="OPTIONS":
            return route.fulfill(status=204,headers=headers)
        if local_api and req.method=="PUT" and url.path=="/api/settings/ai-rules":
            writes.append(req.post_data_json)
            put.append(route)
            return
        if req.method!="GET":
            unexpected.append((req.method,url.path))
            return route.abort()
        q=parse_qs(url.query)
        if url.path=="/api/projects":
            return route.fulfill(json=[catalog[key] for key in active],headers=headers)
        if url.path=="/api/settings/ai-rules":
            path=q.get("project_path",[""])[0]
            reads.append(path)
            return route.fulfill(json=config(path),headers=headers)
        if url.path=="/api/settings/ai-rules/scan":
            path=q.get("path",[""])[0]
            scans.append(path)
            if hold_scan and path==A:
                scan.append(route)
                return
            return route.fulfill(json=[dict(source="demo",path=path+"/rule.md",exists=True)],headers=headers)
        if url.path.startswith("/api/"):
            return route.fulfill(json=base(url.path,True),headers=headers)
        asset=(dist/unquote(url.path.lstrip("/"))).resolve()
        if asset.is_relative_to(dist) and asset.is_file():
            return route.fulfill(path=asset)
        return route.abort()

    page.route(re.compile("^https?://"),respond)
    page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:200]))
    page.add_init_script("""localStorage.setItem("chatcoder.native.project","1");
    window.chatcoderAPI={getBackendPort:async()=>19996,onPetFocusSession:cb=>{
      window.qaRefreshRulesRoster=()=>cb(999999999);
      return ()=>{delete window.qaRefreshRulesRoster;};
    }};""")
    page.set_default_timeout(8000)
    page.goto("http://local.ui/index.html")
    expect(page.locator(".wb-shell[data-native-shell=vue]")).to_be_visible()
    page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    nav=page.locator(".wb-settings")
    nav.locator('button[data-page="rules"]').click()
    panel=page.locator('[data-native-settings="rules"]')
    editor=panel.get_by_role("textbox",name="项目规则",exact=True)
    rescan=page.locator("#native-page-actions").get_by_role("button",name="重新扫描",exact=True)
    switch=panel.get_by_role("switch",name="示范来源")

    def choose(name):
        panel.locator(".n-select").click()
        page.get_by_role("option",name=name,exact=True).click()

    def roster(next_projects):
        active[:]=next_projects
        with page.expect_response(lambda res:urlsplit(res.url).path=="/api/projects"):
            page.evaluate("window.qaRefreshRulesRoster()")

    def held(items,n=1):
        for _ in range(80):
            if len(items)>=n:
                return
            page.wait_for_timeout(25)
        assert len(items)>=n

    expect(editor).to_have_value(texts[A])
    choose("B")
    expect(editor).to_have_value(texts[B])
    roster(["A","B","C"])
    expect(editor).to_have_value(texts[B])  # metadata refresh cannot take back the manual choice.
    choose("A")
    expect(panel.get_by_text(A+"/rule.md",exact=True)).to_be_visible()
    hold_scan=True
    rescan.click()
    held(scan)
    switch.click()
    held(put)
    assert writes==[{"project_path":A,"enabled_sources":[]}]
    before=len(reads)
    roster(["B","C"])
    expect(panel.get_by_text("等待切换到「B」…",exact=True)).to_be_visible()
    expect(editor).to_be_disabled()
    roster(["C"])
    expect(panel.get_by_text("等待切换到「C」…",exact=True)).to_be_visible()
    expect(rescan).to_be_disabled()
    enabled=False
    put.pop().fulfill(json=config(A),headers=cors)
    expect(editor).to_have_value(texts[C])
    hold_scan=False
    scan.pop().fulfill(json=[dict(source="demo",path="stale A document",exists=True)],headers=cors)
    expect(panel.get_by_text(C+"/rule.md",exact=True)).to_be_visible()
    expect(panel.get_by_text("stale A document",exact=True)).to_have_count(0)
    assert reads[before:]==[C]

    editor.fill("C pending draft")
    held(put)
    assert writes[-1]=={"project_path":C,"workdir_rules":"C pending draft"}
    roster(["A"])
    put.pop().fulfill(status=500,json={"detail":"合成：送达结果未确认"},headers=cors)
    expect(editor).to_have_value("C pending draft")
    expect(editor).to_be_disabled()
    expect(panel.get_by_role("button",name="重试保存",exact=True)).to_have_count(0)
    panel.get_by_role("button",name="放弃本页草稿并继续",exact=True).click()
    panel.get_by_role("button",name="保留草稿",exact=True).click()
    expect(editor).to_have_value("C pending draft")
    panel.get_by_role("button",name="放弃本页草稿并继续",exact=True).click()
    panel.get_by_role("button",name="确认放弃本页草稿",exact=True).click()
    expect(editor).to_have_value(texts[A])
    assert len(writes)==2 and reads[before:]==[C,A] and not errors and not unexpected


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    args=parser.parse_args()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:
            scenario(browser.new_page(service_workers="block"),args.dist.resolve(strict=True))
        finally:
            browser.close()
