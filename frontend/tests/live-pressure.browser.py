"""同包 ABBA：真实 StreamingTail，150 次增量/秒，三路同时挂载。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json,re
from playwright.sync_api import sync_playwright

RUN=r"""async ([compatibility,extended])=>{
  const target=document.querySelector('[data-bucket="main"]');
  const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
  const body=()=>target.querySelector('.md-body-stream')?.textContent??"";
  const part="段落".repeat(extended ? 20 : 1);
  const total=630, targetText=part.repeat(total);
  const percentile=(values,q)=>values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*q)-1];
  const long=[],durations=[],lags=[],inputTimes=[];
  const observer=new PerformanceObserver(list=>long.push(...list.getEntries().map(item=>item.duration)));
  observer.observe({entryTypes:['longtask']});
  await document.fonts.ready;
  for(let i=0;i<20;i++)await frame();
  let last=await frame(),start=last,firstNode=null,retained=true,crash=0,peak=0;
  let arrived=0,delivered=0,lastChars=0;
  function sample(now){
    const value=body();
    if(!targetText.startsWith(value))crash++;
    // 动画按码点推进，允许显示双字增量的首字；以两字实际全部可见为交付时点。
    const count=Math.floor(value.length/part.length);
    if(value.length<lastChars)crash++;
    lastChars=value.length;
    while(delivered<count)lags.push(now-inputTimes[delivered++]);
    peak=Math.max(peak,arrived-count);
    const el=target.querySelector(".md-p");
    if(firstNode && firstNode!==el)retained=false;
    if(el)firstNode=el;
  }
  while(arrived<total){
    const now=await frame();
    durations.push(now-last);last=now;
    sample(now);
    while(arrived<total && now>=start+1000*(arrived+1)/150){
      inputTimes.push(now);
      window.issueFrame({body:part.repeat(++arrived),child:"单桶文字",side:"另一会话"});
    }
  }
  while(delivered<total && last-start<5800){
    last=await frame();
    sample(last);
  }
  observer.disconnect();
  return {compatibility,arrived,delivered,retained:retained&&!!firstNode,peak,crash,source:targetText.length,
    finished:body()===targetText,p95:percentile(durations,.95),p99:percentile(durations,.99),
    lagP95:percentile(lags,.95),lagMax:Math.max(...lags),longTasks:long.length,longFrames:durations.filter(x=>x>50).length,
    fps:durations.length*1000/durations.reduce((a,b)=>a+b,0),frames:durations.length,elapsed:last-start};
}"""

def run(dist,out,extended=False):
    out.mkdir(exist_ok=True,parents=True)
    errors,runs=[],[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        def route(req):
            url=urlsplit(req.request.url)
            path=(dist/unquote(url.path.lstrip("/"))).resolve()
            if url.hostname!="local.ui" or not path.is_file() or not path.is_relative_to(dist):
                errors.append("非测试资源")
                return req.abort()
            req.fulfill(path=path)
        for compatibility in (True,False,False,True):
            page=browser.new_page(viewport={"width":720,"height":790},service_workers="block")
            page.route(re.compile(r"^https?://"),route)
            page.route_web_socket(re.compile(r"^wss?://"),lambda ws:errors.append("意外连接"))
            page.on("pageerror",lambda e:errors.append(str(e)[:160]))
            page.goto("https://local.ui/performance.html?live=1"+("&legacy=1" if compatibility else ""),timeout=90000)
            page.wait_for_function("typeof window.issueFrame==='function'")
            page.wait_for_function("document.querySelectorAll('.streaming-tail').length===3")
            trace=page.context.new_cdp_session(page)
            trace.send("Performance.enable")
            def metrics():
                return {m["name"]:m["value"] for m in trace.send("Performance.getMetrics")["metrics"]}
            before=metrics()
            report=page.evaluate(RUN,[compatibility,extended])
            after=metrics()
            for key in ("LayoutCount","RecalcStyleCount","ScriptDuration","TaskDuration","LayoutDuration","RecalcStyleDuration"):
                report[key]=round((after[key]-before[key])*(1000 if key.endswith("Duration") else 1),3)
            trace.detach()
            runs.append(report)
            print(report,flush=True)
            page.close()
        browser.close()
    name="live-pressure-long.json" if extended else "live-pressure.json"
    (out/name).write_text(json.dumps({"runs":runs,"errors":errors},indent=2),encoding="utf8")
    assert not errors
    assert all(r["finished"] and not r["crash"] and r["delivered"]==630 for r in runs)
    assert all(r["retained"] for r in runs if not (extended and r["compatibility"]))

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--long", action="store_true", help="25,200 字无标记单段，兼容入口保留原切换点")
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve(),args.long)
