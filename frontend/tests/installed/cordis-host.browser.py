"""真实合成 Cordis 示例 + 主进程/预载层逻辑 + 普通网页入口。IPC 在内存，不启动 Electron。"""
from argparse import ArgumentParser
from pathlib import Path
from queue import Queue
from threading import Thread
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
import subprocess

from playwright.sync_api import expect, sync_playwright

here = Path(__file__).resolve().parent
api = runpy.run_path(str(here.parent / "workbench.browser.py"))["api"]
name = "@chatcoder-qa/chapter-count"


class Reading:
    def __init__(self):
        self.log = []
        self.lines = Queue()
        self.proc = subprocess.Popen(
            ["node", str(here / "cordis-host.fixture.cjs"), "--stdio-fixture"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf8",
            creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0),
        )
        Thread(target=self.reader,daemon=True).start()

    def reader(self):
        for item in self.proc.stdout:
            self.lines.put(item)
        self.lines.put(None)

    def invoke(self,action):
        assert action in ("status","off","on","reload")
        self.proc.stdin.write(action+"\n")
        self.proc.stdin.flush()
        while True:
            output=self.lines.get(timeout=30)
            if output is None: raise AssertionError("离线夹具已退出")
            if output.startswith("fixture:"):
                reply=json.loads(output[8:])
                assert reply["action"]==action
                self.log.append({key:reply[key] for key in ("action","status","value")})
                return reply
            print(output[:180],flush=True)

    def close(self):
        self.proc.stdin.close()
        assert self.proc.wait(timeout=15)==0


bridge = """()=>{
  const status=new Set(), notes=new Set();
  async function send(action){
    const reply = await window.fixtureReading(action);
    for(const rows of reply.signals) status.forEach(cb=>cb(rows));
    for(const item of reply.notices) notes.forEach(cb=>cb(item));
    return reply.result;
  }
  window.chatcoderAPI = {
    cordisStatus:()=>send('status'),
    cordisReload:()=>send('reload'),
    cordisSetEnabled:(pkg,value)=>{
      if(pkg!=='@chatcoder-qa/chapter-count'||typeof value!=='boolean')throw Error('未知的固定样例');
      return send(value?'on':'off');
    },
    onCordisChanged:fn=>{status.add(fn);return ()=>status.delete(fn)},
    onCordisNotify:fn=>{notes.add(fn);return ()=>notes.delete(fn)},
  };
  window.countFixtureListeners=()=>[status.size,notes.size];
}"""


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
    worker=Reading()
    try:
        page.expose_function("fixtureReading",lambda action:worker.invoke(action))
        page.evaluate(bridge)
        nav.click()
        switch=page.get_by_role("switch",name=name+" 启用状态",exact=True)
        expect(switch).to_have_attribute("aria-checked","true")
        assert worker.log[-1]["value"]=="2章"
        if args.filters:
            nav=page.locator('.inst-page [aria-label="按类型筛选"] button')
            expect(nav).to_have_count(5)
            def counts():
                return [re.sub(r"\s+","",v) for v in nav.all_text_contents()]
            assert counts()[:2]==["全部2","插件2"],counts()
            before=len(worker.log)
            nav.nth(2).click()
            expect(switch).to_have_count(0)
            assert counts()[:2]==["全部2","插件2"],counts()
            nav.nth(0).click()
            expect(switch).to_have_attribute("aria-checked","true")
            assert len(worker.log)==before
            picker=page.locator('.inst-page [aria-label="按来源筛选"]').first
            picker.click()
            page.get_by_text("第三方插件（DSH）",exact=True).last.click()
            expect(switch).to_be_visible()
            expect(page.get_by_text("插件目录演示",exact=True)).to_have_count(0)
            picker.click()
            page.get_by_text("全部来源",exact=True).last.click()
            expect(page.get_by_text("插件目录演示",exact=True).first).to_be_visible()
        if not legacy:
            panel=page.locator(".wb-dsh")
            panel.get_by_role("button",name="列表设置",exact=True).click()
            prefs=page.locator('[data-plugin="@chatcoder/catalog-preferences"]')
            prefs.get_by_role("button",name="24 条").click()
            expect(prefs.get_by_role("status")).to_have_text("已保存")
            prefs.get_by_role("button",name="完成").click()
            expect(prefs).to_have_count(0)
            panel.get_by_role("button",name="查看插件 "+name,exact=True).click()
            detail=page.get_by_role("dialog").last
            expect(detail).to_contain_text("不自动运行")
            page.keyboard.press("Escape")
            expect(detail).to_have_count(0)
        switch.click()
        expect(switch).to_have_attribute("aria-checked","false")
        expect(switch).to_be_enabled()
        assert worker.log[-1]["value"] is None
        reload=page.get_by_role("button",name="重新加载",exact=True).last
        reload.click()
        for _ in range(200):
            if worker.log[-1]["action"]=="reload":break
            page.wait_for_timeout(25)
        expect(switch).to_be_enabled()
        assert worker.log[-1]["action"]=="reload" and worker.log[-1]["status"]=="disabled"
        switch.click()
        expect(switch).to_have_attribute("aria-checked","true")
        expect(switch).to_be_enabled()
        assert worker.log[-1]["value"]=="2章"
        if not legacy:
            expect(page.locator(".wb-dsh").get_by_role("log")).to_contain_text("已读入计数工具")
        assert [x["action"] for x in worker.log if x["action"]!="status"]==["off","reload","on"]
        assert not errors,errors
        result={"legacy":legacy,"steps":worker.log,"errors":errors,"filterTest":args.filters}
        print(result,flush=True)
        return result
    finally:
        page.close()
        worker.close()


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--legacy",action="store_true")
    parser.add_argument("--filters",action="store_true")
    args=parser.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True)
        result=trial(browser,args,args.legacy)
        (args.out/"result.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()
