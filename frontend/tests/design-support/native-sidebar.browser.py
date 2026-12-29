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
    db={"/api/projects":D["PROJECTS"],"/api/sessions":D["sessions"](a.count),"/api/models":[M["model"](1,1,"首页预览")],
        "/api/collaboration/rooms":[]}
    f=D["dial"](p,a,db,rec)
    try:
        if width<900:p.get_by_role("button",name=re.compile("展开侧栏")).first.click()
        panel=p.locator(".desk-scroll").first
        expect(panel).to_be_visible()
        first=panel.locator('[data-session-id="1"] .desk-open')
        expect(first).to_be_visible()
        first.focus()
        def key(name,target,session=True):
            p.keyboard.press(name)
            p.wait_for_timeout(180)
            result=p.evaluate("""()=>{const el=document.activeElement,active=el.closest('.desk-row');
              if(!active)return {lost:el.className};
              const b=el.getBoundingClientRect(),c=active.closest('.desk-scroll').getBoundingClientRect();
              return {id:Number(active.dataset.sessionId||active.dataset.projectId),session:!!active.dataset.sessionId,
                rendered:document.querySelectorAll('.desk-row').length,visible:b.top>=c.top-1&&b.bottom<=c.bottom+1,
                location:[b.top,b.bottom,c.top,c.bottom],overflow:active.scrollWidth-active.clientWidth}
            }""")
            rec["steps"][str(len(rec["steps"]))+"-"+name]=result
            if a.before:return result
            assert result["session"]==session and (target is None or result["id"]==target),result
            assert result["visible"] and result["overflow"]<=2 and result["rendered"]<45,result
            return result
        result=key("End",2000)
        p.screenshot(path=str(a.out/f"{width}-end.png"))
        if a.before:
            assert "lost" in result,result
        else:
            key("ArrowUp",1996)
            pred=key("PageUp",None)
            assert pred["id"]<1996
            key("PageDown",1996)
            key("Home",1,False)
            key("ArrowDown",1)
            key("ArrowLeft",1,False)
            key("ArrowLeft",1,False)
            expect(panel.locator(".desk-fold").first).to_have_attribute("aria-expanded","false")
            key("ArrowDown",2,False)
            key("ArrowUp",1,False)
            key("ArrowRight",1,False)
            key("ArrowRight",1)
            key("ArrowDown",5)
            assert not p.locator(".desk-task.is-current").count()
            p.keyboard.press("Tab")
            expect(panel.locator('[data-session-id="5"] .desk-more')).to_be_focused()
            p.screenshot(path=str(a.out/f"{width}-focus.png"))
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

