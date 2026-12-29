"""从纯 Vue 生产预览入口点击右栏。隔离路由，不执行业务写入或真实 PTY，不打开外站。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import expect,sync_playwright
import json,runpy,re

HERE=Path(__file__).resolve().parent
B=runpy.run_path(str(HERE/"native-pages.browser.py"))
bind,digest=B["bind"],B["digest"]
MOCK="""(()=>{
  window.qaTerm={opened:[],closed:[],sizes:[],targets:[]};
  window.chatcoderAPI={
    getBackendPort:async()=>19991,
    ptySpawn:async o=>({id:qaTerm.opened.push(o)}),
    onPtyData:()=>()=>{},onPtyExit:()=>()=>{},
    ptyResize:(id,c,r)=>qaTerm.sizes.push({id,c,r}),ptyKill:id=>qaTerm.closed.push(id),
    onMicroAppRequest:()=>()=>{},microappHostReply:()=>{},microappHostPush:()=>{},
    openMicroAppWindow:async o=>{qaTerm.targets.push(o);return {ok:true}}
  };
})()"""
def content(path,query):
    m=re.fullmatch(r"/turns/sessions/(\d+)(.*)",path)
    if m:
        sid=int(m[1])
        if m[2]=="/messages/page":
            tid=int(query["thread_id"][0]) if "thread_id" in query else None
            lines=[dict(id=73,session_id=sid,turn_id=7,thread_id=tid,sender_type="agent",sender_id=tid,
              msg_type="text",content={"text":"支线摘要" if tid is not None else "离线消息"})]
            return dict(items=lines,context=[],has_before=False,has_after=False,revision=1,boundary_turn_ids=[])
        if m[2]=="/subagents":return [dict(agent_id=9,name="排版审阅",status="completed",task_id=1,task_title="检查目录",message_count=3)]
        if m[2]=="/tasks":return [dict(id=13,turn_id=7,session_id=sid,title="整理资料",status="done")]
        if m[2]=="/products":return dict(files=["notes.md"])
        if m[2]=="":return [dict(id=7,session_id=sid,status="completed",summary="已整理",user_message_id=None,token_usage=10)]
        return []
    if path=="/projects":return [dict(id=i,name=f"目录{i}",path=f"D:/isolated-demo/{i}",archived=False) for i in (1,2)]
    if path=="/sessions":return [dict(id=i,project_id=i,title=f"会话{i}",status="active",model_id=None,updated_at="2026-12-16T12:00:00Z") for i in (1,2)]
    if path.endswith("/tree"):return dict(path="D:/isolated-demo/1",children=[dict(path="notes.md",name="notes.md",type="file")])
    if path=="/preview/children":return dict(path="D:/isolated-demo/1",children=[
        dict(path="D:/isolated-demo/1/notes.md",name="notes.md",type="file")])
    if path=="/preview/resource":return dict(path="D:/isolated-demo/1/notes.md",name="notes.md",
        content="测试文件第一行",kind="text",size=21,truncated=False)
    if path=="/git/repos":return [dict(rel="",name="目录1",path="D:/isolated-demo/1",is_root=True,
        branch="feature/ui",detached=False,ahead=0,behind=0,changes=1)]
    if path.endswith("/read-file"):return dict(path="notes.md",language="markdown",content="测试文件第一行",size=21,truncated=False)
    if path.endswith("/side-sessions"):return [dict(id=5,title="校对任务",side_parent_id=1,status="active")]
    if path=="/git/status":return dict(root="D:/isolated-demo/1",branch="feature/ui",staged=[],unstaged=[
        dict(path="notes.md",code="M")],untracked=[],conflicts=[],clean=False)
    if path=="/git/diff":return dict(path="notes.md",text="+索引记录",binary=False,truncated=False,new=False)
    if path=="/microapps":return dict(count=1,root="D:/isolated-demo/apps",apps=[dict(appId="sample",name="记事板",version="1.2.3")])
    if path=="/browser/bookmarks":return dict(total=1,folders=[],items=[dict(id=11,title="离线书签",url="https://example.invalid/")])
    if path.endswith("/workflows"):return [dict(id=66,session_id=1,kind="program",title="校验流程",
        status="running",goal="三步验证",parent_run_id=None,plan_rev=1,last_seq=2,
        progress=dict(done=1,total=3),graph={},token_budget=0,token_used=0,updated_at="2026-12-17T01:12:23Z")]
    if path.endswith("/status"):return dict(connected=True,paused=True,breakpoints=1,stack=[{"function":"check()","line":8}],variables=[])
    if path=="/settings/global":return dict(terminal_shell="auto",terminal_font="JetBrains Mono")
    return []

def install(p,a,result):
    def route(r):
        u=urlsplit(r.request.url)
        if (u.netloc=="local.ui" and r.request.method=="GET" and
            (u.path=="/index.html" or u.path.startswith("/assets/"))):
            path=(a.dist/u.path[1:]).resolve()
            if path.is_relative_to(a.dist) and path.is_file():return r.fulfill(path=path)
        if u.netloc=="127.0.0.1:19991" and u.path.startswith("/api/"):
            headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*","access-control-allow-methods":"GET,POST,OPTIONS"}
            if r.request.method=="OPTIONS":return r.fulfill(status=204,headers=headers)
            if r.request.method=="GET" and not u.path.startswith("/api/debug/"):
                result["reads"].append(u.path)
                return r.fulfill(json=content(u.path[4:],parse_qs(u.query)),headers=headers)
        result["blocked"].append([r.request.method,u.path])
        r.abort()
    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),lambda _:None)
    p.add_init_script(MOCK)
    p.on("pageerror",lambda e:result["errors"].append(str(e)[:200]))
    p.on("console",lambda e:result["errors"].append(e.text[:200]) if e.type=="error" else None)

def exercise(p,a,result):
    p.set_default_timeout(6000)
    install(p,a,result)
    p.goto("http://local.ui/index.html",timeout=60000)
    p.locator('.wb-shell[data-native-shell=vue] [data-session-id="1"] .desk-open').click()
    p.locator(".wc-slot-panel button").click()
    launch=p.locator(".rp-launch")
    expect(launch).to_be_visible()
    expect(launch.locator('[data-panel-key="debug"]')).to_have_count(0)
    active=p.locator(".ni-frame:not([hidden])")
    def show(key):
        if launch.is_visible():launch.locator('[data-panel-key="'+key+'"]').press("Enter")
        else:
            p.locator(".rp-anchor button").press("Enter")
            title={"terminal":"终端","git":"Git","side":"侧对话","workflow":"工作流",
              "microapp":"微应用","browser":"浏览器","subagent":"子代理","task-summary":"摘要","files":"文件"}[key]
            expect(p.locator(".n-dropdown-option").filter(has_text=re.compile("^调试$"))).to_have_count(0)
            target=p.locator(".n-dropdown-option").filter(has_text=re.compile("^"+title+"$")).first
            target.click()
        expect(p.locator('.rp-tabs [role=tab][aria-selected=true]')).to_have_attribute("data-panel-key",key)
        expect(active).to_have_count(1)
    def snap(key):
        p.wait_for_timeout(220)
        p.screenshot(path=str(a.out/(key+".png")))
        result["steps"].append(key)
        print(key,flush=True)
    snap("tools")
    show("task-summary")
    expect(active.get_by_text("整理资料",exact=True)).to_be_visible()
    snap("task-summary")
    active.get_by_role("tab",name=re.compile("产物")).press("Enter")
    active.get_by_text("notes.md",exact=True).first.click()
    expect(active).to_contain_text("测试文件第一行")
    snap("files")
    show("git")
    active.get_by_text("notes.md",exact=True).first.click()
    expect(active).to_contain_text("+索引记录")
    snap("git")
    for key,name in [("workflow","校验流程"),("side","校对任务"),("subagent","排版审阅"),
                     ("browser","离线书签"),("microapp","记事板")]:
        show(key)
        expect(active).to_contain_text(name)
        snap(key)
    active.get_by_role("button",name="记事板",exact=True).press("Enter")
    panel=active.locator(".microapp-frame")
    expect(panel).to_have_attribute("partition","persist:microapp")
    expect(panel).to_have_attribute("src",re.compile(r"^app://microapp/sample/1\.2\.3/app/index\.html\?uid=microapp%23\d+$"))
    embedded=panel.get_attribute("data-uid")
    active.get_by_role("button",name="独立窗口").click()
    p.wait_for_function("qaTerm.targets.length===1")
    target=p.evaluate("qaTerm.targets[0]")
    assert target["uid"]!=embedded and target["appId"]=="sample" and target["sessionId"]==1,target
    active.get_by_role("button",name="返回列表").press("Enter")
    expect(panel).to_have_count(0)
    show("terminal")
    p.wait_for_function("qaTerm.opened.length===1")
    show("terminal")
    p.wait_for_function("qaTerm.opened.length===2")
    expect(p.locator('.rp-tabs [role=tab][data-panel-key="terminal"]')).to_have_count(2)
    p.locator(".wc-slot-panel button").click()
    p.locator(".wc-slot-panel button").click()
    expect(active.locator(".xterm")).to_be_visible()
    p.locator('.rp-tabs [role=tab][aria-selected=true]').press("Delete")
    p.wait_for_function("qaTerm.closed.length===1")
    p.locator('[data-session-id="2"] .desk-open').click()
    expect(launch).to_be_visible()
    show("terminal")
    p.wait_for_function("qaTerm.opened.length===3")
    result["tty"]=p.evaluate("qaTerm")
    assert [t["cwd"] for t in result["tty"]["opened"]]==["D:/isolated-demo/1","D:/isolated-demo/1","D:/isolated-demo/2"]
    assert result["tty"]["closed"]==[2],result["tty"]
    snap("terminal")
    p.set_viewport_size(dict(width=320,height=680))
    p.wait_for_timeout(440)
    expect(active).to_be_in_viewport()
    snap("drawer")
    result["header"]=p.evaluate("""()=>{
        const title=document.querySelector('.native-title .titlebar-workspace');
        const rect=title.getBoundingClientRect(),visible=getComputedStyle(title).visibility!=='hidden';
        return [...document.querySelectorAll('.wc-btn')].map(b=>{
            const {x,y,width:w,height:h}=b.getBoundingClientRect();
            const overlap=visible?Math.max(0,Math.min(x+w,rect.right)-Math.max(x,rect.left)):0;
            return {name:b.ariaLabel,x,w,h,overlap,hit:b.contains(document.elementFromPoint(x+w/2,y+h/2))};
        }).filter(a=>a.w>0&&a.h>0)
    }""")
    assert len(result["header"])>=4,result["header"]
    assert all(btn["hit"] and btn["overlap"]<=1 for btn in result["header"]),result["header"]
    assert not result["blocked"] and not result["errors"],result

def run(a):
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(parents=True,exist_ok=False)
    result=dict(passed=False,errors=[],blocked=[],steps=[],reads=[],script=digest(Path(__file__)),build=bind(a.dist))
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport=dict(width=1500,height=850),service_workers="block")
        try:
            exercise(page,a,result)
            assert result["build"]==bind(a.dist) and digest(Path(__file__))==result["script"]
            result["passed"]=True
        except Exception:
            page.screenshot(path=str(a.out/"failure.png"))
            raise
        finally:
            browser.close()
            result["shots"]={p.name:digest(p) for p in a.out.glob("*.png")}
            (a.out/"result.json").write_text(json.dumps(result,indent=2,ensure_ascii=False)+"\n",encoding="utf8")

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    run(cli.parse_args())
