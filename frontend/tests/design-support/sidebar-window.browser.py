"""普通大目录：多项目、工作树、置顶行及键盘跳转。只运行隔离页面，不访问真实文件。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy
from playwright.sync_api import sync_playwright,expect

source=runpy.run_path(str(Path(__file__).resolve().parents[1]/"sidebar.browser.py"))
sample=source["sample"]
READ="""()=>{
 const host=document.querySelector('.sidebar .sb-list'),box=host.getBoundingClientRect();
 const rows=[...host.querySelectorAll('.sb-project')], active=document.activeElement;
 const visible=rows.filter(e=>{ const r=e.getBoundingClientRect();return r.height>=20 && r.bottom>box.y && r.y<box.bottom });
 const a=active.getBoundingClientRect();
 return {rendered:rows.length,nodes:host.querySelectorAll('*').length,
  first:visible[0]?.querySelector('.sb-project-name')?.innerText,
  last:visible.at(-1)?.querySelector('.sb-project-name')?.innerText,
  active:active.closest('.sb-list')?active.innerText:null,
  inView:a.top>=box.y-2 && a.bottom<=box.bottom+2,
  top:host.scrollTop,limit:host.scrollHeight-host.clientHeight,
  overflow:host.scrollWidth-host.clientWidth,viewport:document.documentElement.scrollWidth-innerWidth,
  native:rows.every(e=>e.dataset.renderer==='vue')};
}"""

def exercise(browser,args):
    dist,out,n=args.dist.resolve(),args.out,args.size
    out.mkdir(exist_ok=True,parents=True)
    projects=[dict(id=i,name=f"工作区 {i:04d}",path=f"D:/sample/{i:04d}",archived=False,
                   rules_docs=None,auto_scan_rules=False,pinned=False) for i in range(1,n+1)]
    projects.append(dict(projects[0],id=n+1,name="独立副本",path="D:/sample/branch",is_worktree=True,
                         parent_project_id=1,worktree_branch="qa-branch"))
    sessions=[dict(sample,id=i,project_id=i,title=f"记录 {i:04d}",pinned=False,has_running=False) for i in range(1,n+1)]
    sessions.append(dict(sessions[0],id=n+1,title="置顶任务",pinned=True,pinned_at=sample["last_activity_at"]))
    data=dict(size=n,errors=[],samples={})
    p=browser.new_page(viewport=dict(width=1340,height=840),service_workers="block",reduced_motion="reduce")
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui" or req.method not in ("GET","HEAD"):
            data["errors"].append([req.method,u.path])
            return r.abort()
        if u.path.startswith("/api/"):
            if u.path=="/api/projects":return r.fulfill(json=projects)
            if u.path=="/api/sessions":return r.fulfill(json=sessions)
            return r.fulfill(json=source["base"](u.path))
        f=(dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=f) if f.is_relative_to(dist) and f.is_file() else r.abort()
    p.route(re.compile(r"^https?://"),route)
    global_ws=[]
    def connect(ws):
        if urlsplit(ws.url).path=="/ws/global":global_ws.append(ws)
    p.route_web_socket(re.compile(r"^wss?://"),connect)
    p.on("pageerror",lambda e:data["errors"].append(str(e)[:180]))
    p.set_default_timeout(16000)
    p.add_init_script("""localStorage.setItem('chatcoder:sidebar-view','project');
        localStorage.setItem('chatcoder:sidebar-sort','name');
        localStorage.setItem('chatcoder:collapsed-projects',JSON.stringify({1:false}));""")
    p.goto("https://local.ui/index.html",timeout=90000)
    q=p.locator
    def save():
        (out/"sidebar-window.json").write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding="utf8")
    def snap(name,delay=300):
        p.wait_for_timeout(delay)
        d=data["samples"][name]=p.evaluate(READ)
        print(name,d["rendered"],d["nodes"],d.get("first"),d.get("last"),d["active"],d["inView"],flush=True)
        save()
        if name in ("first","end","tree","moved","expanded","sorted"):
            p.screenshot(path=str(out/(name+".png")))
        return d
    top=q(".sb-project-name").filter(has_text="工作区 0001").first
    top.wait_for(timeout=40000)
    data["startupMs"]=round(p.evaluate("performance.now()"))
    top.focus()
    snap("first")
    assert q(".sb-session-title").filter(has_text="记录 0001").count()==1
    top.press("ArrowRight")
    assert snap("child")["active"]=="记录 0001"
    p.keyboard.press("ArrowLeft")
    assert snap("parent")["active"]=="工作区 0001"
    p.keyboard.press("End")
    last=snap("end",650)
    assert last["active"]==projects[n-1]["name"] and last["inView"],last
    p.keyboard.press("Shift+F10")
    menu=q(".sb-floating-menu")
    menu.get_by_text("编辑项目",exact=True).wait_for()
    p.keyboard.press("Escape")
    menu.wait_for(state="hidden")
    assert p.evaluate("document.activeElement.matches('.sb-project-actions[aria-haspopup=menu]')")
    q(".sb-project-name").filter(has_text=projects[n-1]["name"]).focus()
    p.keyboard.press("Home")
    first=snap("pinned",650)
    assert first["active"]=="置顶任务" and first["inView"],first
    p.keyboard.press("ArrowDown")
    p.keyboard.press("ArrowDown")
    p.keyboard.press("ArrowDown")
    assert snap("tree")["active"]=="独立副本"
    for _ in range(32):p.keyboard.press("ArrowDown")
    moved=snap("moved",450)
    assert moved["active"]=="工作区 0033" and moved["inView"],moved
    q(".sb-fold-toggle").click()
    snap("collapsed",450)
    q(".sb-fold-toggle").click()
    snap("expanded",600)
    host=q(".sidebar .sb-list")
    for index,frac in enumerate([.25,.5,.82,1,0]):
        host.evaluate("(e,t)=>e.scrollTop=(e.scrollHeight-e.clientHeight)*t",frac)
        d=snap("wheel"+str(index),500)
        assert d.get("first") and d.get("last"),d
        if frac==1:assert d["last"]==projects[n-1]["name"],d
        if frac==0:assert d["first"]==projects[0]["name"],d
    q(".sb-sort-toggle").click()
    snap("sorted",400)
    # 新活动可能让正在操作的项目移到另一屏。焦点必须跟项目身份，不得留在原下标、消失或跳去别的会话。
    q(".sb-fold-toggle").click()
    top.focus()
    p.keyboard.press("End")
    before=snap("recent-end",650)
    assert before["active"]==projects[n-1]["name"] and before["inView"],before
    assert global_ws
    global_ws[-1].send(json.dumps(dict(seq=1,event="session.updated",payload=dict(
        session_id=n,last_activity_at="2099-05-12T08:00:00Z"))))
    reordered=snap("recent-move",650)
    focused=p.evaluate("""()=>document.activeElement.closest('[data-project-index]')?.dataset.projectIndex""")
    data["afterSortIndex"]=focused
    save()
    if not args.before:
        assert reordered["active"]==projects[n-1]["name"] and focused=="0",reordered
        p.keyboard.press("ArrowDown")
        resumed=snap("recent-next",650)
        assert resumed["active"]==projects[0]["name"] and resumed["inView"],resumed
    save()
    p.close()
    assert not data["errors"],data["errors"]
    for k,d in data["samples"].items():
        assert d["native"] and d["overflow"]<=1 and d["viewport"]<=1,(k,d)
        if not args.before:assert d["rendered"]<90,(k,d)

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--size",type=int,default=1200)
    cli.add_argument("--before",action="store_true")
    a=cli.parse_args()
    assert 200<=a.size<=3000 and (a.dist/"index.html").exists() and not (a.dist/"performance.html").exists()
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        exercise(b,a)
        b.close()
