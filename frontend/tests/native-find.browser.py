"""Vue 主入口：合成 50 轮，检查首项、焦点、回环、旧查询和跨页锚点；不接真实服务。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote,parse_qs
import json,re,runpy
from playwright.sync_api import sync_playwright,expect

base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

def run(browser,dist,out,width,remote):
    history=base["history"](30)[1]
    first,last=history[0]["id"],history[-1]["id"]
    history[-6].update(msg_type="tool_result",sender_type="agent",
                       content={"tool":"fs_read","output":"工具命中 abc","call_key":"a"})
    errors,blocked,reads,windows=[],[],[],[]
    pending,following=[],[]
    def route(r):
        req=r.request
        url=urlsplit(req.url)
        q=parse_qs(url.query)
        path=url.path
        if url.hostname!="local.ui" or req.method!="GET":
            blocked.append([req.method,path])
            return r.abort()
        if path=="/api/turns/sessions/30/messages/search":
            term=q["q"][0]
            reads.append(term)
            if term=="旧查询":
                pending.append(r)
                return
            if term=="错位":
                return r.fulfill(json=dict(items=[{"id":first+31,"turn_id":30016,"snippet":""}],
                    has_more=False,before_id=first+31))
            found=[m for m in history if term in (m["content"].get("text") or m["content"].get("output",""))]
            rows=[dict(id=m["id"],turn_id=m["turn_id"],snippet="") for m in reversed(found)]
            return r.fulfill(json=dict(items=rows,has_more=False,before_id=rows[-1]["id"] if rows else None))
        if path=="/api/turns/sessions/30/messages/page":
            rows=history[:]
            if remote:
                requested=int(q.get("around_id",["0"])[0])
                windows.append(requested)
                rows=history[:20] if first<=requested<first+20 else history[-20:]
                if requested==first+31:
                    rows=[dict(history[31],session_id=29)]
                if "after_id" in q:
                    cursor=int(q["after_id"][0])
                    following.append(cursor)
                    rows=[m for m in history if m["id"]>cursor][:20]
            return r.fulfill(json=dict(items=rows,context=[],boundary_turn_ids=[],revision=1,
                before_id=rows[0]["id"],after_id=rows[-1]["id"],has_before=rows[0]["id"]!=first,
                has_after=rows[-1]["id"]!=last))
        if path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](path))
        file=(dist/unquote(path.lstrip("/"))).resolve()
        if file.is_relative_to(dist) and file.is_file():
            return r.fulfill(path=file)
        return r.abort()
    page=browser.new_page(viewport={"width":width,"height":720},service_workers="block")
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),lambda _:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:140]))
    page.set_default_timeout(5500)
    try:
        page.goto("https://local.ui/index.html")
        if page.locator(".app-pane-left[inert]").count():
            page.get_by_role("button",name=re.compile("展开侧栏")).first.click()
        page.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.click()
        editor=page.locator(".native-composer textarea")
        expect(page.locator(".ntr-flow")).to_contain_text("摘要 30 轮次 50 已保存。")
        editor.fill("保留草稿")
        editor.press("Control+f")
        field=page.locator(".ntr-search input")
        expect(field).to_be_focused()
        hits=[]
        def current(mid):
            node=page.locator("[data-find-hit=true]")
            expect(node).to_have_count(1)
            expect(node).to_have_attribute("data-message-id",str(mid))
            expect(field).to_be_focused()
            page.wait_for_timeout(230)
            geo=node.evaluate("""el=>{const box=el.closest(".ntr-flow").getBoundingClientRect(),r=el.getBoundingClientRect();
              return {start:r.top-box.top,end:r.bottom-box.top,height:box.height}}""")
            assert geo["start"]>=-3 and geo["start"]<geo["height"]-5,geo
            hits.append(dict(mid=mid,**geo))
        field.fill("整理清单")
        field.press("Enter")
        current(first)
        field.press("Enter")
        current(first+2)
        field.press("Shift+Enter")
        current(first)
        field.fill("摘要 30 轮次 50")
        current(last)
        field.fill("工具命中")
        current(history[-6]["id"])
        field.evaluate("""el=>el.dispatchEvent(new KeyboardEvent("keydown",
            {key:"Escape",bubbles:true,cancelable:true,isComposing:true}))""")
        expect(field).to_be_focused()
        overflow=field.evaluate("el=>{const b=el.closest('.ntr');return b.scrollWidth-b.clientWidth}")
        assert overflow<=1
        field.press("Escape")
        expect(page.locator(".ntr-search,[data-find-hit=true]")).to_have_count(0)
        expect(editor).to_be_focused()
        expect(editor).to_have_value("保留草稿")
        if remote:
            editor.press("Control+f")
            field.fill("错位")
            expect(page.locator(".ntr-search-note")).to_contain_text("无法定位")
            expect(page.locator("[data-find-hit=true]")).to_have_count(0)
            field.fill("旧查询")
            for _ in range(120):
                if pending:break
                page.wait_for_timeout(20)
            assert pending
            field.fill("整理清单 01")
            current(first)
            pending[0].fulfill(json=dict(items=[{"id":last,"turn_id":30050,"snippet":""}],
                                        has_more=False,before_id=last))
            page.wait_for_timeout(180)
            current(first)
            field.press("Escape")
            flow=page.locator(".ntr-flow")
            flow.evaluate("e=>e.scrollTop=e.scrollHeight")
            page.locator(".ntr-later button").click()
            for _ in range(120):
                if following:break
                page.wait_for_timeout(25)
            assert following==[first+19],following
            expect(flow).not_to_contain_text("摘要 30 轮次 50 已保存。")
            page.locator(".ntr-back").click()
            expect(flow).to_contain_text("摘要 30 轮次 50 已保存。")
            expect(editor).to_have_value("保留草稿")
        menu=page.locator(".native-title .titlebar-more-btn")
        if args.menu:
            page.evaluate("""()=>window.dispatchEvent(new CustomEvent('chatcoder:global-settings',
              {detail:{showMessageSearch:true}}))""")
            item=page.get_by_text("查找消息 · Ctrl+F",exact=True)
            menu.click()
            item.click()
            expect(field).to_be_focused()
            field.press("Escape")
            expect(menu).to_be_focused()
            expect(editor).to_have_value("保留草稿")
        assert not errors and not blocked
        if remote: assert first in windows and last in windows and "整理清单" in reads
        else: assert not reads and not windows
        result=dict(width=width,hits=hits,remote=remote,menu=args.menu,reads=reads,windows=windows,following=following,errors=errors,
                    blocked=blocked,overflow=overflow,focus=True,draft=True)
        (out/f"find-{width}-{int(remote)}.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        print(result)
    except BaseException:
        print(errors,blocked,reads,windows)
        page.screenshot(path=out/f"find-{width}-failed.png")
        raise
    finally:
        page.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--width",type=int,default=1260)
    p.add_argument("--remote",action="store_true")
    p.add_argument("--menu",action="store_true")
    args=p.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:run(browser,args.dist.resolve(),args.out,args.width,args.remote)
        finally:browser.close()
