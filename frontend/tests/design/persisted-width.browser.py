"""验证用户保存的较宽侧栏：实际正文标题不让位过度，极窄侧栏自动转为抽屉。"""
from pathlib import Path
import json,runpy,sys

before="--before" in sys.argv
if before:sys.argv.remove("--before")
db=runpy.run_path(str(Path(__file__).parents[1]/"message-cards"/"card_fixture.py"))
hist=[db["msg"](1,"text","先读标题，再输入。","user"),db["msg"](2,"text","收到。")]
probe="""()=>{
 const body=document.querySelector(".app-center"),side=document.querySelector(".app-pane-left");
 const title=body.querySelector('.titlebar-workspace-title').getBoundingClientRect();
 const controls=[...document.querySelectorAll('.titlebar button,.win-cluster button,.nav-cluster button,.composer-toolbar button')];
 const misses=controls.filter(e=>{
   const b=e.getBoundingClientRect(),style=getComputedStyle(e);
   return !e.disabled&&!e.closest('[inert]')&&style.visibility==='visible'&&b.width>0&&
     !e.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));
 });
 return {left:side.offsetWidth,body:body.offsetWidth,title:Math.round(title.width),y:Math.round(title.y),
   pref:JSON.parse(localStorage.getItem('chatcoder.ui-prefs')).leftPanelWidth,
   misses:misses.map(e=>e.getAttribute('aria-label')),over:document.documentElement.scrollWidth-innerWidth};
}"""
with db["cards"](hist) as ctx:
    p=ctx.page
    report={}
    for name in ("legacy","vue"):
        for left in (240,390,480,640):
            p.set_viewport_size(dict(width=1480,height=800))
            p.evaluate("""leftPanelWidth=>localStorage.setItem('chatcoder.ui-prefs',
                JSON.stringify({globalFontSize:18,language:'en',leftPanelWidth}))""",left)
            p.goto("http://local.ui/index.html"+("?legacy=1" if name=="legacy" else ""),timeout=90000)
            p.reload(timeout=90000)
            p.locator(".sb-session-title").first.click()
            p.locator(".chat-panel .message-flow").first.wait_for()
            p.locator(".titlebar-workspace-title").first.wait_for()
            for width in dict.fromkeys((1480,1024,left+420,left+390,left+360,left+328,left+327,718,717,640,390)):
                p.set_viewport_size(dict(width=width,height=800))
                p.wait_for_timeout(260)
                row=p.evaluate(probe)
                key=f"{name}-{left}-{width}"
                report[key]=row
                if row["title"]<65 or row["misses"] or row["body"]<300 or row["over"]>1 or row["pref"]!=left:
                    print("fail",key,row,flush=True)
                    p.screenshot(path=str(ctx.out/(key+".png")))
            (ctx.out/"saved-width.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
    print("views",len(report),"min title",min(r["title"] for r in report.values()),flush=True)
    if not before:
        for k,row in report.items():
            assert row["title"]>=65 and not row["misses"] and row["body"]>=300 and row["over"]<=1 and int(k.split("-")[1])==row["pref"],(k,row)
