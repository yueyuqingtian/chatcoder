"""首进窄窗必须出现工具胶囊；不能依赖先拉到宽屏。仅本地普通包、合成仓库状态。"""
from pathlib import Path
import json,runpy,sys
before="--before" in sys.argv
if before:sys.argv.remove("--before")
tests=Path(__file__).parents[1]
db=runpy.run_path(str(tests/"message-cards"/"card_fixture.py"))
def extra(path,args):
    if path=="/api/git/diff-stat":
        repo=dict(rel="",name="青屿",branch="main",detached=False,oid=None,ahead=0,behind=0,files=1)
        return dict(repos=[repo],files=1,additions=2,deletions=1)
history=[db["msg"](1,"text","编辑计划时仍应看得到仓库改动。","user"),
         db["msg"](2,"text","请点右上角的工具。")]
probe="""()=>{
 const q=s=>document.querySelector('.app-center .chat-panel'+s), host=q('');
 const shell=q(' .tcard-shell'),cap=q(' .tcard-capsule');
 const b=cap?.getBoundingClientRect();
 const active=b&&cap.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));
 return {vue:document.querySelectorAll(".chat-panel[data-session-frame=vue]").length,width:host.clientWidth,form:host.dataset.toolsForm,shown:!!cap&&!!b.width,hit:!!active,
   compact:shell?.classList.contains('is-compact')||cap?.classList.contains('is-compact'),
   size:b&&[b.x,b.y,b.width,b.height],name:cap?.getAttribute('aria-label'),
   over:document.documentElement.scrollWidth-innerWidth}
}"""
with db["cards"](history,extra) as c:
    p=c.page
    report={}
    for w in (320,390,440,460,640):
        p.set_viewport_size(dict(width=w,height=740))
        p.reload(timeout=90000)
        side=p.locator('.nav-cluster .sb-nav-arrow[aria-expanded]').first
        side.wait_for()
        if side.get_attribute('aria-expanded')!="true":side.click()
        p.locator(".sb-session-title").first.click()
        p.locator(".chat-panel .message-flow").first.wait_for()
        if before:p.wait_for_timeout(1200)
        else:p.locator(".app-center .chat-panel .tcard-capsule").first.wait_for()
        def capture(name):
            x=report[name]=p.evaluate(probe)
            print(name,x,flush=True)
            p.screenshot(path=str(c.out/(name+".png")))
            (c.out/"narrow-first.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
            return x
        cold=capture("first-"+str(w))
        if not before:
            assert cold["vue"] and cold["shown"] and cold["hit"] and cold["form"]=="capsule",cold
            assert bool(cold["compact"])==(cold["width"]<440) and cold["over"]<=1
            p.locator(".chat-panel .tcard-capsule").first.click()
            p.locator(".chat-panel .tcard-card").first.wait_for()
            p.locator(".chat-panel .tcard-card button[aria-label=收起为胶囊]").first.click()
            p.locator(".chat-panel .tcard-capsule").first.wait_for()
        p.set_viewport_size(dict(width=1360,height=740))
        p.wait_for_timeout(450)
        p.set_viewport_size(dict(width=w,height=740))
        p.wait_for_timeout(450)
        warm=capture("return-"+str(w))
        if not before:
            assert warm["shown"] and warm["hit"] and cold["name"]==warm["name"]
