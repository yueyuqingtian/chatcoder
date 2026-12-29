"""固定末尾十余轮反复回翻重挂载，CDP 只测手势窗口；不访问真实服务。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit,unquote
import runpy,re,json
from playwright.sync_api import sync_playwright,expect

base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
def sample(browser,dist,out):
    errors,blocked=[],[]
    turns,rows=base["catalog"][30]
    sections=60 if args.dense else 15
    for i,row in enumerate(rows[1::2],1):
        body="".join(
            f"#### 小节 {k}\n\n检查 **函数 {k}** 的输入与输出；"+chr(96)+f"item_{k}"+chr(96)+
            " 仅在当前轮有效。可查看 [本地说明](guide.md)。\n\n"
            for k in range(sections))
        row["content"]["text"]=f"本轮 {i} 的核查摘要\n\n"+body+f"**轮次 {i} 结束**"
    def route(r):
        url=urlsplit(r.request.url)
        if r.request.method!="GET" or url.hostname!="local.ui":
            blocked.append(url.path)
            return r.abort()
        if url.path.startswith("/api/"): return r.fulfill(json=base["fixture"](url.path))
        file=(dist/unquote(url.path.lstrip("/"))).resolve()
        if file.is_relative_to(dist) and file.is_file():return r.fulfill(path=file)
        r.abort()
    page=browser.new_page(viewport={"width":1260,"height":760},service_workers="block")
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),lambda s:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:100]))
    page.set_default_timeout(6000)
    cdp=page.context.new_cdp_session(page)
    cdp.send("Performance.enable")
    def metrics():
        return {m["name"]:m["value"] for m in cdp.send("Performance.getMetrics")["metrics"]}
    try:
        page.goto("https://local.ui/index.html")
        page.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.click()
        flow=page.locator(".ntr-flow")
        expect(flow).to_contain_text("轮次 50 结束")
        editor=page.locator(".native-composer textarea")
        editor.fill("未提交草稿")
        page.evaluate("async()=>await document.fonts.ready")
        page.wait_for_timeout(600)
        start=metrics()
        result=flow.evaluate("""async (flow,sections)=>{
          const jump=sections===60?880:242;
          const frames=[],seen=new Set(),visits=[],rounds=[],bad=[],mountedOnce=new WeakSet();
          const frame=()=>new Promise(ok=>requestAnimationFrame(ok));
          const pane=flow.getBoundingClientRect();
          let prev=await frame(),blank=0,mounted=0;
          const collect=()=>{
            const nodes=[...flow.querySelectorAll('.ntr-window-row')];
            const first=nodes[0]?.getBoundingClientRect(),last=nodes.at(-1)?.getBoundingClientRect();
            if(!first||last.bottom<pane.top||first.top>pane.bottom)blank++;
            mounted=Math.max(mounted,nodes.length);
            for(const el of nodes){
              const i=Number(el.dataset.index);
              seen.add(i);
              if(!mountedOnce.has(el)){
                mountedOnce.add(el);
                visits.push(i);
                if(el.querySelectorAll('h4').length!==sections||
                    el.querySelectorAll('.ntr-link').length!==sections||
                    !el.innerText.includes('轮次 '+(i+1)+' 结束'))bad.push(i);
              }
            }
          };
          for(let pass=0;pass<3;pass++){
            let count=0;
            for(const delta of [-jump,jump]){
              flow.dispatchEvent(new WheelEvent('wheel',{deltaY:delta}));
              for(let step=0;step<58;step++){
                flow.scrollTop+=delta;
                const now=await frame();
                frames.push(now-prev);
                prev=now;
                count++;
                if(step%3===0)collect();
              }
            }
            rounds.push({count,seen:seen.size,visits:visits.length});
          }
          await frame();await frame();collect();
          const ordered=[...frames].sort((a,b)=>a-b);
          const pt=q=>Number(ordered[Math.floor(q*(ordered.length-1))].toFixed(1));
          return {frames:frames.length,elapsed:Math.round(frames.reduce((a,x)=>a+x,0)),
            p95:pt(.95),p99:pt(.99),max:pt(1),slow:frames.filter(v=>v>32).length,
            unique:seen.size,visits:visits.length,rounds,maxRows:mounted,blank,bad,
            overflow:flow.scrollWidth-flow.clientWidth};
        }""",sections)
        result["sections"]=sections
        stop=metrics()
        for key in ("TaskDuration","LayoutDuration","ScriptDuration","RecalcStyleDuration"):
            result[key]=round((stop[key]-start[key])*1000,1)
        result.update(errors=errors,blocked=blocked,focus=editor.evaluate("e=>e===document.activeElement"),
                      preserved=editor.input_value()=="未提交草稿")
        print(result,flush=True)
        assert not errors and not blocked and result["focus"] and result["preserved"]
        assert result["unique"]>=9 and result["visits"]>=result["unique"]*2
        assert result["maxRows"]<=24 and not result["bad"] and not result["blank"] and result["overflow"]<=1
        return result
    finally:
        page.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--dense",action="store_true")
    args=p.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:
            result=sample(browser,args.dist.resolve(),args.out)
            (args.out/("native-history-dense.json" if args.dense else "native-history-pressure.json")).write_text(json.dumps(result,indent=2),encoding="utf8")
        finally:
            browser.close()
