"""Vue 主入口：跨窗口重新生成已定位提问，保留草稿并让位于更新的定位意图；不接真实服务。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,unquote,parse_qs
import json,re,runpy
from playwright.sync_api import sync_playwright,expect

base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))

def run(browser,dist,out,case):
    remote=not case.startswith("loaded-")
    case=case.removeprefix("loaded-")
    width=1260
    turns=base["catalog"][30][0]
    turns[0]["user_message_id"]=300001
    sent,held=[],[]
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
        if url.hostname=="local.ui" and req.method=="POST" and path=="/api/turns":
            data=req.post_data_json
            sent.append(dict(sid=data["session_id"],text=data["content"],attachments=data.get("attachments")))
            held.append(r)
            return
        if url.hostname!="local.ui" or req.method!="GET":
            blocked.append([req.method,path])
            return r.abort()
        if path=="/api/turns/sessions/30/messages/search":
            term=q["q"][0]
            reads.append(term)
            found=[m for m in history if term in (m["content"].get("text") or m["content"].get("output",""))]
            rows=[dict(id=m["id"],turn_id=m["turn_id"],snippet="") for m in reversed(found)]
            return r.fulfill(json=dict(items=rows,has_more=False,before_id=rows[-1]["id"] if rows else None))
        if path=="/api/turns/sessions/30/messages/page":
            rows=history[:]
            if remote:
                requested=int(q.get("around_id",["0"])[0])
                windows.append(requested)
                rows=history[:20] if first<=requested<first+20 else history[20:40] if first+20<=requested<first+40 else history[-20:]
                if requested==first+31:
                    rows=[dict(history[31],session_id=29)]
                if "after_id" in q:
                    cursor=int(q["after_id"][0])
                    following.append(cursor)
                    rows=[m for m in history if m["id"]>cursor][:20]
            return r.fulfill(json=dict(items=rows,context=[],boundary_turn_ids=[],revision=1,
                before_id=rows[0]["id"],after_id=rows[-1]["id"],has_before=rows[0]["id"]!=first or (case=="earlier" and "before_id" not in q),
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
        field.fill("整理清单 01")
        field.press("Enter")
        original=page.locator("[data-message-id='300001']")
        expect(original).to_be_visible()
        field.press("Escape")
        button=page.locator("[data-row-key='t:30001']").get_by_role("button",name="重新生成此回复")
        expect(button).to_be_enabled()
        if case=="old":
            button.evaluate("e=>window.oldAction=e")
            editor.press("Control+f")
            field.fill("整理清单 12")
            field.press("Enter")
            expect(page.locator("[data-message-id='300023']")).to_be_visible()
            field.press("Escape")
            page.evaluate("oldAction.click()")
            page.wait_for_timeout(320)
            assert not sent
        else:
            button.evaluate("e=>{e.click();e.click()}")
            for _ in range(65):
                if held:break
                page.wait_for_timeout(20)
            if case=="manual" and sent:
                page.locator(".ntr-flow").dispatch_event("wheel",{"deltaY":70})
            if case in ("new","inside") and sent:
                editor.press("Control+f")
                field.fill("整理清单 05" if case=="inside" else "整理清单 12")
                field.press("Enter")
                expect(page.locator("[data-message-id='300009']" if case=="inside" else
                                    "[data-message-id='300023']")).to_be_in_viewport()
                field.press("Escape")
            if case=="switch":
                page.locator(".desk-task .desk-open").filter(has_text="工作记录 29").first.click()
                expect(page.locator(".ntr-flow")).to_contain_text("摘要 29 轮次 50 已保存。")
                editor.fill("独立草稿")
                editor.press("Control+f")
                field.fill("整理清单 05")
                field.press("Enter")
                expect(page.locator("[data-message-id='290009']")).to_be_in_viewport()
                field.press("Escape")
            if case=="earlier":
                page.get_by_role("button",name="查看更早的消息").evaluate("e=>e.click()")
            if case=="keyboard":
                original.dispatch_event("keydown",{"key":"PageUp","bubbles":True})
            for r in held:
                if case=="error":
                    r.fulfill(status=409,json=dict(detail="拒绝测试"))
                    continue
                r.fulfill(json=dict(id=30051,session_id=30,status="running",started_at=base["stamp"]))
        page.wait_for_timeout(320)
        latest=page.locator("[data-message-id='300100']").count()
        mid={"manual":300001,"inside":300009,"switch":290009,"error":300001,"keyboard":300001,"earlier":300001}.get(case,300023)
        next_query=page.locator(f"[data-message-id='{mid}']").count()
        result=dict(case=case if remote else "loaded-"+case,writes=sent,latest=latest,changed=next_query,
                    original=original.count(),draft=editor.input_value(),windows=windows,errors=errors,blocked=blocked)
        print(result,flush=True)
        assert not errors and not blocked and result["draft"]==("独立草稿" if case=="switch" else "保留草稿")
        if not args.before:
            if case!="old":
                assert sent==[dict(sid=30,text="整理清单 01",attachments=None)],result
            assert (latest==1 and not next_query) if case=="return" else (next_query==1 and not latest),result
            expect(page.locator(f"[data-message-id='{300100 if case=='return' else mid}']")).to_be_in_viewport()
        return result
    except Exception:
        print(case,sent,windows,errors,blocked)
        page.screenshot(path=out/f"window-{case}.png")
        raise
    finally:
        page.close()

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--before",action="store_true")
    args=p.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        try:
            modes=["return","new","old","inside","manual","switch","error"]
            modes.extend("loaded-"+m for m in ["return","new","inside","manual","switch","error","earlier","keyboard"])
            rows=[run(browser,args.dist.resolve(),args.out,case) for case in modes]
            (args.out/"native-window-replay.json").write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding="utf8")
        finally:
            browser.close()
