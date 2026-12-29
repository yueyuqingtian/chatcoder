"""归档：只读合成，空、日常和跨页三档，测焦点/批选/文字宽度。不点恢复或删除。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs,urlsplit
import json
import re
import runpy
from playwright.sync_api import expect,sync_playwright

D=Path(__file__).resolve().parent
base=runpy.run_path(str(D/"collection-reading.browser.py"))
G=runpy.run_path(str(D.parent/"design-support/ordinary-gate.py"))
digest=G["digest"]
SCAN="""panel=>{
 const input=panel.querySelector('.ar-tools input'),placeholder=panel.querySelector('.n-input__placeholder');
 const bounds=n=>n.getBoundingClientRect();
 const filters=[...panel.querySelectorAll('[data-filter]')];
 const bulk=[...panel.querySelectorAll('.ar-selection button')];
 const text=r=>r.innerText;
 const rest=[...panel.querySelectorAll('.ar-tools button'),...filters,...bulk];
 const canvas=document.createElement('canvas').getContext('2d');
 const css=getComputedStyle(placeholder||input);
 canvas.font=css.fontWeight+' '+css.fontSize+' '+css.fontFamily;
 const title=(placeholder?.innerText||input.placeholder||'').trim();
 const need=Math.ceil(canvas.measureText(title).width);
 const slot=Math.floor(bounds(input).width);
 const loc=node=>{ const b=bounds(node);return [b.x,b.y,b.width,b.height].map(Math.round);};
 const cut=rest.filter(n=>n.scrollWidth-n.clientWidth>1||bounds(n).x<bounds(panel).x-1||
                  bounds(n).right>bounds(panel).right+1).map(text);
 return {viewport:[innerWidth,innerHeight],font:css.fontSize,title,need,slot,
   group:filters.map(loc),actions:bulk.map(loc),cut,disabled:bulk.map(n=>n.disabled),
   spill:Math.max(0,panel.scrollWidth-panel.clientWidth,document.documentElement.scrollWidth-innerWidth)};
}"""


def capture(browser,a,report,count,large):
    p=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",
       color_scheme="dark" if large else "light",reduced_motion="reduce" if large else "no-preference")
    p.set_default_timeout(12000)
    faults=report["errors"]
    calls=[]
    def route(r):
        u=urlsplit(r.request.url)
        if r.request.method!="GET" or u.hostname!="local.ui":
            faults.append((u.path,r.request.method))
            return r.abort()
        if u.path in ("/api/projects","/api/sessions") and parse_qs(u.query).get("include_archived")==["true"]:
            calls.append(u.path)
            if u.path.endswith("projects"):
                return r.fulfill(json=[] if count==0 else [
                  {"id":i+1,"archived":True,"name":"项目 "+str(i),"path":"D:/sample/"+"deep/"*60+"file-"+str(i)}
                  for i in range(2)])
            return r.fulfill(json=[
                {"id":i+99,"status":"archived","project_id":1,"title":"条目 "+str(i)}
                for i in range(max(0,count-2))])
        return base["route"](r,a.dist,[],faults)
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    p.on("pageerror",lambda e:faults.append(str(e)[:180]))
    prefs={"language":"zh","globalFontSize":18 if large else 14}
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(json.dumps(prefs))+");")
    name=("dark-" if large else "light-")+str(count)
    case=report["cases"][name]={"sizes":{}}
    try:
        p.goto("https://local.ui/index.html",timeout=90000)
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        p.locator('.wb-settings button[data-page="archive"]').click()
        panel=p.locator(".wb-archive")
        expect(panel).to_have_attribute("aria-busy","false")
        rows=panel.locator(".ar-row")
        expect(rows).to_have_count(min(count,40))
        query=panel.get_by_role("textbox",name="搜索归档")
        status=panel.locator(".ar-selection [role=status]")
        expect(status).to_have_text(f"共 {count} 项 · 已选 0 项")
        if count==0:
            expect(panel.get_by_text("暂无归档的项目或会话。")).to_be_visible()
        for width in (1390,640,390,320):
            p.set_viewport_size(dict(width=width,height=760))
            p.wait_for_timeout(350)
            val=case["sizes"][str(width)]=panel.evaluate(SCAN)
            artifact=a.out/f"{name}-{width}.png"
            p.screenshot(path=str(artifact))
            val["image"]=digest(artifact)
            assert val["title"] and val["disabled"]==[count==0,True,True],val
            if val["cut"] or val["spill"]>1 or val["need"]>val["slot"]+1:
                report["issues"].append([name,width,"text"])
            if width<=390 and (val["actions"][1][1]!=val["actions"][2][1] or len({r[1] for r in val["group"]})>1):
                report["issues"].append([name,width,"rows"])
        if not count or a.before:
            return
        all_=panel.locator('[data-filter="all"]')
        projects=panel.locator('[data-filter="projects"]')
        sessions=panel.locator('[data-filter="sessions"]')
        panel.get_by_role("button",name="全选搜索结果").press("Space")
        expect(status).to_have_text(f"共 {count} 项 · 已选 {count} 项")
        all_.focus()
        all_.dispatch_event("keydown",dict(key="ArrowRight",keyCode=229,isComposing=True,bubbles=True))
        expect(all_).to_be_focused()
        for key,node in [("ArrowLeft",sessions),("Home",all_),("End",sessions),("ArrowRight",all_),("ArrowRight",projects)]:
            p.keyboard.press(key)
            expect(node).to_be_focused()
            expect(all_).to_have_attribute("aria-pressed","true")
            expect(status).to_have_text(f"共 {count} 项 · 已选 {count} 项")
        p.keyboard.press("Enter")
        expect(projects).to_have_attribute("aria-pressed","true")
        expect(status).to_have_text("共 2 项 · 已选 0 项")
        expect(rows).to_have_count(2)
        query.fill("file-0")
        expect(rows).to_have_count(1)
        query.dispatch_event("keydown",dict(key="Escape",keyCode=229,isComposing=True,bubbles=True))
        expect(query).to_have_value("file-0")
        query.press("Escape")
        expect(query).to_have_value("")
        expect(query).to_be_focused()
        expect(rows).to_have_count(2)
        expect(panel.get_by_role("button",name="批量删除")).to_be_disabled()
        assert len(calls)==2,calls
        assert not faults,faults
        case["focusPreserved"]=True
    except Exception:
        p.screenshot(path=str(a.out/f"{name}-failure.png"))
        raise
    finally:
        case["reads"]=calls
        print(name,len(case["sizes"]),case.get("focusPreserved"),flush=True)
        p.close()


def main(a):
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not (a.dist/"performance.html").exists() and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(parents=True,exist_ok=False)
    def inputs():
        return {p.name:digest(p) for p in [Path(__file__),D/"collection-reading.browser.py",D/"preferences-walk.browser.py",
           D.parent/"design-support/ordinary-gate.py",D.parent/"design-support/settings-edges.browser.py",
           D.parent/"settings-parity.browser.py",D.parent/"workbench.browser.py",D.parent/"usage.browser.py"]}
    report=dict(build=G["manifest"](a.dist),inputs=inputs(),cases={},errors=[],issues=[],passed=False,observed=False)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        try:
            for count in (7,4502,0):
                for large in (False,True):
                    capture(b,a,report,count,large)
            assert len(report["cases"])==6 and not report["errors"]
            assert G["manifest"](a.dist)==report["build"] and inputs()==report["inputs"]
            report["observed"]=a.before
            if not a.before:
                assert not report["issues"],report["issues"]
                report["passed"]=True
        finally:
            b.close()
            (a.out/"results.json").write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n",encoding="utf8")


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--before",action="store_true")
    main(cli.parse_args())
