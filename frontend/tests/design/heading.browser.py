"""标题栏 · 非写入式。危险动作不激活，应用/项目均为本地模拟。"""
from pathlib import Path
import runpy,json
from playwright.sync_api import expect
db=runpy.run_path(str(Path(__file__).parents[1]/"message-cards"/"card_fixture.py"))
msg=db["msg"]
history=[msg(1,"text","恢复阅读位置。","user"),msg(2,"text","整理完毕。")]
store=db["sessions"]["sessions"]
source=store[-1]
result={}
geometry="""e=>{
 const rect=e=>{const b=e.getBoundingClientRect();return [b.x,b.y,b.width,b.height]};
 const [x,y,w,h]=rect(e),s=getComputedStyle(e);
 return {text:e.textContent,box:rect(e),focused:e===document.activeElement,overflow:e.scrollWidth-e.clientWidth,
    visible:e.matches(':focus-visible'),outline:s.outline,hit:e.contains(document.elementFromPoint(x+w/2,y+h/2)),
    size:parseFloat(s.fontSize),viewport:innerWidth};
}"""

def focused(el):
    expect(el).to_be_focused()
    page.wait_for_timeout(120)
    b=el.evaluate(geometry)
    x,y,w,h=b["box"]
    assert x>=-1 and y>=-1 and x+w<=w0+1 and y+h<=h0+1,(key,b)
    assert b["visible"] and b["hit"],(key,b)
    return b


def cursor():
    page.wait_for_timeout(90)
    return page.locator(".titlebar-pop:visible [role=menuitem]:enabled:focus")


for variant in ("zh","en"):
    title=("让阅读器记住上次停留的位置 · Chapter 12" if variant=="zh" else "Per-chapter reading position · "+"SubheadingNotes"*8)
    path="D:/sample/article/notes"
    source.update(title=title,has_running=variant=="en",worktree_path=None)
    def extra(url,query):
        if url=="/api/projects":
            return [dict(id=1,path=path,name="阅读计划",archived=False)]
        if url=="/api/sessions/30":
            return source
    with db["cards"](history,extra) as c:
        page=c.page
        page.evaluate("""lang=>{localStorage.setItem('chatcoder.theme',lang==='zh'?'dark':'light');
            localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language:lang}));}""",variant)
        page.reload(timeout=90000)
        page.locator(".sb-session-title").first.click()
        bar=page.locator(".titlebar-workspace-title")
        menu=page.locator(".titlebar-pop")
        more=page.locator(".titlebar-more-btn")
        openFolder=page.locator(".titlebar-folder-combo")
        rename=page.locator(".titlebar-rename")
        expect(bar).to_have_text(title)
        for w0,h0 in ((1440,900),(960,640),(718,760),(640,660)):
            key=f"{variant}-{w0}"
            page.set_viewport_size({"width":w0,"height":h0})
            page.wait_for_timeout(410)
            b=bar.evaluate(geometry)
            out=result[key]=dict(title=b)
            print(key,"title",b["box"],"size",b["size"],flush=True)
            assert b["box"][2]>=3*b["size"]-1,(key,b)
            page.mouse.move(4,4)
            more.press("ArrowDown")
            expect(menu).to_be_visible()
            enabled=menu.locator("button[role=menuitem]:enabled")
            out["entry"]=focused(enabled.first)
            context=menu.locator(".wb-bar-context")
            expect(context).to_contain_text(title)
            assert context.evaluate("e=>e.scrollWidth-e.clientWidth<=1")
            page.screenshot(path=str(c.out/(key+"-session.png")))
            if variant=="en":
                expect(menu.locator("button:disabled")).to_contain_text("Archive")
            page.keyboard.press("End")
            out["last"]=focused(enabled.last)
            page.keyboard.press("ArrowDown")
            focused(enabled.first)
            page.keyboard.press("ArrowUp")
            focused(enabled.last)
            page.keyboard.press("Home")
            focused(enabled.first)
            page.keyboard.press("Escape")
            expect(menu).not_to_be_visible()
            out["escape"]=focused(more)
            more.press("ArrowUp")
            expect(menu).to_be_visible()
            focused(enabled.last)
            page.keyboard.press("Home")
            action="重命名" if variant=="zh" else "Rename"
            for _ in range(5):
                if cursor().inner_text().strip()==action:break
                page.keyboard.press("ArrowDown")
            expect(cursor()).to_have_text(action)
            page.keyboard.press("Enter")
            expect(rename).to_be_focused()
            out["editing"]=focused(rename)
            rename.fill("未提交的更名")
            rename.dispatch_event("keydown",dict(key="Enter",code="Enter",isComposing=True,keyCode=229,bubbles=True))
            expect(rename).to_be_focused()
            rename.press("Escape")
            expect(rename).to_have_count(0)
            expect(bar).to_have_text(title)
            expect(more).to_be_focused()
            page.wait_for_timeout(240)
            openFolder.press("Enter")
            expect(menu).to_be_visible()
            expect(context).to_contain_text(path)
            out["folder"]=focused(enabled.first)
            page.keyboard.press("End")
            focused(enabled.last)
            page.screenshot(path=str(c.out/(key+"-folder.png")))
            page.keyboard.press("Tab")
            expect(menu).not_to_be_visible()
            assert page.evaluate("""()=>document.activeElement!==document.body&&
                !document.activeElement.closest('.titlebar-pop')""")
            openFolder.press("ArrowUp")
            expect(menu).to_be_visible()
            focused(enabled.last)
            page.keyboard.press("Escape")
            expect(menu).not_to_be_visible()
            focused(openFolder)
            more.press("Enter")
            expect(menu).to_be_visible()
            c.page.locator(".composer-input").first.click()
            expect(menu).not_to_be_visible()
            expect(c.page.locator(".composer-input").first).to_be_focused()
            assert page.evaluate("()=>document.documentElement.scrollWidth-innerWidth<=1")
            (c.out/"heading.json").write_text(json.dumps(result,ensure_ascii=False),encoding="utf8")
