"""真实工作台懒加载：阻滞本地对话模块，换会话并选中文字，验证迟到视图不展示旧内容。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json, re, runpy
from playwright.sync_api import sync_playwright, expect

fixture = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))["fixture"]


def run(browser, dist, legacy, fail, check_frame, retry):
    blocked, seen, delayed, errors, writes, switches = [], [], [], [], [], []
    def route(req):
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            blocked.append(url.hostname)
            return req.abort()
        if url.path.startswith("/api/"):
            if req.request.method != "GET":
                writes.append(req.request.method + ":" + url.path)
            payload = fixture(url.path)
            if re.fullmatch(r"/api/turns/sessions/\d+", url.path):
                payload = [{**row, "has_write_records": False} for row in payload]
                switches.append(int(url.path.split("/")[-1]))
            return req.fulfill(json=payload)
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        if item.suffix == ".js":
            seen.append(item.name)
            if re.fullmatch(r"messageViews(?:Retry)?-[\w_-]+\.js", item.name):
                delayed.append((req, item))
                return
        return req.fulfill(path=item)

    page = browser.new_page(viewport={"width": 1560, "height": 920}, service_workers="block")
    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: errors.append(str(e)[:110]))
    page.set_default_timeout(13000)
    try:
        page.goto("https://local.ui/index.html" + ("?legacy=1" if legacy else ""), timeout=75000)
        page.locator(".es-composer textarea").first.wait_for()
        page.locator(".sb-project-name").first.wait_for()
        page.wait_for_timeout(200)
        assert not delayed and not any(n.startswith("ReaderPort-") for n in seen), seen
        before = len(seen)
        titles = page.locator(".sb-session-title")
        if not titles.count():
            page.locator(".sb-project-name").first.click()
        first = titles.nth(0)
        second = titles.nth(1)
        sid_a, sid_b = [int(re.search(r"\d+", row.inner_text())[0]) for row in (first, second)]
        first.click()
        expect(page.locator('[data-message-loader="loading"]')).to_be_visible()
        second.click()
        for _ in range(180):
            if delayed and sid_b in switches:
                break
            page.wait_for_timeout(30)
        assert len(delayed) == 1 and sid_b in switches, (seen, switches)
        box = page.locator(".chat-panel textarea.composer-input").first
        if check_frame:
            expect(page.locator('.chat-panel[data-session-frame="vue"]')).to_have_count(0 if legacy else 1)
            for key in ("composer", "flow"):
                expect(page.locator(".chat-panel > .chat-panel-" + key)).to_have_count(1)
        draft = "换到第二份未发送草稿"
        box.fill(draft)
        box.press("Home")
        box.press("Shift+ArrowRight")
        selection = lambda:box.evaluate("el=>[el.selectionStart,el.selectionEnd]")
        assert selection() == [0, 1]
        if check_frame:
            box.evaluate("el=>{window.initialBox=el;window.initialColumn=el.closest('.chat-panel');}")
            page.set_viewport_size(dict(width=386, height=720))
            page.wait_for_timeout(360)
            page.set_viewport_size(dict(width=1480, height=880))
            page.wait_for_timeout(350)
        writes_before = list(writes)
        req, path = delayed[0]
        if fail:
            req.abort()
            expect(page.locator('[data-message-loader="failed"]')).to_be_visible()
            assert not page.locator(".chat-panel .message-flow").count()
        else:
            req.fulfill(path=path)
            flow = page.locator(".chat-panel .message-flow").first
            expect(flow.get_by_text(f"摘要 {sid_b:02} 轮次 50", exact=False).first).to_be_visible()
            assert f"摘要 {sid_a:02} 轮次" not in flow.inner_text()
            expect(page.locator("[data-message-loader]")).to_have_count(0)
        page.wait_for_timeout(300)
        expect(box).to_be_focused()
        expect(box).to_have_value(draft)
        assert selection() == [0, 1]
        assert not errors and not blocked and writes == writes_before, (errors, blocked, writes)
        assert not [n for n in seen if n.startswith("ReaderPort-")], seen
        if check_frame:
            assert box.evaluate("el=>el===window.initialBox && el.closest('.chat-panel')===window.initialColumn")
        if fail and retry:
            page.locator('[data-message-loader="failed"] button').click()
            for _ in range(70):
                if len(delayed) == 2: break
                page.wait_for_timeout(40)
            assert len(delayed) == 2, "retry did not request a fresh module"
            req, path = delayed[1]
            assert path != delayed[0][1]
            req.fulfill(path=path)
            flow = page.locator(".chat-panel .message-flow").first
            expect(flow.get_by_text(f"摘要 {sid_b:02} 轮次 50",exact=False).first).to_be_visible()
            expect(box).to_have_value(draft)
            assert not errors and not blocked and writes == writes_before
        else:
            assert len(delayed) == 1
        return dict(legacy=legacy, checkFrame=check_frame, retry=fail and retry, failedLoad=fail, initialScripts=before, chunkReads=len(delayed),
                    sidA=sid_a, sidB=sid_b, focused=True, selection=selection(), lateWrites=0, errors=errors)
    except BaseException:
        print("errors", errors, "blocked", blocked, "scripts", seen[-15:], "switches", switches,
              "writes", writes, "view", page.locator("body").inner_text()[:380], flush=True)
        raise
    finally:
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--check-frame", action="store_true")
    parser.add_argument("--retry", action="store_true")
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True)
        rows = []
        for legacy, fail in [(False, False), (True, False), (False, True)]:
            row = run(b, args.dist.resolve(), legacy, fail, args.check_frame, args.retry)
            print(row, flush=True)
            rows.append(row)
        b.close()
    (args.out/"lazy-messages.json").write_text(json.dumps(rows,indent=2),encoding="utf8")
