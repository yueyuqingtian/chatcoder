"""首页月份：真实编译包 + 隔离页面日期。只改变测试上下文，不修改系统日期或语言。"""
import json,runpy
from pathlib import Path
from datetime import datetime,timezone
from playwright.sync_api import expect

db=runpy.run_path(str(Path(__file__).resolve().parents[1]/"composer-menus"/"menu_fixture.py"))
axis="""host=>{
  const root=host.getBoundingClientRect();
  const labels=Array.from(host.querySelectorAll('span')).map(e=>{
    const b=e.getBoundingClientRect();
    return {key:e.dataset.month,label:e.textContent,x:b.x-root.x,right:b.right-root.x,visible:b.width>0};
  });
  const calendar=document.querySelector('.es-heat tbody');
  return {width:root.width,axis:host.dataset.axis,labels,scroll:host.scrollWidth-host.clientWidth,
    rows:calendar?.rows.length,columns:calendar?.rows[0]?.cells?.length,
    overflow:document.documentElement.scrollWidth-innerWidth,
    lang:document.documentElement.dataset.lang};
}"""

results={}
with db["open_shell"]() as c:
    page=c.page
    for year,month,date,lang in [(2026,12,16,"zh"),(2024,9,30,"zh"),(2025,2,1,"en"),(2026,1,1,"zh")]:
        page.clock.set_fixed_time(datetime(year,month,date,10,tzinfo=timezone.utc))
        page.emulate_media(reduced_motion="reduce",color_scheme="dark" if month<10 else "light")
        page.evaluate("""p=>localStorage.setItem('chatcoder.ui-prefs',JSON.stringify(p))""",
                      dict(language=lang,globalFontSize=18 if month<10 else 14))
        page.set_viewport_size(dict(width=1380,height=900))
        page.reload(timeout=90000)
        host=page.locator(".es-heat-months[data-axis]")
        expect(host).to_be_visible()
        expect(page.locator(".es-heat tbody")).to_be_visible()
        for w,h in [(1380,900),(960,640),(860,780),(718,720),(640,660),(510,710),(390,840)]:
            page.set_viewport_size(dict(width=w,height=h))
            page.wait_for_timeout(240)
            name=f"{year}-{month:02d}-{date:02d}-{w}"
            x=host.evaluate(axis)
            expected=[f"{k//12}-{k%12+1:02d}" for k in range(year*12+month-12,year*12+month)]
            assert [v["key"] for v in x["labels"]]==expected,(name,x)
            assert x["rows"]==7 and x["columns"]==53,x
            assert x["overflow"]<=1 and x["scroll"]<=1,(name,x)
            visible=[v for v in x["labels"] if v["visible"]]
            assert len(visible)==(3 if x["width"]<=310 else 6 if x["width"]<=510 else 12),(name,x)
            assert visible[-1]["key"]==expected[-1],(name,x)
            assert visible[0]["x"]>=-1 and visible[-1]["right"]<=x["width"]+1,(name,x)
            gap=min(v["x"]-p["right"] for p,v in zip(visible,visible[1:]))
            assert gap>=2,(name,gap,x)
            for v in visible:
                val=v["key"][-2:]
                assert v["label"]==(val if x["lang"]=="en" else str(int(val))+"月"),v
            results[name]=dict(**x,gap=gap)
            if w in (390,640,960,1380):page.screenshot(path=str(c.out/(name+".png")))
            print(name,"width",round(x["width"]),"ticks",len(visible),"gap",round(gap,1),flush=True)
            (c.out/"months.json").write_text(json.dumps(results,ensure_ascii=False),encoding="utf8")
