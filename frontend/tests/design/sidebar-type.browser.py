"""Windows/Chromium 原字形、实际盒子和可达性。只测本地合成数据，before 和 after 不注入 CSS。"""
from argparse import ArgumentParser
import json,runpy
from pathlib import Path
from playwright.sync_api import sync_playwright,expect

base=Path(__file__).resolve().parents[1]/"design-support"
scene=runpy.run_path(str(base/"neutral-surfaces.browser.py"))
color=runpy.run_path(str(base/"world-controls.browser.py"))["probe"]
args=ArgumentParser()
args.add_argument("dist",type=Path)
args.add_argument("out",type=Path)
args.add_argument("--before",action="store_true")
args.add_argument("--smoke",action="store_true")
args.add_argument("--latin",action="store_true")
args.add_argument("--forced",action="store_true")
args.add_argument("--against",type=Path)
opt=args.parse_args()
dist=opt.dist.resolve()
opt.out.mkdir(exist_ok=True,parents=True)
snapshot=json.loads((opt.against/"type.json").read_text(encoding="utf8")) if opt.against else {}
out={}
lines=["让阅读器记住上次停留的位置","Bookmark sync · API 12","核对封面与字号","Typography 字形索引 · chapterNamesByDate","Review"]
if opt.latin:lines[0],lines[1]="Reading position · Chapter 12",lines[0]
probe="""el=>{
 const s=getComputedStyle(el),r=el.closest('.sb-session'),h=el.closest('.co-row-hit')||el.parentElement;
 const trace=[];for(let p=el;p&&p!==r.parentElement;p=p.parentElement){
   const v=getComputedStyle(p);trace.push([p.className,v.fontWeight,v.fontSize]);}
 const box=e=>{const b=e.getBoundingClientRect();return [b.x,b.y,b.width,b.height].map(v=>Math.round(v*10)/10)};
 return {name:el.innerText,weight:s.fontWeight,size:s.fontSize,font:s.fontFamily,variations:s.fontVariationSettings,trace,
   row:box(r),target:box(h),title:box(el.parentElement),text:box(el),last:box(r.querySelector('.sb-session-trail')),
   clip:getComputedStyle(el.parentElement).overflowX,wrap:getComputedStyle(el.parentElement).whiteSpace,
   width:el.scrollWidth,active:r.classList.contains('active')};
}"""

def fonts(css):
    doc=cdp.send("DOM.getDocument",{"depth":0})["root"]
    ids=cdp.send("DOM.querySelectorAll",dict(nodeId=doc["nodeId"],selector=css))["nodeIds"][:5]
    return [cdp.send("CSS.getPlatformFontsForNode",dict(nodeId=id))["fonts"] for id in ids]


def collect():
    active=page.locator(".sb-session.active .sb-session-title .sb-title-inner").first
    target=page.locator(".sb-session.active .co-row-hit" if mode=="room" else ".sb-session.active .sb-session-title").first
    if w<718:
        page.keyboard.press("Control+b")
        page.wait_for_timeout(380)
    expect(active).to_be_visible()
    page.mouse.move(w-50,600)
    page.evaluate("document.fonts.ready")
    page.wait_for_timeout(110)
    sel=".sb-session .sb-session-title .sb-title-inner"
    data=out[key]=dict(idle=target.evaluate(color),ink=active.evaluate(color),rows=page.locator(sel).evaluate_all("els=>els.slice(0,5).map("+probe+")"),
                       fonts=fonts(sel),project=page.locator(".sb-project-name").first.evaluate("e=>getComputedStyle(e).fontWeight"))
    current=next(r for r in data["rows"] if r["active"])
    data["marked"]=active.evaluate("e=>getComputedStyle(e.closest('.sb-session')).outlineStyle")
    page.screenshot(path=str(opt.out/(key+".png")))
    target.hover()
    page.wait_for_timeout(120)
    data["hover"]=target.evaluate(color)
    data["inkOver"]=active.evaluate(color)
    page.mouse.move(w-50,600)
    target.focus()
    page.keyboard.press("Shift+Tab")
    page.keyboard.press("Tab")
    page.wait_for_timeout(150)
    data["focus"]=target.evaluate(color)
    data["hot"]=active.evaluate(probe)
    data["inkHot"]=active.evaluate(color)
    if w==640 or key.startswith("room-graphite-dark-18"):
        page.screenshot(path=str(opt.out/(key+"-focus.png")))
    print(key,current["name"][:5],current["weight"],current["size"],
          [(p.get("postScriptName"),p["glyphCount"]) for p in data["fonts"][0]],data["focus"]["focus"],flush=True)
    (opt.out/"type.json").write_text(json.dumps(out,ensure_ascii=False),encoding="utf8")
    assert current["name"]==lines[0]
    assert data["idle"]["size"]==data["hover"]["size"]==data["focus"]["size"]
    assert data["focus"]["focus"] and data["focus"]["hit"] and data["hover"]["hover"]
    assert min(data[s]["contrast"] for s in ("idle","hover","focus","ink","inkOver","inkHot"))>=4.5
    if opt.forced and not opt.before:
        assert data["marked"]=="dashed",data["marked"]
    assert current["row"]==data["hot"]["row"] and current["title"]==data["hot"]["title"]
    assert all(r["wrap"]=="nowrap" for r in data["rows"])
    if not opt.before:
        assert all(r["weight"]=="400" for r in data["rows"])
    if key in snapshot:
        old=snapshot[key]
        assert old["project"]==data["project"]
        for a,b in zip(old["rows"],data["rows"]):
            for field in ("row","target","title","last","name","size","wrap"):
                assert a[field]==b[field],(key,field,a[field],b[field])
    if w<718:page.keyboard.press("Escape")


worlds=[("graphite","dark",18),("graphite","dark",14),("graphite","light",14),
        ("graphite","light",18),("forest","dark",14),("forest","dark",18)]
with sync_playwright() as pw:
    browser=pw.chromium.launch(headless=True)
    for mode in ("room","chat"):
        if mode=="room":
            room=scene["states"]["record"]("queue")
            room["title"]=lines[0]
            group=[room]+[dict(scene["room"]["sample_room"](),title=name,id=74+i,
                        updated=room["updated"]-i-1) for i,name in enumerate(lines[1:])]
            page,errors,calls=scene["room"]["open_room"](browser,dist,group,False,1440,900)
        else:
            page,errors,calls=scene["chat"](browser,dist,None)
            for i,title in enumerate(lines):scene["suite"]["sessions"][-1-i]["title"]=title
        cdp=page.context.new_cdp_session(page)
        cdp.send("DOM.enable");cdp.send("CSS.enable")
        for world,theme,size in worlds[:1] if opt.smoke else worlds:
            page.set_viewport_size(dict(width=1440,height=900))
            page.emulate_media(color_scheme=theme,reduced_motion="reduce",forced_colors="active" if opt.forced else "none")
            page.evaluate("""([w,t,s])=>{localStorage.setItem('chatcoder.world',w);localStorage.setItem('chatcoder.theme',t);
                 localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:s}))}""",[world,theme,size])
            page.reload(timeout=90000)
            page.locator("html[data-world="+world+"][data-theme="+theme+"]").wait_for()
            page.locator(".wb-shell").wait_for()
            page.wait_for_timeout(370)
            if mode=="chat" and not page.locator(".sb-session.active").count():
                if not page.locator(".sb-session-title").count():page.locator(".sb-project-name").first.click()
                page.locator(".sb-session-title").first.click()
            if mode=="room":page.locator(".co-queue-peek").first.wait_for()
            for w,h in [(1440,900),(640,660)]:
                key=f"{mode}-{world}-{theme}-{size}-{w}"
                page.set_viewport_size(dict(width=w,height=h))
                page.wait_for_timeout(300)
                collect()
        assert not errors,errors
        assert not [r for r in calls if r["method"]!="GET"]
        page.close()
    browser.close()
