"""旧壳回退入口：首次收窄时不挤压输入，导航抽屉不改用户宽度与手动侧栏偏好。"""
from pathlib import Path
import runpy,json,sys

before="--before" in sys.argv
if before:sys.argv.remove("--before")
db=runpy.run_path(str(Path(__file__).parents[1]/"message-cards"/"card_fixture.py"))
probe="""()=>{
 const q=s=>document.querySelector(s);
 const active=document.activeElement,body=q('.app-center'),side=q('.app-pane-left');
 const rect=e=>e.getBoundingClientRect(),draft=q('textarea.composer-input');
 const hit=e=>{if(!e)return false;const b=rect(e);return e.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))};
 const controls=[...document.querySelectorAll('.titlebar button,.nav-cluster button,.win-cluster button')].filter(e=>
   !e.disabled&&!e.closest('[inert]')&&getComputedStyle(e).visibility==='visible'&&rect(e).width>0);
 return {left:side.offsetWidth,body:body.offsetWidth,drawer:side.classList.contains('wb-drawer'),inert:body.inert,
   focus:draft===active,sideFocus:side.contains(active),focusClass:active?.className,canWrite:hit(draft),
   draft:draft?.value,nav:q('.nav-cluster .sb-nav-arrow[aria-expanded]').getAttribute('aria-expanded'),
   misses:controls.filter(e=>!hit(e)).map(e=>e.getAttribute('aria-label')),over:document.documentElement.scrollWidth-innerWidth};
}"""
hist=[db["msg"](1,"text","缩窄到另一半窗口时我仍要继续输入。","user"),db["msg"](2,"text","好。")]
with db["cards"](hist) as c:
    p=c.page
    p.goto("http://local.ui/index.html?legacy=1",timeout=90000)
    p.locator(".app-shell:not(.wb-shell)").wait_for()
    p.locator(".sb-session-title").first.click()
    editor=p.locator(".chat-panel textarea.composer-input").first
    editor.fill("继续写，尚未发送。")
    nav=p.locator(".nav-cluster .sb-nav-arrow[aria-expanded]")
    report={}
    def capture(key,width=None):
        if width:p.set_viewport_size(dict(width=width,height=740))
        p.wait_for_timeout(350)
        row=report[key]=p.evaluate(probe)
        print(key,row,flush=True)
        p.screenshot(path=str(c.out/(key+".png")))
        (c.out/"legacy-drawer.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
        return row
    start=capture("wide",1360)
    for w in (718,640,639,575,390,320):
        row=capture("cross-"+str(w),w)
        if not before:
            assert row["draft"]==start["draft"] and row["focus"] and row["canWrite"],row
            assert row["body"]>=300 and not row["misses"] and row["over"]<=1,row
            assert row["nav"]==("true" if w>=640 else "false"),row
    if not before:
        p.keyboard.press("Control+b")
        side=capture("drawer")
        assert side["drawer"] and side["inert"] and side["sideFocus"] and side["left"]<=288,side
        p.keyboard.press("Escape")
        back=capture("back")
        assert back["focus"] and not back["drawer"] and back["draft"]==start["draft"]
        nav.click()
        p.locator(".wb-drawer .sb-session-title").first.click()
        p.locator(".wb-drawer").wait_for(state="hidden")
        assert not capture("selected")["inert"]
        nav.click()
        p.locator(".wb-scrim").click(position=dict(x=310,y=180))
        assert not capture("dismiss")["inert"]
        nav.click()
        p.locator(".wb-drawer .sb-user-settings:not(.sb-archived-toggle)").first.click()
        p.locator(".wb-drawer").wait_for(state="hidden")
        p.get_by_role("button",name="退出设置",exact=True).click()
        editor.wait_for()
        assert capture("resume")["draft"]==start["draft"]
        wide=capture("restored",1360)
        assert wide["left"]==start["left"] and wide["nav"]=="true"
        nav.click()
        assert capture("manual-off",390)["nav"]=="false"
        assert capture("stays-off",1360)["nav"]=="false"
        # 真正首进窄窗，不预选会话，不依赖先拉回宽屏。
        p.set_viewport_size(dict(width=320,height=740))
        p.reload(timeout=90000)
        nav.wait_for()
        assert nav.get_attribute("aria-expanded")=="false"
        nav.click()
        p.locator(".wb-drawer .sb-session-title").first.click()
        editor.wait_for()
        assert capture("cold")["canWrite"]
