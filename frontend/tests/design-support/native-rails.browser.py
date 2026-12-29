"""只使用纯入口+隔离请求，不装实际插件，不发送任务。按键、鼠标、截图与实际焦点。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import sync_playwright,expect
import runpy,re,json

HERE=Path(__file__).resolve().parent
N=runpy.run_path(str(HERE.parent/"design/native-pages.browser.py"))
S=N["SET"]
M=S["M"]
T=runpy.run_path(str(HERE/"home-activity.browser.py"))
D=runpy.run_path(str(HERE/"native-desk.browser.py"))

def run(browser,a,width,rec):
    p=browser.new_page(viewport=dict(width=width,height=810 if width>640 else 590),service_workers="block",
      color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    rooms=[dict(id=61,title="整理排版",project=1,members=[dict(agent="chatcoder",model="x")],updated=100,
        running=False,waiting=False,archived=False,pinned=False)]
    db={"/api/projects":D["PROJECTS"],"/api/sessions":[],"/api/models":[],"/api/collaboration/rooms":rooms}
    p.set_viewport_size(dict(width=1390,height=860))
    f=D["dial"](p,a,db,rec)
    try:
        p.locator(".desk-sidebar").get_by_role("button",name="协作",exact=True).click()
        root=p.locator('[data-plugin="rooms"]')
        expect(root).to_contain_text("整理排版")
        p.set_viewport_size(dict(width=width,height=650))
        def snap(key):
            p.wait_for_timeout(450)
            p.screenshot(path=str(a.out/f"{width}-{key}.png"))
            r=p.evaluate("""()=>{let el=document.querySelector('.desk-page h1');const log=[];
              const b=el.getBoundingClientRect();
              let edge=0;
              while(el){
                const c=el.getBoundingClientRect(),s=getComputedStyle(el);
                const left=c.x+el.clientLeft;
                if(s.overflowX!=='visible')edge=Math.max(edge,left);
                log.push([el.className,Math.round(c.x),Math.round(c.width),el.clientWidth,el.scrollWidth,el.scrollLeft,s.overflowX,s.position,s.left,s.marginLeft,s.paddingInlineStart,s.transform]);
                el=el.parentElement;
              }
              return {left:b.left,edge,delta:b.left-edge,log}
            }""")
            rec["steps"][key]=r
        snap("resized")
        root.get_by_role("button",name="重命名",exact=True).press("Enter")
        root.get_by_role("button",name="取消",exact=True).press("Enter")
        snap("focus")
        if not a.before:assert all(b["delta"]>=4 for b in rec["steps"].values()),rec["steps"]
    except Exception as exc:
        rec["errors"].append(str(exc)[:450])
        p.screenshot(path=str(a.out/f"{width}-error.png"))
    finally:
        rec["errors"].extend(f.errors+f.blocked+f.writes)
        p.close()
    rec["passed"]=not rec["errors"]

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--widths",type=int,nargs="+",default=[1390,640,390,320])
    cli.set_defaults(count=2000)
    cli.add_argument("--dark",action="store_true")
    cli.set_defaults(en=False)
    cli.add_argument("--timeout",type=int,default=3800)
    cli.add_argument("--before",action="store_true")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    report=dict(build=N["bind"](a.dist),script=N["digest"](Path(__file__)),count=a.count,dark=a.dark,before=a.before,en=a.en,passed=False,rows={})
    try:
        with sync_playwright() as playwright:
            b=playwright.chromium.launch(headless=True)
            for w in a.widths:
                row=report["rows"][w]=dict(passed=False,reads=[],errors=[],steps={})
                run(b,a,w,row)
                print(w,list(row["steps"]),row["errors"],flush=True)
            b.close()
        assert report["build"]==N["bind"](a.dist) and report["script"]==N["digest"](Path(__file__))
        assert all(r["passed"] for r in report["rows"].values())
        report["passed"]=True
    finally:
        report["shots"]={f.name:N["digest"](f) for f in a.out.glob("*.png")}
        (a.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")

