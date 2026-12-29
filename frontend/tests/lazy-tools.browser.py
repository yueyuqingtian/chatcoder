"""隔离普通包，未触及实装、模型或 Git。检查工具卡首次按需、失败重试、错位会话和偏好回执。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json, re, runpy
from playwright.sync_api import sync_playwright, expect

fixture = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))["fixture"]


def run(browser, dist, out, legacy=False, fail=False, english=False, before=False):
    blocked, seen, held, errors, writes, sessions = [], [], [], [], [], []
    def route(r):
        req=r.request
        url=urlsplit(req.url)
        if url.hostname!="local.ui":
            blocked.append(url.hostname)
            return r.abort()
        if url.path.startswith("/api/"):
            if url.path=="/api/settings/global" and req.method=="PUT":
                writes.append(req.post_data_json)
                if len(writes)==1:
                    return r.fulfill(status=503,json={"detail":"合成回执失败"})
                return r.fulfill(json=writes[-1])
            if req.method!="GET":
                blocked.append(req.method+":"+url.path)
                return r.abort()
            if url.path=="/api/git/diff-stat":
                repo=dict(rel="",name="样例仓库",branch="main",detached=False,oid=None,ahead=0,behind=0,files=1)
                return r.fulfill(json=dict(repos=[repo],files=1,additions=2,deletions=1))
            if re.fullmatch(r"/api/turns/sessions/\d+",url.path):
                sessions.append(int(url.path.split("/")[-1]))
            return r.fulfill(json=fixture(url.path))
        item=(dist/unquote(url.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return r.abort()
        if item.suffix==".js":
            seen.append(item.name)
            if re.fullmatch(r"sessionToolViews-[\w_-]+\.js",item.name):
                held.append((r,item))
                return
        return r.fulfill(path=item)
    p=browser.new_page(viewport={"width":1360,"height":850},service_workers="block")
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:140]))
    p.set_default_timeout(12000)
    p.emulate_media(reduced_motion="reduce")
    if english:
        p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({language:'en',globalFontSize:18}))")
    name=("legacy" if legacy else "vue")+("-retry" if fail else "")+("-en" if english else "")
    try:
        p.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=85000)
        p.locator(".es-composer textarea").first.wait_for()
        p.wait_for_timeout(320)
        assert not any(n.startswith(("sessionToolViews-","SessionToolCard-","GitToolSection-")) for n in seen),seen
        before_count=len(seen)
        labels=p.locator(".sb-session-title")
        if not labels.count():p.locator(".sb-project-name").first.click()
        first,second=labels.nth(0),labels.nth(1)
        a,b=[int(re.search(r"\d+",v.inner_text())[0]) for v in (first,second)]
        first.click()
        p.locator(".chat-panel .message-flow").first.wait_for()
        second.click()
        for _ in range(200):
            if b in sessions and (before or held):break
            p.wait_for_timeout(30)
        editor=p.locator(".chat-panel textarea.composer-input").first
        editor.fill("中文未发送草稿")
        editor.press("Home")
        editor.press("Shift+ArrowRight")
        assert b in sessions
        if not before:
            assert len(held)==1,(held,seen[before_count:])
            req,path=held[0]
            assert p.locator(".tcard-shell").count()==0
            if fail:
                req.abort()
                action=p.locator('.chat-panel [data-tools-load="retry"]')
                action.wait_for()
                expect(editor).to_be_focused()
                expect(editor).to_have_value("中文未发送草稿")
                action.click()
            else:
                req.fulfill(path=path)
        cap=p.locator(".chat-panel .tcard-capsule")
        cap.wait_for()
        expect(editor).to_have_value("中文未发送草稿")
        if not fail:
            expect(editor).to_be_focused()
            assert editor.evaluate("el=>[el.selectionStart,el.selectionEnd]")==[0,1]
        assert not writes
        body=p.locator(".chat-panel .message-flow").first
        expect(body).to_contain_text(f"摘要 {b:02}")
        assert f"摘要 {a:02}" not in body.inner_text()
        cap.press("Enter")
        more=p.locator(".chat-panel .tcard-card-ops button[aria-haspopup=dialog]").first
        more.press("Enter")
        menu=p.locator(".tcard-menu")
        menu.wait_for()
        p.wait_for_timeout(250)
        focused=menu.evaluate("n=>n.contains(document.activeElement)")
        if not before and not legacy:
            assert focused,"偏好入口未获得键盘焦点"
            assert menu.locator("[data-tool-preferences]").count()==1
            assert menu.get_by_role("switch").count()==6
            toggle=menu.get_by_role("switch").first
            toggle.click()
            again=menu.locator("[data-preference-retry]")
            again.wait_for()
            again.click()
            expect(again).to_have_count(0)
            assert len(writes)==2 and writes[0]==writes[1] and set(writes[0])=={"tool_card_section_defaults"},writes
            menu.evaluate("""el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',isComposing:true,bubbles:true}))""")
            expect(menu).to_be_visible()
            p.keyboard.press("Escape")
            expect(menu).not_to_be_visible()
            expect(more).to_be_focused()
        elif legacy and not before:
            assert not menu.locator("[data-tool-preferences]").count()
            assert focused,"兼容入口未收到键盘焦点"
            p.keyboard.press("Escape")
            expect(menu).not_to_be_visible()
            expect(more).to_be_focused()
        assert not errors and not blocked,(errors,blocked)
        return dict(case=name,imports=len(held),focused=focused,requests=len(writes),display=b,errors=errors,blocked=blocked)
    except BaseException:
        print(name,seen[before_count:][-24:] if "before_count" in locals() else seen,blocked,errors,writes,flush=True)
        p.screenshot(path=str(out/(name+".png")))
        raise
    finally:
        p.close()


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--before",action="store_true")
    args=parser.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        rows=[]
        checks=[{},{"legacy":True}] if args.before else [{},{"legacy":True},{"fail":True,"english":True}]
        for config in checks:
            row=run(browser,args.dist.resolve(),args.out,before=args.before,**config)
            print(row,flush=True)
            rows.append(row)
        browser.close()
    (args.out/"lazy-tools.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
