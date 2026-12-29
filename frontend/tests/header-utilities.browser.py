"""标题栏两条受审列表的真实入口。使用无网络浏览器和合成窗口回调，不启动任何实际终端。"""
from pathlib import Path
from playwright.sync_api import expect
import json
import runpy
import sys

if not __debug__:
    raise SystemExit("不得关闭校验")

root = Path(__file__).resolve().parent
panel = runpy.run_path(str(root / "panels/panel_fixture.py"))
fake = runpy.run_path(str(root / "design-support/terminal-lifetime.browser.py"))["FAKE"]
ordinary = "--ordinary" in sys.argv
if ordinary:
    sys.argv.remove("--ordinary")


def exercise(legacy):
    with panel["open_panel"]("files", lambda *_: None, ordinary=ordinary, legacy=legacy) as context:
        page = context.page
        page.evaluate(fake)
        tabs = context.panel.locator('.rp-tabs [data-panel-key="terminal"][role=tab]')
        tools = page.locator('[data-session-utility="terminal"]')
        actions = page.locator('[data-session-action="reader"]')
        titles = page.locator(".sb-session-title")
        title = titles.first.inner_text().strip()
        sid = str(int(title.split()[-1]))
        menu = page.locator(".titlebar-more-btn")
        expect(tools).to_have_count(0 if legacy else 1)
        button = page.locator(".titlebar-right > button.titlebar-btn").last if legacy else tools
        if not legacy:
            expect(button).to_have_attribute("data-session-id", sid)
            expect(actions).to_have_count(0)
            menu.click()
            expect(actions).to_have_attribute("data-session-id", sid)
            expect(tools).to_have_count(1)
            assert not actions.locator('[data-session-utility]').count()
            page.keyboard.press("Escape")
            expect(actions).to_have_count(0)
        initial = button.element_handle()
        assert initial and initial.is_visible()
        other = titles.nth(1)
        next_sid = str(int(other.inner_text().strip().split()[-1]))
        assert next_sid != sid
        other.click()
        if not legacy:
            expect(button).to_have_attribute("data-session-id", next_sid)
            assert not initial.evaluate("el=>el.isConnected")
            initial.evaluate("el=>el.click()")
            page.wait_for_timeout(120)
            assert not page.evaluate("probe.state().requests.length")
            menu.click()
            expect(actions).to_have_attribute("data-session-id", next_sid)
            page.keyboard.press("Escape")
            expect(actions).to_have_count(0)
        expect(button).to_be_visible()
        button.press("Enter")
        page.wait_for_function("()=>probe.state().pending===1")
        expect(tabs).to_have_count(1)
        tabs.last.locator(".rp-tab-close").press("Enter")
        expect(tabs).to_have_count(0)
        page.evaluate("probe.give(7081)")
        page.wait_for_function("()=>probe.state().released.length===1")
        state = page.evaluate("probe.state()")
        assert len(state["requests"]) == 1 and state["writes"] == 0
        assert state["released"] == [7081] and state["pending"] == 0
        return dict(legacy=legacy, sid=sid, target=next_sid, entries=tools.count(),
                    late=state["released"], requests=len(state["requests"]), writes=state["writes"])


rows = [exercise(False), exercise(True)]
out = Path(sys.argv[2]) / "header.json"
out.write_text(json.dumps(dict(ordinary=ordinary, results=rows), indent=2), encoding="utf8")
print(rows)
