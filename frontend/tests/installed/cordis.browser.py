"""合成桌面桥：只在 Chromium 内存里切换模拟状态，不安装、卸载或执行任何插件。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

api = runpy.run_path(str(Path(__file__).resolve().parents[1] / "workbench.browser.py"))["api"]

bridge = """()=>{
  const listeners=new Set(), notices=new Set();
  const row=(id,patch={})=>({id:'demo-'+id,dir:'mock/'+id,name:'reading-'+id,
    description:'本地阅读工具 '+id,version:'1.0',status:'loaded',error:null,
    hasClient:id===1,clientPlatform:id===1?'web':null,...patch});
  const fixture=window.testPlugins={
    listeners,notices,edits:[],reads:0,
    items:Array.from({length:207},(_,i)=>row(i+1)),
    publish(){listeners.forEach(send=>send(this.items.slice()))},
    alert(){notices.forEach(send=>send({plugin:'阅读',message:'离线通知'}))},
  };
  window.chatcoderAPI={
    cordisStatus:async()=>{
      if(++fixture.reads===1)return new Promise(resolve=>fixture.first=()=>resolve([row(9000)]));
      return fixture.items.slice();
    },
    onCordisNotify:fn=>{notices.add(fn);return ()=>notices.delete(fn)},
    onCordisChanged:fn=>{listeners.add(fn);return ()=>listeners.delete(fn)},
    cordisSetEnabled:async(name,enabled)=>{
      fixture.edits.push({name,enabled});
      const old=fixture.items.slice();
      fixture.items=fixture.items.map(p=>p.name===name?{...p,status:enabled?'loaded':'disabled'}:p);
      fixture.publish();
      return new Promise(resolve=>fixture.toggle=()=>resolve({ok:true,plugins:old}));
    },
    cordisReload:async()=>{fixture.edits.push('reload');throw Error('合成加载失败')},
    cordisInstall:async()=>{fixture.edits.push('install');return {ok:false,canceled:true}},
    cordisUninstall:async()=>{fixture.edits.push('uninstall');return {ok:false}},
  };
}"""


def run(browser, dist, out):
    errors = []
    page = browser.new_page(viewport={"width": 1280, "height": 800}, service_workers="block")

    def serve(route):
        u = urlsplit(route.request.url)
        if u.hostname != "local.ui" or route.request.method != "GET":
            errors.append("意外请求 " + u.path)
            return route.abort()
        if u.path.startswith("/api/"):
            return route.fulfill(json=api(u.path, False))
        path = (dist / unquote(u.path.lstrip("/"))).resolve()
        if not path.is_relative_to(dist) or not path.is_file():
            return route.abort()
        return route.fulfill(path=path)

    page.route(re.compile(r"^https?://"), serve)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: errors.append(str(e)[:180]))
    page.set_default_timeout(15000)
    page.goto("http://local.ui/index.html", timeout=90000)
    page.get_by_role("button", name="连接模型", exact=True).click()
    nav = page.locator(".wb-settings")
    nav.locator('button[data-page="extensions"]').wait_for()
    page.evaluate(bridge)
    nav.locator('button[data-page="extensions"]').click()
    root = page.locator(".wb-installed")
    panel = root.locator(".wb-dsh")
    panel.wait_for()
    page.wait_for_function("!!window.testPlugins.first")
    page.evaluate("testPlugins.publish()")
    expect(panel.locator("[data-dsh-entry]")).to_have_count(12)
    page.evaluate("testPlugins.first()")
    page.evaluate("()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))")
    expect(panel).to_contain_text("已启用 207 / 207")
    expect(panel).not_to_contain_text("reading-9000")
    assert page.evaluate("testPlugins.listeners.size===1 && testPlugins.notices.size===1")
    page.evaluate("testPlugins.alert()")
    expect(panel.get_by_role("log")).to_contain_text("离线通知")
    print("较早的查询没有覆盖新状态；207 行挂载 12 行", flush=True)
    panel.locator(".n-pagination-item").filter(has_text=re.compile("^2$")).first.click()
    expect(panel).to_contain_text("reading-13")
    search = root.get_by_label("搜索已安装项")
    search.fill("reading-207")
    expect(panel.locator("[data-dsh-entry]")).to_have_count(1)
    expect(panel).to_contain_text("reading-207")
    expect(root.locator(".wb-installed-empty")).to_have_count(0)
    search.fill("不会出现的名字")
    expect(root.locator(".wb-installed-empty")).to_have_count(1)
    search.fill("")
    expect(panel.locator("[data-dsh-entry]")).to_have_count(12)
    page.set_viewport_size({"width": 640, "height": 660})
    panel.scroll_into_view_if_needed()
    expect(panel).to_contain_text("带界面模块，未自动加载")
    assert panel.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    page.screenshot(path=str(out / "desktop-compact.png"))
    switch = panel.get_by_role("switch", name="reading-1 启用状态", exact=True)
    switch.evaluate("e=>{e.click();e.click();e.click()}")
    page.wait_for_function("!!testPlugins.toggle")
    page.evaluate("testPlugins.toggle()")
    expect(switch).to_have_attribute("aria-checked", "false")
    assert page.evaluate("testPlugins.edits.length") == 1
    detail = panel.get_by_role("button", name="查看插件 reading-1", exact=True)
    detail.focus()
    detail.press("Enter")
    dialog = page.get_by_role("dialog").last
    expect(dialog).to_contain_text("已停用")
    expect(dialog).to_contain_text("mock/1")
    dialog.get_by_role("button", name="卸载", exact=True).click()
    page.get_by_text("卸载插件", exact=True).wait_for()
    page.evaluate("""()=>{
      testPlugins.items[0]={...testPlugins.items[0],version:'2.0'};
      testPlugins.publish();
    }""")
    page.get_by_text("卸载插件", exact=True).wait_for(state="hidden")
    expect(panel).to_contain_text("v2.0")
    assert page.evaluate("testPlugins.edits.length") == 1
    print("同帧三击只写一次；旧回执无效；换版撤销旧卸载确认", flush=True)
    panel.get_by_role("button", name="重新加载", exact=True).click()
    expect(panel.get_by_role("alert")).to_contain_text("请核对插件状态")
    page.wait_for_function("testPlugins.reads===2")
    page.set_viewport_size({"width": 1280, "height": 800})
    panel.get_by_role("button", name="列表设置", exact=True).click()
    prefs = page.locator('[data-plugin="@chatcoder/catalog-preferences"]')
    prefs.get_by_role("button", name="24 条").click()
    expect(prefs.get_by_role("status")).to_have_text("已保存")
    prefs.get_by_role("button", name="完成").click()
    expect(prefs).to_have_count(0)
    expect(panel.locator("[data-dsh-entry]")).to_have_count(24)
    print("已审核 settings.section 设置切换为 24 条，关闭回到插件列表", flush=True)
    nav.locator('button[data-page="general"]').click()
    page.wait_for_function("!testPlugins.listeners.size&&!testPlugins.notices.size")
    nav.locator('button[data-page="extensions"]').click()
    expect(panel.locator("[data-dsh-entry]")).to_have_count(24)
    assert page.evaluate("testPlugins.listeners.size===1 && testPlugins.notices.size===1")
    nav.locator('button[data-page="general"]').click()
    page.wait_for_function("!testPlugins.listeners.size&&!testPlugins.notices.size")
    assert not errors, errors
    result = {"read": page.evaluate("testPlugins.reads"), "changes": page.evaluate("testPlugins.edits"),
              "total": 207, "rendered": 12, "afterSettings": 24, "errors": errors, "remainingListeners": 0}
    page.close()
    return result


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        result = run(browser, args.dist.resolve(), args.out.resolve())
        browser.close()
    (args.out / "cordis.json").write_text(json.dumps(result, indent=2), encoding="utf8")
    print(result, flush=True)
