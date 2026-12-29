"""隔离测量同一读数的替换和复用。追踪文本变动是否触发外围容器样式/布局失效。"""
from pathlib import Path
import json,runpy,sys
from collections import Counter
before="--before" in sys.argv
if before:sys.argv.remove("--before")
chat="--chat" in sys.argv
if chat:sys.argv.remove("--chat")
base=Path(__file__).parents[1]
db=runpy.run_path(str(base/"message-cards"/"card_fixture.py"))
usage=runpy.run_path(str(base/"usage.browser.py"))
def extra(path,params):
    if path.startswith("/api/usage/"):
        return usage["stats"](7)
sample="""async e=>{
 const frame=()=>new Promise(f=>requestAnimationFrame(f));
 const label=e=>e.nodeName+"."+(e.getAttribute?.("class")||"").slice(0,42);
 const flush=()=>e.offsetWidth;
 const old=e.textContent;
 const results={};
 for(const mode of ["node","content","direct","delayed"]){
   const timed=[],logs=[];
   await frame();
   for(let i=0;i<7;i++){
     await frame();
     const records=[];
     const observer=new MutationObserver(items=>records.push(...items));
     if(!i)observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true});
     const at=performance.now();
     const text="2026-12-1"+i+" · 总计 33,00"+i+" token";
     if(mode==="node")e.firstChild.nodeValue=text;else e.textContent=text;
     if(mode==="direct")flush();
     await Promise.resolve();
     if(mode==="delayed")await Promise.resolve();
     flush();
     timed.push(performance.now()-at);
     if(!i){
       observer.disconnect();
       for(const r of records)logs.push(label(r.target)+":"+r.type+":"+(r.attributeName||""));
     }
   }
   results[mode]={median:timed.sort((a,b)=>a-b)[3],logs:logs.slice(0,20)};
 }
 e.textContent=old;
 return results;
}"""
with db["cards"]([db["msg"](1,"text","读数","user"),db["msg"](2,"text","完成。")],extra) as ctx:
    p=ctx.page
    if chat:
        span=p.locator(".chat-panel .message-flow").get_by_text("完成。",exact=True).first
    else:
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        p.locator('.wb-settings button[data-page="usage"]').click()
        span=p.locator(".ua-readout>span")
    span.wait_for()
    assert span.evaluate("e=>e.childNodes.length===1&&e.firstChild.nodeType===3")
    p.mouse.move(0,0)
    p.wait_for_timeout(380)
    client=p.context.new_cdp_session(p)
    events=[]
    stream=[]
    client.on("Tracing.dataCollected",lambda out:events.extend(out["value"]))
    client.on("Tracing.tracingComplete",lambda out:stream.append(True))
    client.send("Tracing.start",dict(categories="devtools.timeline,disabled-by-default-devtools.timeline.invalidationTracking",transferMode="ReportEvents"))
    result=span.evaluate(sample)
    print(result,flush=True)
    client.send("Tracing.end")
    for _ in range(12):
        if stream:break
        p.wait_for_timeout(120)
    client.detach()
    counts=Counter()
    fields={}
    for event in events:
        name=event["name"]
        if "Invalidation" not in name and name not in ("UpdateLayoutTree","Layout"):continue
        row=event.get("args",{}).get("data",{})
        key=name+" "+str(row.get("reason",""))+" "+str(row.get("nodeName",""))[:50]
        counts[key]+=1
        if key not in fields:fields[key]=row
    print("events",len(events),"patterns",counts.most_common(12),flush=True)
    (ctx.out/"summary.json").write_text(json.dumps(dict(samples=result,counts=counts,examples=fields),ensure_ascii=False,indent=2),encoding="utf8")
    # 不用毫秒硬阈值误判繁忙设备；直接拦截壳作用域 :has 的结构失效。
    invalid=sum(v for k,v in counts.items() if k.startswith("ScheduleStyleInvalidationTracking")
                and "app-shell" in k and fields[k].get("changedPseudo")=="has")
    print("root invalidations",invalid,flush=True)
    assert stream and any(k.startswith("LayoutInvalidationTracking") for k in counts)
    if not before:assert invalid==0,fields
