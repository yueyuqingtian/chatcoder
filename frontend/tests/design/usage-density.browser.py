"""长时间轴日值可恢复、均线有口径、不改定位或查询。载荷为确定性合成数据。"""
from datetime import date,timedelta
from pathlib import Path
import json,math,runpy,sys

before="--before" in sys.argv
if before:sys.argv.remove("--before")
picker="--picker" in sys.argv
if picker:sys.argv.remove("--picker")
strict_resume="--strict-resume" in sys.argv
if strict_resume:sys.argv.remove("--strict-resume")
base=Path(__file__).resolve().parents[1]
db=runpy.run_path(str(base/"message-cards"/"card_fixture.py"))
usage=runpy.run_path(str(base/"usage.browser.py"))
end=date(2026,12,16)
def fixture(n):
    data=usage["stats"](7)
    rows=data["by_model"][:6]
    first=end-timedelta(days=n-1)
    days=[(first+timedelta(days=i)).isoformat() for i in range(n)]
    daily=[];split=[];values=[[] for _ in rows]
    for i,day in enumerate(days):
        for j,row in enumerate(rows):
            # 稳定的周内波动、季节峰谷、间歇性停用日与单日尖峰。
            cycle=1+.2*math.sin(i/47+j)+.35*math.cos(i/219+j*.7)
            busy=.75+((i*27+j*13)%73)/100
            v=30*max(0,round((680-82*j)*cycle*busy)) if (i+j*7)%49 else 0
            if i==n-1 and j==0:v+=90000
            values[j].append(v)
            split.append(dict(date=day,key=row["key"],tokens=v))
        daily.append(dict(date=day,tokens=sum(group[-1] for group in values),calls=len(rows)))
    for row,group in zip(rows,values):
        total=sum(group)
        row.update(total=total,prompt=total*2//3,completion=total//3,cached=total//5,calls=n)
    stats={key:sum(row[key] for row in rows) for key in ("prompt","completion","cached","total","calls","reasoning")}
    data.update(daily=daily,daily_by_model=split,daily_all=daily[-371:],by_model=rows,
        total=stats,range=dict(start=days[0],end=days[-1]),peak_tokens=max(p["tokens"] for p in daily))
    return data,values

def verify_chart(values,length):
    # 全量比对：坐标系允许 0.01 像素的几何字符串舍入，不允许替换日期或丢弃尖峰。
    return plot.evaluate("""(e,args)=>{
      const {values,length}=args;
      const rows=values.map(list=>list.map((_,k)=>{
        const row=list.slice(Math.max(0,k+1-length),k+1);
        return row.reduce((s,v)=>s+v,0)/row.length;
      }));
      const peak=Math.max(1,...rows.map(g=>Math.max(0,...g)));
      let maxError=0,bytes=0,travel=0,points=0;
      const lines=e.querySelectorAll('polyline');
      for(const [j,line] of [...lines].entries()){
        bytes+=line.getAttribute("points").length;
        let prior;
        for(let i=0;i<line.points.numberOfItems;i++){
          const p=line.points.getItem(i);
          if(i)travel+=Math.abs(p.y-prior);
          prior=p.y;
          maxError=Math.max(maxError,Math.abs(p.x-660*(i+.5)/rows[j].length),
            Math.abs(p.y-(174-166*rows[j][i]/peak)));
          points++;
        }
      }
      return {bytes,travel:Math.round(travel),points,maxError,groups:lines.length,
        period:e.getAttribute('data-curve-days'),label:e.getAttribute('aria-label')};
    }""",dict(values=values,length=length))

calls=0
ranges=[]
def extra(path,args):
    global calls
    if path.startswith("/api/usage/"):
        if "view" in args:return usage["stats"](7)
        if picker:
            if "start" not in args:return usage["stats"](1)
            ranges.append((args.get("start",[""])[0],args.get("end",[""])[0]))
        calls+=1
        return stats
stats,values=fixture(90)
with db["cards"]([db["msg"](1,"text","用量区间","user"),db["msg"](2,"text","已整理。")],extra) as ctx:
    p=ctx.page
    report={}
    for n,language,period in ((90,"zh",1),(91,"zh",7),(3653,"zh",30),(3653,"en",30)):
        key=f"{language}-{n}"
        item=report[key]={}
        stats,values=fixture(n)
        p.set_viewport_size(dict(width=1360,height=920))
        p.evaluate("""language=>{
          localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language}));
          localStorage.setItem('chatcoder.theme',language==='en'?'dark':'light');
        }""",language)
        p.reload(timeout=90000)
        p.locator(".sb-session-title").first.click()
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        start=calls
        p.locator('.wb-settings button[data-page="usage"]').click()
        plot=p.locator(".ua-trend")
        plot.wait_for()
        if picker:
            # 从真实设置面板切换到自定义日期，两次文本输入组合成一次请求。
            p.locator(".wb-usage .ua-period").click()
            p.locator(".n-base-select-option:visible").last.click()
            fields=p.locator(".wb-usage .n-date-picker input")
            first,last=stats["range"]["start"],stats["range"]["end"]
            fields.first.fill(first)
            assert calls==start
            fields.last.fill(last)
            p.keyboard.press("Escape")
            plot.wait_for()
            assert ranges[start:]==[(first,last)],ranges
            assert fields.first.input_value()==first and fields.last.input_value()==last
            item["range"]=[first,last]
            print(key,"calendar",item["range"],flush=True)
        plot.evaluate("e=>e.scrollIntoView({block:'center'})")
        p.mouse.move(1,1)
        chosen=1 if before else period
        initial=item["initial"]=verify_chart(values,chosen)
        print(key,"initial",initial,flush=True)
        assert initial["groups"]==6 and initial["points"]==6*n and initial["maxError"]<.006
        p.screenshot(path=str(ctx.out/(key+"-start.png")))
        if before:continue
        control=p.locator(".ua-curve-switch")
        assert initial["period"]==str(period)
        if period==1:
            assert control.count()==0
            continue
        raw_label="原始日线" if language=="zh" else "Daily values"
        mean_label=f"{period} 日均线" if language=="zh" else f"{period}-day average"
        raw=control.get_by_role("button",name=raw_label,exact=True)
        mean=control.get_by_role("button",name=mean_label,exact=True)
        assert mean.get_attribute("aria-pressed")=="true" and mean_label in initial["label"]
        legend=p.locator(".ua-main .ua-legend").first
        legend.locator("button").first.click()
        expected=stats["daily"][-1]["tokens"]
        expected_mean=round(sum(row["tokens"] for row in stats["daily"][-period:])/period)
        for width in (1360,640,390,320,1360):
            p.set_viewport_size(dict(width=width,height=920))
            p.wait_for_timeout(180)
            p.mouse.move(1,1)
            control.evaluate("e=>e.scrollIntoView({block:'center'})")
            ok=control.evaluate("""e=>{
              const hit=b=>{const r=b.getBoundingClientRect();
                return r.height>=24&&b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
              return [...e.querySelectorAll('button')].every(hit)&&e.scrollWidth<=e.clientWidth+1&&
                document.documentElement.scrollWidth<=innerWidth+1&&e.closest('.wb-usage').scrollWidth<=e.closest('.wb-usage').clientWidth+1;
            }""")
            assert ok,(width,key)
            plot.evaluate("e=>e.scrollIntoView({block:'center'})")
            plot.focus()
            p.keyboard.press("End")
            p.wait_for_timeout(120)
            details=p.locator(".ua-readout").inner_text()
            assert "2026-12-16" in details and f"{expected:,}" in details and f"{expected_mean:,}" in details,(key,width,details)
            assert (f"{period} 天均值" if language=="zh" else f"{period}-day avg.") in details
            assert ("当日 " if language=="zh" else "Day total ") in details
            assert f"{values[0][-1]:,}" in legend.locator("button").first.inner_text()
            assert plot.get_attribute("data-curve-days")==str(period)
            item[str(width)]=details
            if width in (1360,320):p.screenshot(path=str(ctx.out/(key+"-"+str(width)+".png")))
        # 查询一个不是首尾的日期，再切换口径。返回曲线时不应把用户退回第一天。
        p.keyboard.press("ArrowLeft")
        focus_day=stats["daily"][-2]["date"]
        assert focus_day in p.locator(".ua-readout").inner_text()
        raw.focus()
        p.keyboard.press("Space")
        exact=item["raw"]=verify_chart(values,1)
        print(key,"daily",exact,flush=True)
        assert exact["period"]=="1" and exact["points"]==6*n and exact["maxError"]<.006
        assert initial["travel"]<exact["travel"] and raw.get_attribute("aria-pressed")=="true"
        assert legend.locator("button").first.get_attribute("aria-pressed")=="true"
        plot.focus()
        item["returnToDaily"]=p.locator(".ua-readout").inner_text().split(" · ")[0]
        p.keyboard.press("End")
        final=p.locator(".ua-readout").inner_text()
        assert f"{expected:,}" in final and "天均值" not in final and "avg." not in final
        mean.click()
        assert plot.get_attribute("data-curve-days")==str(period) and calls==start+1
        plot.focus()
        item["returnToAverage"]=p.locator(".ua-readout").inner_text().split(" · ")[0]
        item["resumed"]=item["returnToDaily"]==focus_day and item["returnToAverage"]==stats["daily"][-1]["date"]
        print(key,"resume",item["returnToDaily"],item["returnToAverage"],item["resumed"],flush=True)
        if strict_resume:assert item["resumed"],item
        p.keyboard.press("Home")
        p.keyboard.press("ArrowRight")
        first_days=p.locator(".ua-readout").inner_text()
        assert ("2 天均值" if language=="zh" else "2-day avg.") in first_days
        assert f"{sum(row['tokens'] for row in stats['daily'][:2])//2:,}" in first_days
        (ctx.out/"density.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
    (ctx.out/"density.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
