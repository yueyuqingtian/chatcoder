"""plan-20261216-split-ink：用量视图键盘和分辨力。普通生产包、合成数据，不接真实账号。"""
from pathlib import Path
import json,runpy,sys

before="--before" in sys.argv
if before:sys.argv.remove("--before")
base=Path(__file__).parents[1]
db=runpy.run_path(str(base/"message-cards"/"card_fixture.py"))
usage=runpy.run_path(str(base/"usage.browser.py"))
stats=usage["stats"](7)
stats["by_model"][0]["display_name"]="BookReader-LongContext-2026-v1.6 · 青屿工作室"
stats["by_model"][1]["display_name"]="中文阅读"
stats["by_model"][2]["display_name"]="代码 / Code Agent"
stats["by_model"][3]["display_name"]="校对"
stats["by_model"][4]["display_name"]="边缘推理"
def extra(path,args):
    if path.startswith("/api/usage/"):return stats
contrast="""el=>{
 const c=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
 const px=()=>[...c.getImageData(0,0,1,1).data].slice(0,3);
 const lum=rgb=>rgb.map(k=>k/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4)
   .reduce((sum,val,i)=>sum+val*[.2126,.7152,.0722][i],0);
 const paint=color=>{c.fillStyle=color;c.fillRect(0,0,1,1)};
 const styles=[]; for(let a=el;a;a=a.parentElement)styles.push(getComputedStyle(a).backgroundColor);
 paint('white');for(const style of styles.reverse())paint(style);
 const bg=px(),B=lum(bg);
 const swatches=[...el.querySelectorAll('circle')].map(node=>{
   paint(getComputedStyle(node).stroke);
   const fg=px(),F=lum(fg);
   return {fg,ratio:Math.round((.05+Math.max(F,B))/(.05+Math.min(F,B))*100)/100};
 });
 return {bg,swatches,min:Math.min(...swatches.map(s=>s.ratio)),world:document.documentElement.dataset.world,
   theme:document.documentElement.dataset.theme};
}"""
probe="""v=>{
 const rect=e=>e.getBoundingClientRect();
 const chart=v.querySelector('.ua-trend');
 const info=v.querySelector('.ua-readout');
 const section=v.querySelector('.ua-distribution');
 const legend=section.querySelector('.ua-legend');
 const entries=[...v.querySelectorAll('.ua-legend button')];
 const clipped=entries.filter(e=>e.clientWidth<e.scrollWidth-1||e.clientHeight<e.scrollHeight-1).map(e=>e.innerText);
 const labels=[...v.querySelectorAll('.ua-axis span')].map(e=>[e.innerText,Math.round(rect(e).x)]);
 return {over:v.scrollWidth-v.clientWidth,clipped,legend:Math.round(rect(legend).width),labels,
   width:Math.round(rect(v).width),plot:Math.round(rect(chart).width),
   plotY:Math.round(rect(chart).y-rect(v).y),legendHeight:Math.round(rect(legend).height),
   info:Math.round(rect(info).height),gap:Math.round(rect(section).y-rect(chart).bottom),
   cut:Math.round(Math.max(rect(section).right-rect(v).right,-rect(section).left+rect(v).left,0)),
   readout:info.innerText.slice(0,60),rows:Math.max(...entries.map(e=>Math.round(rect(e).height))),
   compact:rect(legend).left<rect(section.querySelector('.ua-donut')).right};
}"""
with db["cards"]([db["msg"](1,"text","核对用量。","user"),db["msg"](2,"text","已提交。")],extra) as ctx:
    p=ctx.page
    p.evaluate("""localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language:'en'}))""")
    p.reload(timeout=90000)
    p.locator(".sb-session-title").first.click()
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    p.locator('.wb-settings button[data-page="usage"]').click()
    view=p.locator(".wb-usage")
    plot=view.locator(".ua-trend")
    donut=view.locator(".ua-donut")
    heat=view.locator(".ua-heat")
    legend=view.locator(".ua-legend").first
    donut.wait_for()
    rows={}
    def save(k,data):
        print(k,data,flush=True)
        rows[k]=data
        (ctx.out/"graphs.json").write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding="utf8")
    for theme in ("light","dark"):
        for world in ("graphite","forest","campfire","breeze","sakura","tide"):
            p.evaluate("a=>Object.assign(document.documentElement.dataset,a)",dict(theme=theme,world=world))
            p.wait_for_timeout(90)
            save(theme+"-"+world,donut.evaluate(contrast))
        donut.scroll_into_view_if_needed()
        p.screenshot(path=str(ctx.out/(theme+".png")))
    p.evaluate("()=>Object.assign(document.documentElement.dataset,{theme:'light',world:'graphite'})")
    for width in (1360,860,640,390,320):
        p.set_viewport_size(dict(width=width,height=900))
        p.wait_for_timeout(200)
        p.mouse.move(1,1)
        donut.evaluate("e=>e.scrollIntoView({block:'center'})")
        plot.evaluate("e=>e.blur()")
        off=view.evaluate(probe)
        p.screenshot(path=str(ctx.out/("legend-"+str(width)+".png")))
        plot.evaluate("e=>e.scrollIntoView({block:'center'})")
        plot.focus()
        p.keyboard.press("Home")
        start=view.evaluate(probe)
        p.keyboard.press("End")
        p.wait_for_timeout(180)
        on=view.evaluate(probe)
        p.screenshot(path=str(ctx.out/("chart-"+str(width)+".png")))
        off.update(jump=on["gap"]-off["gap"],value=on["readout"],
                   offset=max(abs(a["plotY"]-off["plotY"]) for a in (start,on)))
        save("width-"+str(width),off)
    first=legend.locator("button").first
    first.focus()
    p.keyboard.press("Space")
    plot.focus()
    p.keyboard.press("End")
    p.wait_for_timeout(300)
    state=plot.evaluate("""e=>[...e.querySelectorAll('g')].map(g=>getComputedStyle(g).opacity)""")
    save("selected",dict(pressed=first.get_attribute("aria-pressed"),groups=state))
    if not before:
        assert "6,000" in first.inner_text()
        assert "33,000" in view.locator(".ua-readout").inner_text()
        p.keyboard.press("Home")
        assert "6,000" not in first.inner_text()
        assert "2026-12-10" in view.locator(".ua-readout").inner_text()
        # 指针可临时悬停别处；移出后继续此前的键盘读数，且取消锁定回到全模型。
        plot.hover(position={"x":196,"y":48})
        assert "2026-12-10" not in view.locator(".ua-readout").inner_text()
        p.mouse.move(1,1)
        assert "2026-12-10" in view.locator(".ua-readout").inner_text()
        first.focus()
        p.keyboard.press("Enter")
        plot.focus()
        assert first.get_attribute("aria-pressed")=="false"
        cap=view.locator(".ua-distribution .ua-legend button").nth(1)
        cap.focus()
        p.keyboard.press("Space")
        donut.evaluate("e=>e.scrollIntoView({block:'center'})")
        plot.focus()
        assert cap.get_attribute("aria-pressed")=="true"
        assert donut.locator("circle").nth(1).get_attribute("stroke-width")=="13"
    p.mouse.move(1,1)
    heat.evaluate("e=>e.scrollIntoView({block:'center'})")
    heat.focus()
    p.keyboard.press("Home")
    heatbar=heat.locator("xpath=following-sibling::output")
    home=heatbar.inner_text()
    p.keyboard.press("ArrowRight")
    next_day=heatbar.inner_text()
    p.keyboard.press("End")
    end=heatbar.inner_text()
    save("heat",dict(home=home,next=next_day,end=end,active=heat.locator("[data-active]").count()))
    p.screenshot(path=str(ctx.out/"heat.png"))
    if not before:
        assert min(v["min"] for v in rows.values() if "min" in v)>=3
        for key,row in rows.items():
            if key.startswith("width-"):
                assert row["over"]<=1 and not row["clipped"] and row["cut"]<=1,(key,row)
                assert abs(row["jump"])<=1 and row["offset"]<=1,(key,row)
                if row["width"]<340:assert row["compact"]
        assert rows["selected"]["pressed"]=="true" and state[0]=="1" and float(state[1])<.5
        assert home!=end and home!=next_day and next_day!=end and rows["heat"]["active"]==1
