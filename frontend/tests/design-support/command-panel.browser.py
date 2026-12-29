"""命令面板真实交互；只在隔离浏览器使用内存项目，不执行终端、目录选择、发送和外联。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
from playwright.sync_api import sync_playwright, expect
import json
import re
import runpy


if not __debug__:raise SystemExit("不得关闭断言")
HERE=Path(__file__).resolve().parent
COMMON=runpy.run_path(str(HERE/"ordinary-gate.py"))
FIXTURE=runpy.run_path(str(HERE.parent/"sessions.browser.py"))
RECENT=[dict(FIXTURE["sessions"][0],id=i,title=f"QA Record {i:04}",status="archived" if i==1188 else "active")
        for i in range(1,1201)]
FILES=[f"src/notes/Jade-{i:02}.md" for i in range(59)]+[r"src\目录 甲\视觉验收\Jade-59.md"]
MARKER="第一段\n" + r"结果原文 <em>Jade</em> & 1 + 2"


def stamp(dist):
    files=(HERE/"ordinary-gate.py",Path(__file__).resolve(),HERE.parent/"workbench.browser.py",
           HERE.parent/"sessions.browser.py")
    return dict(build=COMMON["manifest"](dist),inputs={f.name:COMMON["digest"](f) for f in files})


def inspect(browser,a,legacy,en):
    p=browser.new_page(viewport=dict(width=1390,height=820),reduced_motion="reduce",service_workers="block")
    p.set_default_timeout(7500)
    tag=("legacy" if legacy else "vue")+("-en" if en else "-zh")
    via_vue=not legacy and not a.prior
    calls=[];reads=[];errors=[];pending=[];observed=[];widths=[]

    def route(r):
        u=urlsplit(r.request.url)
        if u.netloc!="local.ui" or r.request.method!="GET":
            errors.append("nonlocal or write");return r.abort()
        if u.path=="/api/projects/1/files/search":
            params=parse_qs(u.query)
            q=params.pop("q",[""])[0]
            if params!={"show_hidden":["false"],"limit":["60"]}:errors.append("search scope mismatch")
            calls.append(q)
            if q=="hold":pending.append(r);return
            if q=="missing":return r.fulfill(status=400,json={"detail":"fixture"})
            if q=="old":return r.fulfill(json=["src/old.md"])
            if q=="jade":return r.fulfill(json=FILES)
            return r.fulfill(json=[])
        if u.path=="/api/projects/1/read-file":
            path=parse_qs(u.query)["path"][0]
            reads.append(path)
            return r.fulfill(json=dict(path=path,content=MARKER,size=len(MARKER),truncated=True,language="md"))
        if u.path=="/api/sessions":return r.fulfill(json=RECENT)
        if u.path.startswith("/api/"):return r.fulfill(json=FIXTURE["fixture"](u.path))
        item=(a.dist/unquote(u.path.lstrip("/"))).resolve()
        if item.is_relative_to(a.dist) and item.is_file():return r.fulfill(path=item)
        errors.append("unresolved resource");return r.abort()

    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),lambda ws:None)
    p.on("pageerror",lambda err:errors.append(str(err)[:120]))
    prefs=json.dumps(dict(language="en" if en else "zh",globalFontSize=18))
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(prefs)+");")
    p.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    field=p.locator(".cmd-center input[role=combobox]")
    tabs=p.locator(".cmd-center-tabs button")
    options=p.locator(".cmd-center-list [role=option]")
    selected=p.locator('.cmd-center-list [role=option][aria-selected=true]')
    listing=p.locator(".cmd-center-list[role=listbox]")
    editor=p.locator(".es-composer textarea").first

    def enter():
        p.keyboard.press("Control+k")
        expect(field).to_be_focused()
        expect(field).to_have_value("")
        expect(tabs).to_have_count(4)
        expect(p.locator(".wb-command-port")).to_have_count(int(via_vue))
        expect(p.locator(".cmd-center-tabs .n-button")).to_have_count(4 if via_vue else 0)
        expect(field).to_have_attribute("aria-controls",listing.get_attribute("id"))

    def switch(index):
        tabs.nth(index).click()
        expect(tabs.nth(index)).to_have_attribute("aria-pressed","true")
        expect(field).to_be_focused()

    def span(width,height=620):
        p.set_viewport_size({"width":width,"height":height})
        expect(field).to_be_focused()
        p.wait_for_function("""() => {
          const box=document.querySelector('.cmd-center').getBoundingClientRect();
          const list=document.querySelector('.cmd-center-list');
          return box.left>=0 && box.top>=0 && box.right<=innerWidth+1 && box.bottom<=innerHeight+1 &&
            list.clientHeight>=42 && list.scrollWidth<=list.clientWidth+1 &&
            Array.from(document.querySelectorAll('.cmd-center-tabs button')).every(b=>{
              const r=b.getBoundingClientRect();return r.width>=24 && r.height>=24 &&
              r.x>=box.x && r.right<=box.right+1 && r.top>=box.top && r.bottom<=box.bottom+1 &&
              b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
            }) && document.documentElement.scrollWidth<=innerWidth+1
        }""")
        widths.append([width,height])

    def active(i):
        expect(options.nth(i)).to_have_attribute("aria-selected","true")
        expect(selected).to_have_count(1)
        expect(field).to_have_attribute("aria-activedescendant",selected.get_attribute("id"))
        p.wait_for_function("""() => {
          const l=document.querySelector('.cmd-center-list').getBoundingClientRect();
          const s=document.querySelector('.cmd-center-item[aria-selected=true]').getBoundingClientRect();
          return s.top>=l.top-1 && s.bottom<=l.bottom+1;
        }""")

    try:
        editor.wait_for()
        editor.focus()
        enter()
        if a.paging=="after" and via_vue:
            tabs.first.focus()
            tabs.first.dispatch_event("keydown",dict(key="ArrowRight",isComposing=True,keyCode=229,bubbles=True))
            expect(tabs.first).to_be_focused()
            p.keyboard.press("End");expect(tabs.last).to_be_focused()
            p.keyboard.press("ArrowLeft");expect(tabs.nth(2)).to_be_focused()
            expect(tabs.first).to_have_attribute("aria-pressed","true")
            p.keyboard.press("Space")
            expect(field).to_be_focused()
            expect(tabs.nth(2)).to_have_attribute("aria-pressed","true")
        else:switch(2)
        expect(options).to_have_count(8)
        active(0)
        field.press("ArrowUp");active(7)
        field.press("ArrowDown");active(0)
        field.fill("1188");expect(options).to_have_count(0)
        if a.clear and via_vue:
            erase=p.locator(".cmd-erase")
            erase.press("Space")
            expect(field).to_be_focused()
            expect(field).to_have_value("")
            expect(options).to_have_count(8)
            expect(tabs.nth(2)).to_have_attribute("aria-pressed","true")
            observed.append("clear-keeps-tab-and-focus")
        field.fill("1199");expect(options).to_have_count(1)
        expect(selected).to_contain_text("QA Record 1199")
        observed.append("recent/archived/deep")
        for width in (1390,390,320):span(width)
        field.press("Escape");expect(editor).to_be_focused()
        enter();switch(1)
        field.fill("/plan");expect(options).to_have_count(1)
        field.evaluate("""el=>{for(const init of [{isComposing:true},{keyCode:229}])
            el.dispatchEvent(new KeyboardEvent('keydown',{...init,key:'Enter',bubbles:true,cancelable:true}))}""")
        expect(field).to_have_value("/plan")
        expect(editor).to_have_value("")
        options.first.click()
        expect(field).to_have_count(0)
        expect(editor).to_have_value(re.compile(r"^/plan\s*$"))
        if not a.prior:expect(editor).to_be_focused()
        else:p.wait_for_timeout(250)
        returned=editor.evaluate("el=>document.activeElement===el")
        observed.append("synthetic-composition/plan-prefill")
        draft="原稿 第二行\n保留 *标记*"
        editor.fill(draft)
        enter();switch(1);field.fill("/plan")
        expect(options).to_have_count(1);field.press("Enter")
        expect(field).to_have_count(0)
        expect(editor).to_have_value(re.compile(r"^/plan"))
        preserved=editor.input_value()=="/plan "+draft
        if not a.prior:
            expect(editor).to_be_focused()
            assert preserved,"命令选择覆盖草稿"
        print(tag,"slash focus",returned,"draft",preserved,flush=True)
        editor.fill("");editor.press("Escape")
        enter();switch(3)
        field.fill("old");expect(options).to_have_count(1)
        field.fill("hold");field.press("Enter")
        expect(options).to_have_count(0)
        expect(listing).to_have_attribute("aria-busy","true")
        for _ in range(100):
            if pending:break
            p.wait_for_timeout(25)
        assert len(pending)==1 and not reads
        field.fill("missing")
        expect(listing.locator("[role=alert]")).to_have_count(1)
        pending.pop().fulfill(json=["discard.md"])
        expect(options).to_have_count(0)
        field.fill("jade")
        expect(options).to_have_count(60)
        expect(listing).to_have_attribute("aria-busy","false")
        field.press("ArrowUp")
        active(59)
        if a.clear and via_vue:
            expect(p.locator(".cmd-position")).to_have_text("60 / 60")
            expect(selected).to_have_attribute("aria-posinset","60")
            expect(selected).to_have_attribute("aria-setsize","60")
        expect(selected.locator(".cmd-center-file-name")).to_have_text("Jade-59.md")
        expect(selected.locator(".cmd-center-file-dir")).to_have_text(r"src\目录 甲\视觉验收")
        assert reads==[]
        observed.append("cancel/stale/error/recover/sixty")
        span(320,480)
        if a.prior:p.wait_for_timeout(150)
        else:active(59)
        in_view=selected.evaluate("""el=>{
          const a=el.getBoundingClientRect(),b=el.closest(".cmd-center-list").getBoundingClientRect();
          return a.top>=b.top-1 && a.bottom<=b.bottom+1
        }""")
        if not a.prior:assert in_view
        if a.paging and via_vue:
            field.dispatch_event("keydown",dict(key="PageUp",keyCode=229,isComposing=True,bubbles=True))
            field.press("Shift+PageUp")
            active(59)
            width=listing.evaluate("l=>l.clientHeight")
            row=selected.bounding_box()["height"]
            pageSize=max(1,int(width//row))
            assert 1<pageSize<59
            field.press("PageUp")
            after=a.paging=="after"
            active(59-pageSize if after else 59)
            print(tag,"PageUp",59,"->",selected.get_attribute("aria-posinset"),"one-based; page",pageSize,flush=True)
            if after:
                field.press("PageDown");active(59)
                field.press("PageDown");active(59)
                field.press("ArrowDown");active(0)
                field.press("PageUp");active(0)
                field.press("PageDown");active(pageSize)
                field.press("PageUp");active(0)
                field.press("ArrowUp");active(59)
                expect(field).to_be_focused()
                expect(field).to_have_value("jade")
                assert not reads and calls==["old","hold","missing","jade"]
            observed.append("jump-"+a.paging+":"+str(pageSize))
        if a.clear and via_vue:
            assert p.locator(".cmd-center-footer").evaluate(
                "e=>e.scrollWidth<=e.clientWidth+1 && e.clientHeight<=45")
        p.screenshot(path=str(a.out/(tag+"-narrow.png")))
        span(1390,820)
        expect(selected).to_contain_text("Jade-59.md")
        p.screenshot(path=str(a.out/(tag+"-files.png")))
        field.press("Enter")
        peek=p.locator(".cmd-file-peek")
        expect(peek).to_have_text(MARKER)
        expect(peek.locator("em")).to_have_count(0)
        expect(p.locator(".wb-command-peek")).to_have_count(int(via_vue))
        expect(p.get_by_text("Partial preview" if en else "只预览部分内容",exact=True)).to_be_visible()
        assert reads==[FILES[-1]] and calls==["old","hold","missing","jade"],(reads,calls)
        p.screenshot(path=str(a.out/(tag+"-peek.png")))
        p.keyboard.press("Escape");expect(peek).to_have_count(0)
        editor.focus();enter()
        expect(tabs.nth(0)).to_have_attribute("aria-pressed","true")
        p.keyboard.press("Control+k");expect(editor).to_be_focused()
        observed.append("literal-preview/escape/reset")
        assert not errors,errors
        print(tag,observed,flush=True)
        return dict(mode=tag,vue=via_vue,in_view=in_view,returned=returned,draft=preserved,observed=observed,calls=calls,reads=len(reads),sizes=widths)
    except Exception:
        print(tag,observed,errors[:5],calls,reads,widths,flush=True)
        p.screenshot(path=str(a.out/(tag+"-failure.png")))
        raise
    finally:
        p.close()


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--prior",action="store_true",help="迁移前两入口均应是兼容命令界面")
    cli.add_argument("--paging",choices=("before","after"),help="导航首尾绕回、输入区翻屏与焦点，不读文件")
    cli.add_argument("--clear",action="store_true",help="核对新清除按钮与分组位置，不影响旧入口")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(parents=True,exist_ok=False)
    before=stamp(a.dist)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        results=[inspect(browser,a,legacy,en) for legacy in (False,True) for en in (False,True)]
        browser.close()
    assert before==stamp(a.dist)
    shots={f.name:COMMON["digest"](f) for f in sorted(a.out.glob("*.png"))}
    assert len(shots)==12
    (a.out/"commands.json").write_text(json.dumps(dict(**before,prior=a.prior,results=results,shots=shots),
      ensure_ascii=False,indent=2),encoding="utf8")
