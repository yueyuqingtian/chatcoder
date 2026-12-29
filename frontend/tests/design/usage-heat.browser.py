"""用量热力切换。普通版 18px 中英，周期命中、焦点和日/周/年读数。"""
from datetime import date,timedelta
import json,runpy,sys
from pathlib import Path

before="--before" in sys.argv
if before:sys.argv.remove("--before")
base=Path(__file__).resolve().parents[1]
cards=runpy.run_path(str(base/"message-cards"/"card_fixture.py"))
usage=runpy.run_path(str(base/"usage.browser.py"))
data=usage["stats"](7)
fetches=0

def extra(path,args):
    global fetches
    if path.startswith("/api/usage/"):
        if "view" not in args:fetches+=1
        return data

scan="""node=>{
 const area=node.getBoundingClientRect();
 const buttons=[...node.querySelectorAll('button')];
 const rows=buttons.map(b=>{
    const r=b.getBoundingClientRect();
    const points=[[.5,.5],[.25,.5],[.75,.5]];
    return {width:Math.round(r.width),height:Math.round(r.height),
      hit:points.every(([x,y])=>b.contains(document.elementFromPoint(r.x+r.width*x,r.y+r.height*y))),
      cut:b.scrollWidth>b.clientWidth+1||b.scrollHeight>b.clientHeight+1,
      inside:r.left>=area.left-1&&r.right<=area.right+1};
 });
 return {rows,overflow:node.scrollWidth>node.clientWidth+1||document.documentElement.scrollWidth>innerWidth+1,
     name:node.getAttribute('aria-label'),role:node.getAttribute('role')};
}"""
with cards["cards"]([cards["msg"](1,"text","统计阅读用量。","user"),cards["msg"](2,"text","查看周期。")],extra) as c:
    p=c.page
    today=date.fromisoformat(p.evaluate("""()=>{
      const d=new Date();
      return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')
    }"""))
    weekday=(today.weekday()+1)%7
    count=365+weekday
    data["daily_all"]=[dict(date=(today-timedelta(days=i)).isoformat(),tokens=i+1) for i in range(count)]
    report={}
    for lang in ("zh","en"):
        p.set_viewport_size(dict(width=1390,height=930))
        p.evaluate("""language=>{
          localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language}));
          localStorage.setItem('chatcoder.theme',language==='en'?'dark':'light');
        }""",lang)
        p.reload(timeout=90000)
        p.locator(".sb-session-title").first.click()
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        start=fetches
        p.locator('.wb-settings button[data-page="usage"]').click()
        heat=p.locator(".wb-usage .ua-heat")
        heat.wait_for()
        block=heat.locator("xpath=..")
        controls=block.locator("header > div")
        buttons=controls.get_by_role("button")
        assert buttons.count()==3
        for width in (1390,960,640,390,320):
            key=f"{lang}-{width}"
            p.set_viewport_size(dict(width=width,height=800))
            p.wait_for_timeout(150)
            controls.evaluate("e=>e.scrollIntoView({block:'center'})")
            info=controls.evaluate(scan)
            print(key,info,flush=True)
            report[key]=info
            if not before:
                assert info["role"]=="group" and info["name"]==("热力图统计方式" if lang=="zh" else "Heatmap view")
                assert not info["overflow"] and all(r["width"]>=24 and r["height"]>=24 and r["hit"] and not r["cut"] and r["inside"] for r in info["rows"])
            for i,mode,total in ((1,"weekly",(weekday+1)*(weekday+2)//2),(2,"cum",count*(count+1)//2),(0,"daily",1)):
                button=buttons.nth(i)
                if width<=390:
                    button.focus()
                    p.keyboard.press("Space")
                else:button.click()
                assert button.get_attribute("aria-pressed")=="true"
                assert mode in heat.get_attribute("class").split()
                assert heat.locator("i").count()==(53 if mode=="weekly" else count)
                heat.focus()
                p.keyboard.press("End")
                readout=block.locator("output").inner_text()
                assert readout.endswith(" · "+f"{total:,} "+("Token" if lang=="zh" else "tokens")),(mode,readout,total)
                if i==1 and width in (1390,320):p.screenshot(path=str(c.out/(key+".png")))
            assert fetches==start+1
            (c.out/"heat.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
