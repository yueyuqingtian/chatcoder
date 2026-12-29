"""大区间用量曲线：切换读数不能重复生成全量折线或刻度；原型探针只活在隔离测试页。"""
from datetime import date,timedelta
from pathlib import Path
import json,runpy,sys

before="--before" in sys.argv
if before:sys.argv.remove("--before")
base=Path(__file__).parents[1]
db=runpy.run_path(str(base/"message-cards"/"card_fixture.py"))
usage=runpy.run_path(str(base/"usage.browser.py"))
days=3653
stats=usage["stats"](7)
rows=stats["by_model"][:6]
dates=[(date(2016,12,16)+timedelta(days=i)).isoformat() for i in range(days)]
stats["daily"]=[]
stats["daily_by_model"]=[]
for i,day in enumerate(dates):
    values=[100*((i*29+model*7)%103+1) for model in range(len(rows))]
    stats["daily"].append(dict(date=day,tokens=sum(values),calls=len(rows)))
    stats["daily_by_model"].extend(dict(date=day,key=row["key"],tokens=value) for row,value in zip(rows,values))
for i,row in enumerate(rows):
    row.update(total=sum(p["tokens"] for p in stats["daily_by_model"] if p["key"]==row["key"]),calls=days)
stats["total"].update(total=sum(row["total"] for row in rows),calls=len(rows)*days)
stats.update(by_model=rows,range={"start":dates[0],"end":dates[-1]},daily_all=stats["daily"][-371:])
fetches=0
def extra(path,params):
    global fetches
    if path.startswith("/api/usage/"):
        if "view" in params:return usage["stats"](7)
        fetches+=1
        return stats
bench="""async (e,length)=>{
 const view=e.closest('.wb-usage'),metrics=view.querySelector('.ua-metrics'),info=view.querySelector('.ua-readout');
 const map=Array.prototype.map,filter=Array.prototype.filter,obs=[];
 let remapped=0,refiltered=0;
 const long=new PerformanceObserver(list=>obs.push(...list.getEntries().map(l=>l.duration)));
 e.focus();
 const frame=()=>new Promise(f=>requestAnimationFrame(f));
 const press=key=>e.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
 press('Home');
 await frame();
 const values=[],samples=[],vue=[],dispatch=[],layout=[];
 const labels=[info.firstElementChild,...e.parentElement.querySelectorAll('.ua-legend strong > span')];
 const texts=labels.map(n=>n.firstChild);
 let childChanges=0;
 const updates=new MutationObserver(changes=>childChanges+=changes.length);
 for(const label of labels)updates.observe(label,{childList:true});
 long.observe({entryTypes:['longtask']});
 try {
   Array.prototype.map=function(...args){
     if(this.length===length&&typeof this[0]==='number')remapped++;
     return Reflect.apply(map,this,args);
   };
   Array.prototype.filter=function(...args){
     if(this.length===length&&typeof this[0]==='string')refiltered++;
     return Reflect.apply(filter,this,args);
   };
   for(let i=0;i<90;i++){
     await frame();
     const at=performance.now();
     press('ArrowRight');
     const sent=performance.now();
     await Promise.resolve();
     const patched=performance.now();
     values.push(info.innerText.slice(0,10));
     const read=performance.now();
     samples.push(read-at);
     dispatch.push(sent-at);vue.push(patched-sent);layout.push(read-patched);
   }
 }finally{
   Array.prototype.map=map;
   Array.prototype.filter=filter;
   childChanges+=updates.takeRecords().length;
   updates.disconnect();
   long.disconnect();
 }
 press('End');
 await frame();
 samples.sort((a,b)=>a-b);
 const mean=list=>Math.round(list.reduce((s,x)=>s+x,0)/list.length*100)/100;
 return {count:length,groups:e.querySelectorAll('polyline').length,steps:new Set(values).size,first:values[0],last:info.innerText.slice(0,10),
   dispatch:mean(dispatch),patch:mean(vue),layout:mean(layout),
   childChanges,reused:labels.filter((n,i)=>n.firstChild===texts[i]).length,
   pointMaps:remapped,axisFilters:refiltered,p50:samples[45],p95:samples[85],max:samples.at(-1),long:obs,
   metrics:view.querySelector('.ua-metrics')===metrics};
}"""
with db["cards"]([db["msg"](1,"text","合成曲线","user"),db["msg"](2,"text","完成。")],extra) as ctx:
    p=ctx.page
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    p.locator('.wb-settings button[data-page="usage"]').click()
    plot=p.locator(".wb-usage .ua-trend")
    plot.wait_for(timeout=30000)
    p.mouse.move(1,1)
    plot.evaluate("e=>e.scrollIntoView({block:'center'})")
    result=plot.evaluate(bench,days)
    result["queries"]=fetches
    print(result,flush=True)
    (ctx.out/"cursor.json").write_text(json.dumps(result,indent=2),encoding="utf8")
    p.screenshot(path=str(ctx.out/"end.png"))
    assert result["groups"]==6 and result["steps"]==90 and result["first"]==dates[1] and result["last"]==dates[-1]
    assert result["metrics"] and fetches==1
    if not before:
        assert result["pointMaps"]==result["axisFilters"]==result["childChanges"]==0 and result["reused"]==7
