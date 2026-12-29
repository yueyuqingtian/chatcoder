"""纯 Vue 入口检查。只在离线 Chromium 合成请求；不等于桌面包或 Rust 联调。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit
from hashlib import sha256
from playwright.sync_api import expect,sync_playwright
import runpy,json,re

HERE=Path(__file__).resolve().parent
B=runpy.run_path(str(HERE/"guide-motion.browser.py"))
P,M,A=B["P"],B["M"],B["A"]
E=runpy.run_path(str(HERE.parent/"design-support/setting-motion.browser.py"))
SET,OPS,REG,G=(E[k] for k in ("SET","OPS","REG","G"))
digest=G["digest"]
SCENES={**P["probe"],**E["CASE"]["ROOT"]}
def bind(dist):
    dist=dist.resolve(strict=True)
    assert (dist/"index.html").is_file() and not (dist/"performance.html").exists()
    graph=dist.parent/"native-graph.json"
    data=json.loads(graph.read_text(encoding="utf-8-sig"))
    assert data["react"]==[] and data["sourceSha256"] and data["files"]
    assert not any(re.match(r'^(?:react|react-dom)(/|$)',v) for v in data["vendors"])
    paths={}
    for f in sorted(dist.rglob("*")):
        assert not f.is_symlink() and not getattr(f,"is_junction",lambda:False)()
        if f.is_file():paths[f.relative_to(dist).as_posix()]=digest(f)
    listing=json.dumps(paths,ensure_ascii=False,sort_keys=True,separators=(",",":")).encode()
    return dict(graph=digest(graph),kind=data["kind"],source=data["sourceSha256"],tree=sha256(listing).hexdigest(),
      index=paths["index.html"],count=len(paths),react=data["react"])

def one(p,a,key,row):
    # 在展开状态下用用户能操作的目录进入；页面就绪后再改变容器大小。
    p.set_viewport_size(dict(width=1390,height=870))
    nav=p.locator('.wb-settings button[data-page="'+key+'"]')
    expect(nav).to_be_visible()
    prev=p.locator('.app-main .ui-page')
    old=p.locator('.wb-settings button[aria-current=page]').get_attribute("data-page")
    if old==key:
        p.locator('.wb-settings button[data-page="appearance" i]').click()
        p.locator('.app-main .ap-preview').first.wait_for(state="attached")
    A["leave"](p,prev)
    M["reset"](p)
    nav.press("Enter")
    expect(nav).to_have_attribute("aria-current","page")
    view=p.locator('.app-main .settings-tex-host[data-active-setting="'+key+'"] .ui-page')
    expect(view).to_have_count(1)
    expect(view).to_be_visible()
    row["exit"]=A["finish"](p,key)
    assert row["exit"]["gone"] and row["exit"]["remaining"]==1,row["exit"]
    if key in P["probe"]:
        B["display"](p,view,key)
    else:
        view.locator(SCENES[key]).first.wait_for(state="attached")
    p.wait_for_timeout(450)
    row["entry"]=M["hit"](p,key,view.locator(SCENES[key]).first,a.level)
    if key in ("extensions","models"):
        action=view.locator(".ui-page-head-actions button:visible").first
        expect(action).to_be_enabled()
    assert not view.locator("[data-native-failure]").count()
    if a.controls:
        btn=view.locator("button:visible:enabled:not([tabindex='-1']):not([aria-disabled='true'])").first
        btn.wait_for(state="visible")
        row["control"]=A["inspect"](p,btn)
        row["control"]["text"]=(btn.get_attribute("aria-label") or btn.inner_text()).strip()[:40]
        if not row["control"]["hover"]["hover"] or not row["control"]["keyboard"]["focus"]:
            row["issues"].append(("button-focus",row["control"]["text"]))
        view.evaluate("e=>e.scrollTop=0")
        p.mouse.move(1,1)
        nav.focus()
    # Only the visual comparison uses the older build's actual viewport pairs.
    screens=[(w,870 if w==1390 else 720) for w in a.widths]
    if getattr(a,"match145",False):
        screens=([(1390,870),(640,680),(320,650)] if key in P["probe"] else
                 [(1390,820),(850,820),(390,740),(320,740)])
    for w,height in screens:
        p.set_viewport_size(dict(width=w,height=height))
        p.mouse.move(1,1)
        p.wait_for_timeout(300)
        state=A["audit"](p,view,key)
        row["widths"][w]=state
        state["overflow"]=view.evaluate("""e=>Math.max(0,document.documentElement.scrollWidth-innerWidth,e.scrollWidth-e.clientWidth)""")
        state["bounds"]=view.evaluate("""el=>{
            const chosen=[el,el.querySelector("h1"),el.querySelector("header button")].filter(Boolean);
            const containers=[];
            for(let node=el;node;node=node.parentElement){
              if(node.matches(".app-center,.app-right,.app-main,.wb-shell,.settings-tex-host,.settings-view,.app-content")){
                const box=node.getBoundingClientRect();
                containers.push({class:node.className,x:box.left,w:box.width,scrolled:node.scrollLeft});
              }
            }
            let left=0,right=innerWidth;
            for(const c of containers){left=Math.max(left,c.x);right=Math.min(right,c.x+c.w)}
            return {containers,children:chosen.map(node=>{
              const b=node.getBoundingClientRect();
              return {what:node.tagName,x:b.left,right:b.right,width:b.width,
                clip:b.width>0?Math.max(0,left-b.left,b.right-right):0};
            })};
        }""")
        if any(abs(c["scrolled"])>1.0 for c in state["bounds"]["containers"]):
            row["issues"].append((w,"outer-scroll"))
        if any(b["clip"]>1.2 for b in state["bounds"]["children"]):
            row["issues"].append((w,"heading-or-control-cut"))
        state["headings"]=view.locator("h1").all_text_contents()
        p.screenshot(path=str(a.out/(key+"-"+str(w)+".png")))
        if state["overflow"]>1 or state["host"]!=key:row["issues"].append((w,"geometry",state["overflow"]))
        if any(h.startswith("settings.") for h in state["headings"]):row["issues"].append((w,"label"))
    if not a.readonly:
        p.set_viewport_size(dict(width=1390,height=870))
        p.wait_for_timeout(240)
        M["reset"](p)
        if key in P["probe"]:P["keys"](p,view,key)
        else:
            E["action"](p,key)
            expect(view.locator(E["TARGETS"][key][0]).first).to_be_visible()
        p.wait_for_timeout(420)
        row["action"]=M["hit"](p,key,None,a.level)
        if key not in P["probe"] and a.level=="full":
            target=E["TARGETS"][key][1]
            names=[x["name"] for x in [*row["entry"]["events"],*row["action"]["events"]] if x["event"]=="animationend"]
            if target not in names:row["issues"].append(("missing-animation",target,names))
    if a.level=="reduce":
        for phase in ("entry","action"):
            if row.get(phase,{}).get("longestMs",0)>1.1:row["issues"].append(("reduced",phase,row[phase]["longestMs"]))
    row["passed"]=not row["issues"]

def group(browser,a,result,keys,host=None,db=None):
    p=browser.new_page(viewport=dict(width=1390,height=870),timezone_id="Asia/Shanghai",service_workers="block",
        color_scheme="dark" if a.dark else "light")
    p.set_default_timeout(a.timeout)
    errors,calls=[],[]
    p.on("pageerror",lambda e:errors.append(str(e)[:240]))
    def console(e):
        if e.type=="error" and "Failed to load resource" not in e.text:errors.append(e.text[:320])
    p.on("console",console)
    M["install"](p,a.level)
    if db is not None:
        fixture=SET["prepare"](p,a.dist,[])
        def extra(route):
            u=urlsplit(route.request.url)
            if u.hostname=="local.ui" and route.request.method=="GET" and u.path in db:return route.fulfill(json=db[u.path])
            return route.fallback()
        p.route(re.compile(r"^https?://"),extra)
    else:
        p.route(re.compile(r"^https?://"),lambda r:P["route"](r,a.dist,host,calls,errors))
        p.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
        if host:p.add_init_script(P["data_script"](host))
    prefs=json.dumps(dict(language="zh",globalFontSize=18 if a.dark else 14))
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(prefs)+")")
    try:
        p.goto(("http:" if host else "https:")+"//local.ui/index.html",timeout=45000)
        expect(p.locator('.wb-shell[data-native-shell=vue]')).to_have_count(1)
        p.locator('.sb-user-settings:not(.sb-archived-toggle)').first.click()
        expect(p.locator('.wb-settings button[data-page]')).to_have_count(21)
        for k in keys:
            item=result["pages"][k]=dict(passed=False,issues=[],widths={})
            try:
                one(p,a,k,item)
                print(k,item["passed"],item["issues"],flush=True)
            except Exception as e:
                item["issues"].append(str(e)[:500])
                p.screenshot(path=str(a.out/(k+"-error.png")))
                print(k,"FAIL",str(e)[:250],flush=True)
        if db is not None:
            errors.extend(fixture.errors+fixture.blocked+fixture.writes)
    except Exception as err:
        errors.append(str(err)[:400])
        p.screenshot(path=str(a.out/(keys[0]+"-entry-error.png")))
        print(keys,"boot",errors[:2],flush=True)
    finally:
        p.close()
        result["errors"].extend(errors)

def run(a):
    assert __debug__
    a.dist=a.dist.resolve(strict=True)
    assert not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    entry=[Path(__file__),HERE/"guide-motion.browser.py",HERE/"motion-probe.py",HERE/"paper-probe.py",
        *P["test_files"],*[HERE.parent/"design-support"/(k+".browser.py") for k in
        ("setting-motion","section-guide","setting-scenes","operations-scenes","registry-scenes")]]
    def scripts():return {f.name:digest(f) for f in entry}
    result=dict(build=bind(a.dist),scripts=scripts(),passed=False,pages={},errors=[],level=a.level,
      dark=a.dark,readonly=a.readonly,requested=a.pages,controls=a.controls,match145=getattr(a,"match145",False))
    try:
        with sync_playwright() as pw:
            browser=pw.chromium.launch(headless=True)
            groups=[([n for n in P["probe"] if n not in ("pets","about")],None,None),(["pets"],"pets",None),(["about"],"about",None),
              (SET["KEYS"][:3],None,{}),(OPS["ROOTS"],None,OPS["BASE"]),(REG["ROOT"],None,REG["CATALOG"])]
            for keys,host,db in groups:
                active=[n for n in keys if n in a.pages]
                if active:group(browser,a,result,active,host,db)
            browser.close()
        assert result["build"]==bind(a.dist) and result["scripts"]==scripts()
        bad=[k for k in a.pages if not result["pages"].get(k,{}).get("passed")]
        assert not result["errors"] and not bad,(result["errors"][:4],bad)
        result["passed"]=True
    finally:
        result["shots"]={f.name:digest(f) for f in a.out.glob("*.png")}
        (a.out/"result.json").write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n",encoding="utf8")

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--pages",nargs="+",choices=list(SCENES),default=list(SCENES))
    cli.add_argument("--widths",nargs="+",type=int,default=[1390,640,390,320])
    cli.add_argument("--timeout",type=int,default=6000)
    cli.add_argument("--level",choices=["full","reduce"],default="full")
    cli.add_argument("--readonly",action="store_true")
    cli.add_argument("--match145",action="store_true",help="仅对照册：按 145 各页真实宽高采集，不替代四宽回归。")
    cli.add_argument("--controls",action="store_true")
    cli.add_argument("--dark",action="store_true")
    run(cli.parse_args())
