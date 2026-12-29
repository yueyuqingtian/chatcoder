"""真实设置入口：自定义日期浮层不能在窄窗裁掉尾部日期和确认；只使用内存样本。"""
from pathlib import Path
import json,runpy,sys
before="--before" in sys.argv
if before:sys.argv.remove("--before")
root=Path(__file__).parents[1]
db=runpy.run_path(str(root/"message-cards"/"card_fixture.py"))
usage=runpy.run_path(str(root/"usage.browser.py"))
periods=[]
def extra(path,args):
    if path=="/api/usage/records":return usage["records"](int(args["page"][0]))
    if path.startswith("/api/usage/"):
        if args.get("start") and args.get("end"):periods.append([args["start"][0],args["end"][0]])
        return usage["stats"](7)
geometry="""e=>{
  const box=t=>t.getBoundingClientRect();
  const area=t=>{const r=box(t);return [r.x,r.y,r.width,r.height].map(Math.round)};
  const r=box(e), pick=document.querySelector('.wb-usage .n-date-picker');
  const hit=t=>{const a=box(t);return t.contains(document.elementFromPoint(a.x+a.width/2,a.y+a.height/2))};
  return {panel:area(e),picker:area(pick),name:e.className,root:e.parentElement.className,
    buttons:[...e.querySelectorAll('button')].filter(t=>t.innerText).map(t=>[t.innerText,hit(t),area(t)]),
    cut:Math.round(Math.max(-r.left,r.right-innerWidth,-r.top,r.bottom-innerHeight,0)),
    children:[...e.querySelectorAll('*')].filter(t=>box(t).width>=165).slice(0,26).map(t=>[t.className,area(t)]),
    clipped:[...e.querySelectorAll('*')].filter(t=>t.scrollWidth>t.clientWidth+1&&t.clientWidth>0).slice(0,5)
      .map(t=>[t.className,t.scrollWidth,t.clientWidth])};
}"""
with db["cards"]([db["msg"](1,"text","核对用量。","user"),db["msg"](2,"text","等待开始。")],extra) as c:
    p=c.page
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    p.locator('.wb-settings button[data-page="usage"]').click()
    view=p.locator(".wb-usage")
    view.locator(".ua-metric").first.wait_for()
    view.locator(".ua-period").click()
    p.locator(".n-base-select-option:visible").last.click()
    picker=view.locator(".n-date-picker")
    report={}
    for w,h in ((1360,870),(640,660),(580,780),(480,700),(390,740),(320,640),(390,450)):
        key=f"{w}-{h}"
        p.set_viewport_size(dict(width=w,height=h))
        p.wait_for_timeout(300)
        picker.locator("input").first.click()
        panel=p.locator(".n-date-panel:visible").first
        panel.wait_for()
        p.wait_for_timeout(300)
        r=report[key]=panel.evaluate(geometry)
        print(key,r["panel"],"cut",r["cut"],r["buttons"],flush=True)
        p.screenshot(path=str(c.out/(key+".png")))
        (c.out/"date-range.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
        if not before:
            assert r["cut"]<=1 and len(r["buttons"])>=2 and all(b[1] for b in r["buttons"]),r
        if not before and key=="390-450":
            for slot,idx in (("start",5),("end",10)):
                day=panel.locator(".n-date-panel-calendar--"+slot+" .n-date-panel-date:not(.n-date-panel-date--excluded)").nth(idx)
                day.evaluate("el=>el.scrollIntoView({block:'center'})")
                day.click()
            if panel.is_visible():panel.get_by_role("button",name="确认",exact=True).click()
            view.locator(".ua-metric").first.wait_for()
            assert len(periods)==1 and periods[0][0]<periods[0][1],periods
            print("calendar selection",periods,flush=True)
            p.screenshot(path=str(c.out/"chosen-range.png"))
        else:
            p.keyboard.press("Escape")
        panel.wait_for(state="hidden")
