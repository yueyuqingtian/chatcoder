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
PROJECTS=[dict(id=i+1,name=name,path=f"D:/sample/site{i+1}",archived=False,pinned=False)
        for i,name in enumerate(["青屿工作区","北辰工程","移动客户端","多语言-"+("EditorPalette"*9)])]
def sessions(n):
    return [dict(T["session"],id=i+1,project_id=1+i%4,title="对话 "+str(i+1)+" · "+("长任务"*60 if i==12 else "搜索与预览"),
        pinned=i==0,status="active",side_kind=None,side_parent_id=None,model_id=1) for i in range(n)]

def dial(page,a,db,rec):
    f=S["prepare"](page,a.dist,[])
    def receive(r):
        u=urlsplit(r.request.url)
        if u.hostname!="local.ui" or r.request.method!="GET":return r.fallback()
        if u.path.startswith("/api/"):rec["reads"].append(u.path)
        if u.path in db:return r.fulfill(json=db[u.path])
        if u.path.endswith("/files/search"):
            word=parse_qs(u.query).get("q",[""])[0]
            return r.fulfill(json=[f"src/test/{word}{i+1}.ts" for i in range(60)])
        if u.path.endswith("/read-file"):
            path=parse_qs(u.query)["path"][0]
            return r.fulfill(json={"content":"preview · "+path,"path":path,"language":"typescript","truncated":False})
        return r.fallback()
    page.route(re.compile(r"^https?://"),receive)
    page.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(json.dumps(dict(language="en" if a.en else "zh",globalFontSize=18 if a.dark else 14)))+")")
    page.set_default_timeout(a.timeout)
    page.goto("https://local.ui/index.html",timeout=40000)
    page.locator(".wb-shell[data-native-shell=vue]").wait_for()
    return f

def run(browser,a,width,rec):
    p=browser.new_page(viewport=dict(width=width,height=820 if width>640 else 720),service_workers="block",
        color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    db={"/api/projects":PROJECTS,"/api/sessions":sessions(a.count),"/api/models":[M["model"](1,1,"青屿 · 预览")],
        "/api/collaboration/rooms":[]}
    def snap(name):
        p.wait_for_timeout(250)
        p.screenshot(path=str(a.out/f"{width}-{name}.png"))
        sample=p.evaluate("""()=>({focus:document.activeElement?.className,
          overflow:Math.max(0,document.body.scrollWidth-innerWidth,document.documentElement.scrollWidth-innerWidth),
          bounds:Object.fromEntries(['.desk-command','.es-composer','.desk-project-picker','.desk-pick-modal','.wb-home','.native-compose-tools','.desk-sidebar','.native-composer','.cmd-center-input','.wb-starters'].map(s=>{
            const el=document.querySelector(s),b=el?.getBoundingClientRect();
            return [s,b?[b.x,b.y,b.width,b.height,el.scrollWidth-el.clientWidth]:null]
          }))})""")
        rec["steps"][name]=sample
        if sample["overflow"]>1:rec["errors"].append(["overflow",name,sample["overflow"]])
    f=dial(p,a,db,rec)
    try:
        picker=p.locator(".wb-home .desk-project-picker")
        expect(picker).to_contain_text(PROJECTS[0]["name"])
        snap("home")
        rec["edges"]=p.evaluate("""()=>{
            const r=document.querySelector('.native-composer').getBoundingClientRect(),
              b=document.querySelector('.es-home-history').getBoundingClientRect(),
              x=parseFloat(getComputedStyle(document.querySelector('.es-home-history')).paddingInlineStart);
            return [r.left-b.left-x,r.right-b.right+x];
        }""")
        if max(map(abs,rec["edges"]))>2:rec["errors"].append("misaligned draft and history")
        if width>=900:
            logo=p.locator(".nav-cluster").first.bounding_box()
            action=p.locator(".wb-primary button[data-nav]").first.bounding_box()
            rec["chrome"]={"top":logo,"first":action}
            if not logo or not action or action["y"]+1<logo["y"]+logo["height"]:rec["errors"].append("top overlap")
        if a.activity:
            active=p.locator(".wb-activity-tabs [role=tab]").first
            other=p.locator(".wb-activity-tabs [role=tab]").last
            active.press("ArrowRight")
            expect(other).to_have_attribute("aria-selected","true")
            expect(other).to_be_focused()
            expect(p.locator(".es-usage")).to_have_attribute("data-activity","ready")
            snap("heat")
            if width>=900:
                badge=p.locator(".es-badge")
                badge.press("End")
                expect(p.locator(".es-dot").last).to_have_attribute("aria-current","true")
                badge.press("Home")
                expect(p.locator(".es-dot").first).to_have_attribute("aria-current","true")
                snap("badge")
                badge.press("Escape")
        box=p.locator(".native-composer textarea:visible").first
        box.fill("测试草稿")
        p.locator(".wb-starters button").first.press("Enter")
        expect(box).to_have_value(re.compile("测试草稿\\n.+"))
        expect(box).to_be_focused()
        snap("draft")
        draft=box.input_value()
        p.keyboard.press("Control+k")
        c=p.locator(".cmd-center-input")
        expect(c).to_be_focused()
        snap("commands")
        c.fill("readme")
        expect(p.locator(".cmd-center-list [role=option]")).to_have_count(60)
        c.press("PageDown")
        expect(c).not_to_have_attribute("aria-activedescendant",re.compile("-option-0$"))
        snap("results")
        rec["commandBounds"]=c.evaluate("""target=>{
          const item=document.getElementById(target.getAttribute("aria-activedescendant"));
          const list=item.closest('[role=listbox]'),r=item.getBoundingClientRect(),b=list.getBoundingClientRect();
          const background=getComputedStyle(item).backgroundColor;
          const idle=getComputedStyle(list.querySelector('[role=option][aria-selected=false]')).backgroundColor;
          return {background,idle,item:[r.top,r.bottom],list:[b.top,b.bottom],visible:r.top>=b.top-1&&r.bottom<=b.bottom+1}
        }""")
        if rec["commandBounds"]["idle"]==rec["commandBounds"]["background"]:rec["errors"].append("no selected color")
        if not rec["commandBounds"]["visible"]:rec["errors"].append("active result clipped")
        c.press("Enter")
        peek=p.locator(".cmd-file-peek")
        expect(peek).to_contain_text("preview ·")
        snap("peek")
        p.keyboard.press("Escape")
        expect(c).to_be_focused()
        p.keyboard.press("Escape")
        expect(c).to_have_count(0)
        snap("restored")
        expect(box).to_have_value(draft)
        if not box.evaluate("e=>document.activeElement===e"):rec["errors"].append("command focus")
        if p.locator(".es-hero nav.wb-actions button").count()>=2:
            add=p.locator(".es-hero nav.wb-actions button").nth(1)
            add.press("Enter")
            expect(p.locator(".desk-pick-modal input").first).to_have_attribute("aria-label",re.compile("项目路径|Folder path"))
            snap("add")
            p.keyboard.press("Escape")
            expect(add).to_be_focused()
        picker.press("Enter")
        filter=p.locator(".desk-pick-modal input:visible").first
        expect(filter).to_have_attribute("role","combobox")
        expect(filter).to_be_focused()
        snap("picker")
        filter.fill("北辰")
        filter.press("Enter")
        expect(picker).to_contain_text(PROJECTS[1]["name"])
        snap("changed")
        if width>=900:
            fold=p.locator(".desk-fold").first
            fold.press("Enter")
            expect(fold).to_have_attribute("aria-expanded","false")
            fold.press("Enter")
            expect(fold).to_have_attribute("aria-expanded","true")
            p.locator(".desk-sidebar").get_by_role("button",name="Team" if a.en else "协作",exact=True).click()
            p.locator('[data-plugin=rooms]').wait_for()
            snap("rooms")
            p.keyboard.press("Escape")
            expect(picker).to_be_visible()
    except Exception as exc:
        rec["errors"].append(str(exc)[:440])
        snap("failure")
    finally:
        rec["errors"].extend(f.errors+f.blocked+f.writes)
        p.close()
    rec["passed"]=not rec["errors"]

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--widths",type=int,nargs="+",default=[1390,640,390,320])
    cli.add_argument("--count",type=int,default=40)
    cli.add_argument("--activity",action="store_true")
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--en",action="store_true")
    cli.add_argument("--timeout",type=int,default=3800)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    report=dict(build=N["bind"](a.dist),script=N["digest"](Path(__file__)),count=a.count,dark=a.dark,activity=a.activity,en=a.en,passed=False,rows={})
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
