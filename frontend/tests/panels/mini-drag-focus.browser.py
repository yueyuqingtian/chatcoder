"""仅本地普通包：取消拖动应恢复编辑焦点与选区，不劫持后续输入。"""
import json
from pathlib import Path
import runpy
import sys

from panel_fixture import open_panel
from playwright.sync_api import expect

if not __debug__: raise SystemExit("需要开启断言")
observe="--observe" in sys.argv
if observe:sys.argv.remove("--observe")
drag=runpy.run_path(str(Path(__file__).with_name("mini-history.browser.py")))["drag"]

def prove(legacy):
    with open_panel("terminal",lambda *_:None,ordinary=True,legacy=legacy,width=1330,height=810) as c:
        p=c.page
        p.locator(".wc-slot-fs button").first.click()
        pill=p.locator(".mini-chat-pill")
        win=p.locator(".mini-chat")
        box=win.locator(".mini-chat-input")
        head=win.locator(".mini-chat-head")
        pill.press("Enter")
        expect(box).to_be_focused()
        box.fill("尚未发出·待接着写")
        # 以实际布局为基准，入场 240ms 的 translate/scale 外框不是真实锚点。
        initial=win.evaluate("el=>[el.offsetLeft,el.offsetTop]")
        win.evaluate("el=>Promise.all(el.getAnimations().map(a=>a.finished.catch(()=>{})))")
        modes=[]
        for mode in ("Escape","pointercancel","lost","blur"):
            box.press("Home")
            box.press("Shift+ArrowRight")
            expect(box).to_be_focused()
            start,_=drag(p,head,(-160,-68),mode,win)
            expected=win.bounding_box()
            assert expected and [expected["x"],expected["y"]]==start==initial,(mode,start,expected,initial)
            values=box.evaluate("el=>[document.activeElement===el,el.selectionStart,el.selectionEnd]")
            print("legacy" if legacy else "primary",mode,values,flush=True)
            modes.append(dict(mode=mode,focus=values))
            if not observe:
                assert values==[True,0,1],modes
                expect(box).to_have_value("尚未发出·待接着写")
        p.keyboard.press("Escape")
        if not observe:expect(pill).to_be_focused()
        assert all(m=="GET" for m,_,_ in c.requests)
        return dict(legacy=legacy,modes=modes)


if __name__=="__main__":
    rows=[prove(False),prove(True)]
    (Path(sys.argv[2])/"mini-drag-focus.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
