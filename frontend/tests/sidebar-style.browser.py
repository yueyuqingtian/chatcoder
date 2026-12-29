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

def run(dist,out,expected,profile):
    out.mkdir(exist_ok=True,parents=True)
    errors,unexpected=[],[]
    projects=[{"id":i,"name":"工作区 %03d"%i,"path":"D:/sample/%03d"%i,"archived":False,
        "rules_docs":None,"auto_scan_rules":False,"pinned":False} for i in range(1,121)]
    sessions=[dict(sample,id=(i-1)*20+j,project_id=i,title="记录 %03d-%02d"%(i,j)) for i in range(1,121) for j in range(1,21)]
    projects.append(dict(projects[0],id=221,name="独立副本",path="D:/sample/221",is_worktree=True,
        parent_project_id=1,worktree_branch="qa-branch"))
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
        reports=[]
        for key in ["base","manual-pin","manual-archive","manual-other","no-pin","no-has","no-armed"]:
            if key.startswith("no-"):
                selector={"no-pin":":has(.sb-slot-pin.is-armed","no-has":":has(","no-armed":"is-armed"}[key]
                removed=page.evaluate("""pat=>{
                    let removed=0;
                    function scan(sheet){
                      for(let i=sheet.cssRules.length-1;i>=0;i--){
                        const rule=sheet.cssRules[i];
                        if(rule.selectorText?.includes(pat)){sheet.deleteRule(i);removed++;}
                        else if(rule.cssRules)scan(rule);
                      }
                    }
                    for(let sheet of document.styleSheets)scan(sheet);
                    return removed;
                }""",selector)
                page.wait_for_timeout(300)
                print("disable matching selectors",selector,removed,flush=True)
            code=PRESSURE.replace("i<101","i<21")
            if key.startswith("manual"):
                sel=".sb-slot-pin" if key=="manual-pin" else ".sb-session-archive"
                classname="is-armed" if key!="manual-other" else "qa-noop"
                code=code[:code.index('    if(prior)prior.dispatchEvent')] + f"""
    if(prior)prior.querySelector('{sel}').classList.remove('{classname}');
    next.querySelector('{sel}').classList.add('{classname}');
    prior=next;
  }}
  prior.querySelector('{sel}').classList.remove('{classname}');
  await wait();await wait();
}}"""
            before=measure()
            page.evaluate(code)
            after=measure()
            result={"mode":key}
            for field in ("LayoutCount","RecalcStyleCount","TaskDuration","ScriptDuration","LayoutDuration","RecalcStyleDuration"):
                result[field]=round((after[field]-before[field])*(1000 if field.endswith("Duration") else 1),3)
            reports.append(result)
            print(result,flush=True)
        trace.detach()
        browser.close()
        (out/"styles.json").write_text(json.dumps(reports,indent=2),encoding="utf8")

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve(),False,False)
