"""同一项目在顶栏、首页、编辑区用同一名称。离线样例，不发送任务、不操作真实目录。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
from playwright.sync_api import sync_playwright, expect
import runpy, json, re

BASE=Path(__file__).resolve().parent
api=runpy.run_path(str(BASE.parent/"workbench.browser.py"))["api"]
G=runpy.run_path(str(BASE/"ordinary-gate.py"))
CASES=[
    ("青屿工作区", "D:/scratch/site", "青屿工作区"),
    ("", "D:/scratch/other///", "other"),
    ("   ", "D:/samples\\notes\\", "notes"),
    (None, "/", "/"),
    ("  任务 · "+("海上风电场"*10)+"  ", "D:/samples/names", "任务 · "+("海上风电场"*10)),
]
SLOTS={
    "title":".titlebar-workspace-project > span",
    "home":".es-home .es-sub-ws .es-ws-name",
    "input":".es-home .es-composer .cc-ws-name",
}


def check(p,dist,out,prior,verify_bounds=False):
    projects=[dict(id=i+1,name=n,path=path,archived=False,pinned=False) for i,(n,path,_) in enumerate(CASES)]
    bad=[]
    def route(r):
        u=urlsplit(r.request.url)
        if u.hostname!="local.ui" or r.request.method!="GET":
            bad.append((r.request.method,u.path))
            return r.abort()
        if u.path.startswith("/api/"):return r.fulfill(json=projects if u.path=="/api/projects" else api(u.path,True))
        f=(dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=f) if f.is_relative_to(dist) and f.is_file() else r.abort()
    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),lambda _:None)
    p.on("pageerror",lambda err:bad.append(str(err)[:80]))
    p.goto("https://local.ui/index.html",timeout=60000)
    editor=p.locator(".es-home .es-composer textarea").first
    editor.fill("项目切换预览。")
    views={}
    for w in (1360,320):
        p.set_viewport_size({"width":w,"height":740})
        for i,(_,path,label) in enumerate(CASES):
            tag=f"{w}-{i+1}"
            control=p.locator(".es-home .es-ws-trigger" if i%2==0 else ".es-home .es-composer button.cc-ws").first
            control.press("Enter")
            field=p.locator(".es-home .cc-ws-pop input")
            expect(field).to_be_focused()
            field.fill(path)
            row=p.locator(".es-home .cc-ws-pop [role=option]").filter(has=p.locator(".pop-item-desc").filter(has_text=re.compile("^"+re.escape(path)+"$")))
            expect(row).to_have_count(1)
            # 根目录 "/" 也会命中其他路径，不依据目录排序选取。
            row.click()
            expect(control).to_be_focused()
            p.wait_for_timeout(240)
            view=p.evaluate("""slots=>Object.fromEntries(Object.entries(slots).map(([k,selector])=>{
                const el=document.querySelector(selector),rect=el?.getBoundingClientRect();
                return [k,{text:el?.textContent,w:rect?.width,x:rect?.left,end:rect?.right}];
            }))""",SLOTS)
            view["bounds"]=p.evaluate("""()=>{
                const q=s=>document.querySelector(s), button=q(".es-composer button.cc-ws"),
                      row=button.closest(".cc-under").getBoundingClientRect(),caret=button.querySelector(".cc-chip-caret").getBoundingClientRect(),
                      title=q(".titlebar-workspace-project > span");
                return {caret:caret.width,gap:row.right-caret.right,title:title.clientWidth,content:title.scrollWidth};
            }""")
            view["overflow"]=p.evaluate("document.documentElement.scrollWidth-innerWidth")
            views[tag]=view
            p.screenshot(path=str(out/(tag+".png")))
            print(tag,[view[k].get("text","")[:9] for k in SLOTS],view["overflow"],flush=True)
            if not prior:
                assert all(view[k].get("text")==label for k in SLOTS),view
                assert view["overflow"]<=1 and all(view[k]["w"]>4 and view[k]["x"]>=0 and view[k]["end"]<=w+1 for k in SLOTS),view
                assert editor.input_value()=="项目切换预览。"
                if verify_bounds:
                    bounds=view["bounds"]
                    assert bounds["caret"]>=8 and bounds["gap"]>=-1,bounds
                    if i==0:assert bounds["title"]>=bounds["content"]-1,bounds
    assert not bad,bad
    return views


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--before",action="store_true")
    cli.add_argument("--bounds",action="store_true",help="短名完整、长名不挤出底部选择器箭头")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    if not __debug__ or a.out.is_relative_to(a.dist):cli.error("使用独立输出并保留断言")
    a.out.mkdir(parents=True,exist_ok=False)
    build=G["manifest"](a.dist)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1360,"height":740},service_workers="block",reduced_motion="reduce")
        try:
            views=check(page,a.dist,a.out,a.before,a.bounds)
        except Exception:
            page.screenshot(path=str(a.out/"failure.png"))
            raise
        finally:browser.close()
    assert G["manifest"](a.dist)==build
    (a.out/"project-label.json").write_text(json.dumps(dict(views=views,build=build,before=a.before,
        script=G["digest"](Path(__file__)),shots={p.name:G["digest"](p) for p in a.out.glob("*.png")}),
        indent=2,ensure_ascii=False),encoding="utf8")
