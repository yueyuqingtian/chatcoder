"""流式富文本分块的同构 A/B 测试。纯内存合成输入，禁用外部网络。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re
from playwright.sync_api import sync_playwright

PRESSURE=r"""async (ref) => {
  const area=document.querySelector("textarea");
  const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set;
  function put(value){
    setter.call(area,value);
    area.dispatchEvent(new InputEvent("input",{inputType:"insertText",bubbles:true}));
  }
  const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
  const mounted=()=>document.querySelector("article .md-body");
  put("**准备**");
  for(let i=0;i<160 && !mounted()?.querySelector(".md-strong");i++)await frame();
  await document.fonts.ready;
  const q=String.fromCharCode(96);
  const tokens=["## ","分析"," **","进展","**","：","只读","汇总","。"," ","*稳定*","。","\n",
    "- ","项目"," ",q,"demo",q," 队列","。","\n","- ","边界"," **","确认","**","。",
    "摘要","：","~~","旧版","~~"," 更新","。","  ","\n","按需","显示","。","\n\n"];
  const steps=Array.from({length:630},(_,i)=>tokens[i%tokens.length]);
  const target=steps.join("");
  const stamps=[],lag=[];
  let long=0;
  const perf=new PerformanceObserver(list=>{long+=list.getEntries().length;});
  perf.observe({entryTypes:["longtask"]});
  let index=0,previous=performance.now(),start=previous,live="",nativeFrames=0,peak=0,sticky=null,retained=true;
  while(index<steps.length){
    const now=await frame(),elapsed=now-start;
    stamps.push(Math.max(0,now-previous));previous=now;
    const before=index;
    while(index<steps.length && elapsed>=1000*(index+1)/150)live+=steps[index++];
    if(before===index)continue;
    put(live);
    const article=mounted();
    if(article){
      const delta=live.length-Number(article.dataset.renderedLength??0);
      lag.push(delta);peak=Math.max(peak,delta);
      if(article.dataset.textRenderer==="vue-rich")nativeFrames++;
      if(index>=75){
        const first=article.querySelector(".md-h2");
        if(sticky&&first!==sticky)retained=false;
        if(!sticky&&first)sticky=first;
      }
    }
  }
  for(let i=0;i<40 && mounted()?.dataset.renderedLength!==String(target.length);i++)await frame();
  const elapsed=performance.now()-start;
  perf.disconnect();
  const article=mounted(),text=new TextEncoder().encode(article.textContent);
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",text)),c=>c.toString(16).padStart(2,"0")).join("");
  const percentile=(values,q)=>values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*q)-1];
  return {ref,frames:stamps.length,nativeFrames,p95:percentile(stamps,.95),p99:percentile(stamps,.99),max:Math.max(...stamps),
    longFrames:stamps.filter(n=>n>50).length,long,lagP95:percentile(lag,.95),peak,elapsed,
    fps:1000*stamps.length/stamps.reduce((a,b)=>a+b,0),retained:retained&&!!sticky,
    history:article.dataset.renderedLength===String(target.length),source:target.length,bytes:text.length,digest};
}"""

def run(dist,out):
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
        for reference in (True,False,False,True):
            page=browser.new_page(viewport={"width":1210,"height":890},service_workers="block")
            page.route(re.compile(r"^https?://"),route)
            page.route_web_socket(re.compile(r"^wss?://"),lambda ws:errors.append("意外连接"))
            page.on("pageerror",lambda e:errors.append(str(e)[:160]))
            page.goto("https://local.ui/performance.html?formatted=1"+("&reference=1" if reference else ""),timeout=90000)
            page.get_by_role("textbox",name="测试输入").wait_for()
            trace=page.context.new_cdp_session(page)
            trace.send("Performance.enable")
            def metrics():
                return {m["name"]:m["value"] for m in trace.send("Performance.getMetrics")["metrics"]}
            before=metrics()
            row=page.evaluate(PRESSURE,reference)
            after=metrics()
            for key in ("LayoutCount","RecalcStyleCount","ScriptDuration","TaskDuration","LayoutDuration","RecalcStyleDuration"):
                row[key]=round((after[key]-before[key])*(1000 if key.endswith("Duration") else 1),3)
            trace.detach()
            runs.append(row)
            print(row,flush=True)
            page.close()
        browser.close()
    (out/"article-pressure.json").write_text(json.dumps({"errors":errors,"runs":runs},indent=2),encoding="utf8")
    assert not errors and all(r["retained"] and r["history"] for r in runs),runs
    assert all((r["nativeFrames"]==0) == r["ref"] for r in runs),runs
    assert len(set(r["digest"] for r in runs))==1,runs

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
