"""在离线夹具中验证真实显示扩展、上下文服务、禁用、重新注册及进行中取消。"""
from argparse import ArgumentParser
import json
from pathlib import Path
import re
from urllib.parse import unquote, urlsplit
from playwright.sync_api import sync_playwright


def run(dist, dest):
    assert (dist / "performance.html").is_file()
    dest.mkdir(exist_ok=True, parents=True)
    errors, calls = [], []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 920, "height": 640}, service_workers="block")

        def route(req):
            url = urlsplit(req.request.url)
            path = (dist / unquote(url.path.lstrip("/"))).resolve()
            if url.hostname != "local.ui" or not path.is_file() or not path.is_relative_to(dist):
                calls.append(url.path[:80])
                return req.abort()
            return req.fulfill(path=path)

        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: errors.append("意外 WebSocket"))
        page.on("pageerror", lambda error: errors.append(str(error)[:200]))
        page.set_default_timeout(6000)
        page.goto("https://local.ui/performance.html?settings-card=1", timeout=60000)
        card = page.locator('[data-slot="settings.general.group.display.item"]')
        switch = page.get_by_role("switch", name="显示检查卡片")
        card.wait_for(timeout=30000)
        assert card.get_attribute("data-dsh-release") == "dsh-v0.3.0-rc.2"
        assert card.count() == 1
        assert not card.get_attribute("data-plugin")
        assert card.locator('[data-slot-item="chatcoder.display"][data-plugin="@chatcoder/display-card"]').count() == 1
        button = card.get_by_role("button", name="检查显示")
        button.click()
        card.get_by_text("1401 × 902 · 深色 · 系统已减少动态效果").wait_for()
        steps = [page.evaluate("displayStats()")]
        assert steps[-1] == dict(reads=1, mounted=1, unmounted=0, aborted=0)
        switch.click()
        card.wait_for(state="detached")
        page.wait_for_function("displayStats().unmounted === 1")
        steps.append(page.evaluate("displayStats()"))
        switch.click()
        button.wait_for()
        assert card.count() == 1
        assert "1401" not in card.inner_text()
        steps.append(page.evaluate("displayStats()"))
        button.click()
        page.wait_for_function("displayStats().reads === 2")
        switch.click()
        page.wait_for_function("displayStats().aborted === 1")
        steps.append(page.evaluate("displayStats()"))
        assert steps[-1] == dict(reads=2, mounted=2, unmounted=2, aborted=1)
        page.reload()
        switch.wait_for()
        assert not card.count()
        assert page.evaluate("displayStats().mounted") == 0
        switch.click()
        button.wait_for()
        steps.append(page.evaluate("displayStats()"))
        assert card.count() == 1 and not steps[-1]["reads"]
        browser.close()

    result = {"errors": errors, "unexpected": calls, "steps": steps}
    (dest / "display.json").write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
    print(result)
    assert not calls and not errors


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("dest", type=Path)
    args = parser.parse_args()
    run(args.dist.resolve(), args.dest.resolve())
