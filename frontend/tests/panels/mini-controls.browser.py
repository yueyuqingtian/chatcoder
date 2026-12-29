"""真实旧新工具小窗的键盘、色彩、收起、交互区域与回焦回归。只测合成对话。"""
import json
from pathlib import Path
from panel_fixture import open_panel
from playwright.sync_api import expect

if not __debug__:raise SystemExit("需开启断言")


def check(legacy):
    with open_panel("terminal",lambda *_:None,ordinary=True,legacy=legacy,width=1360,height=810) as state:
        p=state.page
        p.locator(".wc-slot-fs button").first.click()
        dock=p.locator(".mini-chat-pill")
        win=p.locator(".mini-chat")
        head=win.locator(".mini-chat-head")
        text=win.locator(".mini-chat-input")
        pin=win.get_by_role("button",name="常驻显示",exact=True)
        close=win.get_by_role("button",name="收起对话小窗",exact=True)
        tip=p.locator(".wb-window-hint[role=tooltip]:visible")
        p.mouse.move(3,3)
        expect(dock).to_be_visible()
        expect(p.locator("[data-mini-entry=vue]")).to_have_count(0 if legacy else 1)
        if not legacy:
            dock.focus()
            dock.press("Tab")
            p.keyboard.press("Shift+Tab")
            expect(dock).to_be_focused()
            expect(tip).to_contain_text("打开主对话")
            p.keyboard.press("Escape")
            expect(tip).to_have_count(0)
            expect(dock).to_be_focused()
        dock.press("Enter")
        expect(text).to_be_focused()
        text.fill("修改这个位置")
        expect(head).to_be_visible()
        expect(p.locator("[data-mini-heading=vue]")).to_have_count(0 if legacy else 1)
        expect(pin).to_have_attribute("aria-pressed","false")
        pin.press("Enter")
        expect(pin).to_have_attribute("aria-pressed","true")
        expect(pin).to_be_focused()
        if not legacy:
            pin.press("Tab")
            expect(close).to_be_focused()
            expect(tip).to_have_text("收起对话小窗")
            p.keyboard.press("Escape")
            expect(tip).to_have_count(0)
            expect(close).to_be_focused()
            expect(head).to_be_visible()
        results=[]
        for w,h in [(1360,810),(720,760),(640,695),(390,700),(320,540)]:
            p.set_viewport_size({"width":w,"height":h})
            p.wait_for_timeout(530)
            expect(pin).to_have_attribute("aria-pressed","true")
            expect(text).to_have_value("修改这个位置")
            stats=win.evaluate("""el=>{
              const a=el.querySelector('.mini-chat-head');
              const controls=[...a.querySelectorAll('button')].map(button=>{
                const r=button.getBoundingClientRect();
                return [button.getAttribute('aria-label'),r.width,r.height,button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))]
              });
              const r=el.getBoundingClientRect();
              return {x:r.x,y:r.y,w:r.width,h:r.height,overflow:a.scrollWidth-a.clientWidth,controls}
            }""")
            print(legacy,w,stats,flush=True)
            assert stats["x"]>=0 and stats["y"]>=0 and stats["x"]+stats["w"]<=w+1 and stats["y"]+stats["h"]<=h+1
            assert stats["overflow"]<=1 and len(stats["controls"])==2
            assert all(c[1]>=24 and c[2]>=24 and c[3] for c in stats["controls"])
            results.append(dict(width=w,**stats))
            p.screenshot(path=str(state.out/(("old-" if legacy else "new-")+str(w)+".png")))
        p.emulate_media(forced_colors="active",reduced_motion="reduce")
        pin.press("Tab")
        expect(close).to_be_focused()
        if not legacy:assert close.evaluate("el=>getComputedStyle(el).outlineStyle")!="none"
        close.press("Space")
        expect(dock).to_be_focused()
        dock.press("Enter")
        expect(text).to_have_value("修改这个位置")
        expect(text).to_be_focused()
        p.keyboard.press("Escape")
        expect(dock).to_be_focused()
        assert all(m=="GET" for m,_,_ in state.requests)
        return results


if __name__=="__main__":
    import sys
    rows={"new":check(False),"legacy":check(True)}
    (Path(sys.argv[2])/"mini-controls.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
