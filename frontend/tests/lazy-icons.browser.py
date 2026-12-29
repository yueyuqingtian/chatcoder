"""图标数据表：首屏无请求，原生/回退文件树首用只一次；响应延迟、失败不影响文件操作。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy
from playwright.sync_api import expect,sync_playwright

fixture=runpy.run_path(str(Path(__file__).parent/"panels"/"panel_fixture.py"))
root=fixture["root"]
rows=[dict(name=name,path=root+"/"+name,type="file") for name in ["demo.ts","other.json","unknown.abba"]]


def run(browser,dist,out,legacy=False,broken=False):
    mode=("legacy" if legacy else "vue")+("-missing" if broken else "")
    errors,blocked,seen,held=[],[],[],[]
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui" or req.method!="GET":
            blocked.append((req.method,u.hostname,u.path))
            return r.abort()
        if u.path.startswith("/api/"):
            if u.path in ("/api/preview/children","/api/projects/1/tree"):
                return r.fulfill(json=dict(path=root,children=rows))
            return r.fulfill(json=fixture["defaults"](u.path))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():return r.abort()
        if item.suffix==".js":seen.append(item.name)
        if re.fullmatch(r"fileIconTable-[\w-]+\.js",item.name):
            held.append((r,item))
            return
        return r.fulfill(path=item)
    p=browser.new_page(viewport={"width":1560,"height":920},service_workers="block")
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:180]))
    p.set_default_timeout(9500)
    p.emulate_media(reduced_motion="reduce")
    try:
        p.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=80000)
        p.locator(".sb-session-title").first.click()
        p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
        assert not held and not p.locator(".file-ic").count(),seen[-10:]
        toggle=p.locator(".wc-slot-panel button").first
        if toggle.get_attribute("aria-expanded")!="true":toggle.click()
        pane=p.locator(".app-pane-right:not(.collapsed)")
        pane.locator(".rp-head .rp-anchor > button.rp-hbtn").last.click()
        p.locator('.rp-menu-add [data-panel-key="files"]').click()
        icons=pane.locator(".ft-row .file-ic")
        expect(icons).to_have_count(3)
        for _ in range(60):
            if held:break
            p.wait_for_timeout(30)
        assert len(held)==1,(held,seen[-10:])
        snapshot="""els=>els.map(el=>{
          const r=el.getBoundingClientRect();
          return {width:r.width,height:r.height,body:el.firstElementChild.innerHTML};
        })"""
        start=icons.evaluate_all(snapshot)
        assert len({r["body"] for r in start})==1 and "#90a4ae" in start[0]["body"]
        req,asset=held[0]
        if broken:req.abort()
        else:req.fulfill(path=asset)
        if not broken:
            p.wait_for_function("""()=>new Set(Array.from(document.querySelectorAll(
              '.ft-row .file-ic svg'),x=>x.innerHTML)).size===3""")
        else:p.wait_for_timeout(200)
        end=icons.evaluate_all(snapshot)
        size=lambda records:[(r["width"],r["height"]) for r in records]
        assert size(start)==size(end) and all(x==y==16 for x,y in size(end)),size(end)
        if broken:assert start==end
        for name in rows:expect(pane.get_by_text(name["name"],exact=True)).to_be_visible()
        assert not errors and not blocked and len(held)==1,(errors,blocked,len(held))
        return dict(mode=mode,imports=len(held),icons=len(end),size=size(end),
                    shapes=len({r["body"] for r in end}),errors=errors,blocked=blocked)
    except BaseException:
        print(mode,"seen",seen[-15:],"held",len(held),"blocked",blocked,"errors",errors,flush=True)
        p.screenshot(path=str(out/(mode+"-icons.png")))
        raise
    finally:p.close()


if __name__=="__main__":
    ap=ArgumentParser()
    ap.add_argument("dist",type=Path)
    ap.add_argument("out",type=Path)
    args=ap.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        results=[]
        for legacy in [False,True]:
            for broken in [False,True]:
                row=run(browser,args.dist.resolve(),args.out,legacy,broken)
                print(row,flush=True)
                results.append(row)
        browser.close()
    (args.out/"lazy-icons.json").write_text(json.dumps(results,indent=2),encoding="utf8")
