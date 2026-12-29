"""离线侧栏交互、展开和指针压力（旧版/当前版共用同一个合成输入）。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import runpy,re,json
from playwright.sync_api import sync_playwright
reference=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
base=reference["fixture"]
sample=reference["sessions"][0]

PRESSURE=r"""async()=>{
  const list=[...document.querySelectorAll('.sb-project-children .sb-session')].slice(0,60);
  const wait=()=>new Promise(cb=>requestAnimationFrame(cb));
  const dt=[];
  let previous=performance.now(),prior=null,armed=0,long=0;
  const perf=new PerformanceObserver(items=>{long+=items.getEntries().length;});
  perf.observe({entryTypes:['longtask']});
  for(let i=0;i<101;i++){
    const frame=await wait();
    if(i) {
      dt.push(frame-previous);
      if(prior.querySelector('.sb-slot-pin.is-armed') && prior.querySelector('.sb-session-archive.is-armed'))armed++;
    }
    previous=frame;
    const next=list[i%list.length];
    if(prior)prior.dispatchEvent(new PointerEvent("pointerout",{bubbles:true,relatedTarget:next,pointerType:"mouse"}));
    next.dispatchEvent(new PointerEvent("pointerover",{bubbles:true,relatedTarget:prior,pointerType:"mouse"}));
    prior=next;
  }
  prior.dispatchEvent(new PointerEvent("pointerout",{bubbles:true,pointerType:"mouse"}));
  await wait();await wait();
  perf.disconnect();
  return {rows:list.length,fps:100000/dt.reduce((a,b)=>a+b,0),p95:dt.sort((a,b)=>a-b)[94],
    peak:Math.max(...dt),over:dt.filter(x=>x>50).length,long,armed,still:document.querySelectorAll('.sb-session .is-armed').length};
}"""

def run(dist,out,expected,profile,rows=False):
    out.mkdir(exist_ok=True,parents=True)
    errors,unexpected=[],[]
    projects=[{"id":i,"name":"工作区 %03d"%i,"path":"D:/sample/%03d"%i,"archived":False,
        "rules_docs":None,"auto_scan_rules":False,"pinned":False} for i in range(1,121)]
    sessions=[dict(sample,id=(i-1)*20+j,project_id=i,title="记录 %03d-%02d"%(i,j)) for i in range(1,121) for j in range(1,21)]
    projects.append(dict(projects[0],id=221,name="独立副本",path="D:/sample/221",is_worktree=True,
        parent_project_id=1,worktree_branch="qa-branch"))
    if rows:
        sessions[19].update(has_running=True,workflow_state="running")
        sessions[18].update(plan_awaiting=True)
        sessions[17].update(workflow_state="draft")
        sessions[-1].update(pinned=True,pinned_at=sample["last_activity_at"])
    def route(req):
        url=urlsplit(req.request.url)
        if url.hostname!="local.ui":
            unexpected.append(url.scheme)
            return req.abort()
        if url.path.startswith("/api/"):
            if req.request.method not in ("GET","HEAD"):
                if url.path.startswith(("/api/projects","/api/sessions")):
                    unexpected.append(req.request.method)
                return req.fulfill(json={})
            if url.path=="/api/projects":
                return req.fulfill(json=projects)
            if url.path=="/api/sessions":
                if rows and "include_archived=true" in url.query:
                    return req.fulfill(json=sessions+[dict(sample,id=9001,status="archived",title="已封存的任务")])
                return req.fulfill(json=sessions)
            return req.fulfill(json=base(url.path))
        path=(dist/unquote(url.path.lstrip("/"))).resolve()
        if not path.is_file() or not path.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=path)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1340,"height":850},service_workers="block")
        page.add_init_script("""localStorage.setItem('chatcoder:sidebar-view','project');
          localStorage.setItem('chatcoder:collapsed-projects',JSON.stringify(Object.fromEntries(
              Array.from({length:120},(_,i)=>[i+1,i>=12]))));""")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:160]))
        page.set_default_timeout(13000)
        page.goto("http://local.ui/index.html",timeout=90000)
        page.locator(".sb-project").first.wait_for()
        page.wait_for_timeout(1400)
        assert page.locator(".sb-project").count()==121
        assert page.locator(".sb-project-children .sb-session").count()==60
        if expected:
            assert page.locator('.sb-project[data-renderer="vue"]').count()==121
        trace=page.context.new_cdp_session(page)
        trace.send("Performance.enable")
        def measure():
            return {m["name"]:m["value"] for m in trace.send("Performance.getMetrics")["metrics"]}
        if profile:
            trace.send("Profiler.enable")
            trace.send("Profiler.setSamplingInterval",{"interval":1250})
            trace.send("Profiler.start")
        before=measure()
        if rows:
            assert page.locator('.sb-session[data-renderer="vue"]').count()==61
        result=page.evaluate(PRESSURE.replace("].slice(0,60)", "].filter(e=>e.querySelector('.sb-slot-pin')).slice(0,60)") if rows else PRESSURE)
        after=measure()
        for key in ("LayoutCount","RecalcStyleCount","TaskDuration","ScriptDuration","LayoutDuration","RecalcStyleDuration"):
            result[key]=round((after[key]-before[key])*(1000 if key.endswith("Duration") else 1),3)
        if profile:
            from collections import Counter
            samples=trace.send("Profiler.stop")["profile"]
            trace.send("Profiler.disable")
            names=Counter()
            for item in samples["nodes"]:
                names[item["callFrame"]["functionName"] or "(anonymous)"]+=item.get("hitCount",0)
            result["profile"]=names.most_common(12)
        trace.detach()
        print(result,flush=True)
        top=page.locator(".sb-project").filter(has_text="工作区 001").first
        name=top.locator(".sb-project-name")
        tree=page.locator(".sb-project").filter(has_text="独立副本").first
        assert top.locator(".sb-project-count").text_content()=="20"
        assert tree.locator(".sb-worktree-tag").text_content()=="qa-branch"
        name.press("Enter")
        page.wait_for_timeout(550)
        assert name.get_attribute("aria-expanded")=="false"
        assert page.locator(".sb-project-children .sb-session").count()==55
        assert tree.locator(".sb-project-name").get_attribute("aria-expanded")=="false"
        name.press("Space")
        page.wait_for_timeout(600)
        assert name.get_attribute("aria-expanded")=="true"
        assert page.locator(".sb-project-children .sb-session").count()==60
        menu=page.locator(".sb-floating-menu")
        button=top.locator('.sb-project-actions[aria-haspopup="menu"]')
        if expected:
            assert top.locator(".ic-project-folder").count()==1
            assert tree.locator(".sb-project-tools button").count()==2
            name.press("ArrowRight")
            assert page.locator(".sb-session-title:focus").count()==1
            page.keyboard.press("ArrowLeft")
            assert name.evaluate("e=>document.activeElement===e")
            name.press("Shift+F10")
            menu.get_by_text("编辑项目",exact=True).wait_for()
            page.keyboard.press("Escape")
            menu.wait_for(state="hidden")
            assert button.evaluate("e=>document.activeElement===e")
            name.hover()
            tip=page.get_by_text("工作区 001 · D:/sample/001",exact=True)
            tip.wait_for()
            page.keyboard.press("Escape")
            tip.wait_for(state="hidden")
            result.update({"native":121,"pairedArrows":True,"menuKeyboard":True,"tooltip":True})
        button.press("Enter")
        menu.get_by_text("编辑项目",exact=True).wait_for()
        page.keyboard.press("Escape")
        menu.wait_for(state="hidden")
        tree.locator('.sb-project-actions[aria-haspopup="menu"]').press("Enter")
        menu.get_by_text("合并到主工作区",exact=True).wait_for()
        page.wait_for_timeout(380)
        page.screenshot(path=str(out/"sidebar.png"))
        page.keyboard.press("Escape")
        menu.wait_for(state="hidden")
        if rows:
            pinned=page.locator(".sb-session").filter(has_text="记录 120-20").first
            pin=pinned.locator('.sb-slot-pin[aria-pressed="true"]')
            pin.focus()
            page.wait_for_timeout(300)
            assert float(pinned.locator(".sb-slot-proj").evaluate("e=>getComputedStyle(e).opacity"))==0
            running=page.locator(".sb-session").filter(has_text="记录 001-20").first
            assert running.locator(".sb-session-pulse.on").count()==1
            assert running.locator(".sb-session-wf.is-running").count()==1
            assert running.locator(".sb-slot-pin").count()==0
            disabled=running.locator(".sb-session-archive")
            assert disabled.get_attribute("aria-disabled")=="true"
            disabled.evaluate("e=>e.click()")
            assert running.locator(".sb-session-more").get_attribute("aria-expanded")=="false"
            waiting=page.locator(".sb-session").filter(has_text="记录 001-19").first
            assert waiting.locator(".st-waiting").count()==1
            waiting.hover()
            assert waiting.locator(".sb-slot-pin").count()==0
            task=page.locator(".sb-session").filter(has_text="记录 001-18").first
            assert task.locator(".sb-session-wf.is-draft").count()==1
            task.locator(".sb-session-title").press("Shift+F10")
            menu.locator('[role="menuitem"]').first.click()
            control=page.locator(".sb-session input").first
            control.fill("编辑中的记录")
            control.dispatch_event("keydown",{"key":"Enter","isComposing":True,"keyCode":229})
            assert control.input_value()=="编辑中的记录"
            control.press("Escape")
            task.locator(".sb-session-title").wait_for()
            assert task.get_attribute("data-renderer")=="vue"
            result.update({"nativeSessions":61,"busy":True,"wait":True,"draft":True,"ime":True,"pinned":True})
        row=page.locator(".sb-project-children .sb-session").nth(2 if rows else 0)
        row.hover()
        row.locator(".sb-slot-pin.is-armed").wait_for()
        row.locator(".sb-session-more").click()
        menu.wait_for()
        page.keyboard.press("Escape")
        menu.wait_for(state="hidden")
        if rows:
            page.locator(".sb-archived-toggle").click()
            archived=page.locator('.sb-archived-row[data-renderer="vue"]')
            archived.wait_for()
            assert archived.get_by_text("已封存的任务",exact=True).count()==1
            assert archived.locator(".ic-rotate-ccw").count()==1
            assert archived.locator(".sb-session-more").count()==0
            page.wait_for_timeout(350)
            page.screenshot(path=str(out/"sidebar-archive.png"))
            result["archive"]=True
        result.update({"errors":errors,"unexpected":unexpected,"projects":len(projects),"sessions":len(sessions),"keyboard":True})
        browser.close()
    (out/"sidebar.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
    assert not errors and not unexpected and not result["still"],result

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--native",action="store_true")
    parser.add_argument("--profile",action="store_true")
    parser.add_argument("--rows",action="store_true")
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve(),args.native,args.profile,args.rows)
