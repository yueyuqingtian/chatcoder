"""只更改根容器宽度，不触发窗口 resize，检查跨阈值的真实 DOM 与用户偏好。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
import runpy
from playwright.sync_api import sync_playwright

fixture=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))["fixture"]


def run(dist, out, ordinary=False):
    if not __debug__:raise SystemExit("请启用断言")
    assert (dist/"index.html").is_file() and (dist/"performance.html").exists()!=ordinary
    entry="index.html" if ordinary else "performance.html?panels=1"
    out.mkdir(exist_ok=True,parents=True)
    errors, external, checks = [], [], []

    def route(req):
        url=urlsplit(req.request.url)
        if url.hostname!="local.ui":
            external.append(url.scheme)
            return req.abort()
        if url.path.startswith("/api/"):
            return req.fulfill(json=fixture(url.path))
        item=(dist/unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1920,"height":850},service_workers="block")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:260]))
        page.set_default_timeout(7000)
        page.goto("https://local.ui/"+entry,wait_until="load",timeout=90000)
        page.locator(".sb-session-title").first.click()
        page.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
        toggle=page.locator(".wc-slot-panel button").first
        if toggle.get_attribute("aria-expanded")!="true":
            toggle.click()
        page.locator(".app-pane-right:not(.collapsed)").wait_for()
        page.wait_for_timeout(600)
        page.evaluate("""()=>{window.windowChanges=0;window.addEventListener('resize',()=>window.windowChanges++);}""")

        def step(width, expected):
            row=page.evaluate("""async ([width,expected])=>{
              const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
              const root=document.querySelector('#root'), shell=root.querySelector('.wb-shell');
              const left=root.querySelector('.app-pane-left'), right=root.querySelector('.app-pane-right');
              const middle=root.querySelector('.app-center');
              const controls=root.querySelector('.win-cluster');
              root.style.width=width+'px';
              let frames=0;
              const start=performance.now();
              while(frames<18 && (frames<3 || shell.dataset.size!==expected)){ await frame(); frames++; }
              const delay=performance.now()-start;
              await new Promise(resolve=>setTimeout(resolve,370));
              const w=el=>Math.round(el.getBoundingClientRect().width);
              const settings=JSON.parse(localStorage.getItem('chatcoder.ui-prefs')||'{}');
              return {width,actual:w(root),windowWidth:innerWidth,density:shell.dataset.size,
                frames,delay:Math.round(delay),left:w(left),right:w(right),middle:w(middle),
                hidden:left.hasAttribute('inert'),aside:right.hasAttribute('inert'),
                covered:middle.hasAttribute('inert'),sheet:right.classList.contains('wb-inspector-drawer'),
                toolsEnd:Math.round(right.getBoundingClientRect().right),
                controlsEnd:Math.round(controls.getBoundingClientRect().right),
                xs:middle.getBoundingClientRect().right-width,windowChanges:window.windowChanges,
                stored:[settings.leftPanelWidth??null,settings.rightPanelWidth??null]};
            }""",[width,expected])
            checks.append(row)
            print(row,flush=True)
            assert row["density"]==expected and row["actual"]==width and not row["windowChanges"],row
            assert row["windowWidth"]==1920 and 0<row["middle"]<=width and row["xs"]<=1,row
            # 新工作台保持工具可见：三栏最小宽度=420+280+240+24，双栏 724；
            # 不同于旧版仅按窗口 718 判断导航、直接隐藏整栏工具。
            assert row["hidden"]==(width<964) and row["stored"]==checks[0]["stored"],row
            assert not row["aside"] and row["sheet"]==(width<724)==row["covered"],row
            assert 0<row["toolsEnd"]<=width+1 and 0<row["controlsEnd"]<=width+1,row
            if width>=724:
                assert row["middle"]>=420 and row["right"]>=280,row
            else:
                assert row["right"]<=width-32,row

        for w in (1750,1679,1080,1079,964,963,950,724,723,718,717,640,480,479,390,360,320,768,1160,1680,1750):
            tag="xs" if w<480 else "sm" if w<718 else "md" if w<1080 else "lg" if w<1680 else "xl"
            step(w,tag)
        assert all(checks[0][k]==checks[-1][k] for k in ["left","right","middle","aside","stored"])
        page.evaluate("""async ()=>{
          const root=document.querySelector('#root');
          root.style.display='none'; root.style.width='640px';
          await new Promise(resolve=>setTimeout(resolve,180));
          if(root.querySelector('.wb-shell').dataset.size!=='xl')throw new Error('隐藏窗口错误改宽');
          root.style.display='';
        }""")
        page.locator('.wb-shell[data-size="sm"]').wait_for()
        page.evaluate("document.querySelector('#root').style.width=''")
        page.locator('.wb-shell[data-size="xl"]').wait_for()
        page.locator(".app-pane-right:not(.collapsed)").wait_for()
        page.locator(".message-flow-virtual-item").first.wait_for()
        browser.close()
    result={"entry":entry,"errors":errors,"external":external,"checks":checks,"hiddenRestore":True}
    (out/"layout.json").write_text(json.dumps(result,indent=2),encoding="utf8")
    assert not errors and not external,(errors,external)


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--ordinary", action="store_true")
    opts=parser.parse_args()
    run(opts.dist.resolve(),opts.out.resolve(),opts.ordinary)
