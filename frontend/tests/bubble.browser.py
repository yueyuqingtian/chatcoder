"""超长硬换行首帧、隐藏恢复与宽度改变：真实气泡、离线合成正文。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
from playwright.sync_api import sync_playwright


def run(dist, out):
    out.mkdir(exist_ok=True, parents=True)
    errors = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1140, "height": 740}, service_workers="block")

        def route(req):
            url = urlsplit(req.request.url)
            item = (dist / unquote(url.path.lstrip("/"))).resolve()
            if url.hostname != "local.ui" or not item.is_file() or not item.is_relative_to(dist):
                return req.abort()
            req.fulfill(path=item)

        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: errors.append("意外 WebSocket"))
        page.on("pageerror", lambda e: errors.append(str(e)[:200]))
        page.set_default_timeout(6500)
        page.goto("https://local.ui/performance.html?formatted=1&bubble=1", timeout=90000)
        text = page.get_by_role("textbox", name="测试输入")
        panel = page.locator('[data-test="bubble-probe"]')
        bubble = panel.locator(".ub-text")
        more = panel.get_by_role("button", name="展开全文")
        bubble.wait_for()
        assert not more.count()
        text.fill("多行\n" * 6 + "最后")
        more.wait_for()
        floor = bubble.evaluate("el=>el.clientHeight")
        more.click()
        panel.get_by_role("button", name="收起").click()
        more.wait_for()
        text.fill("甲" * 801)
        more.wait_for()
        text.fill("短文")
        more.wait_for(state="detached")
        panel.evaluate("el=>{el.style.display='none';el.style.width='165px'}")
        text.fill("阅读" * 50)
        page.wait_for_timeout(270)
        panel.evaluate("el=>el.style.display='block'")
        more.wait_for()
        page.wait_for_timeout(550)
        short = bubble.evaluate("el=>[el.clientHeight,el.scrollHeight]")
        assert short[0] < short[1], short
        panel.evaluate("el=>el.style.width='850px'")
        more.wait_for(state="detached")
        page.wait_for_timeout(420)
        wide = bubble.evaluate("el=>[el.clientHeight,el.scrollHeight]")
        assert abs(wide[0] - wide[1]) <= 1 and wide[0] <= floor+2, wide
        browser.close()
    result = {"errors": errors, "sixLines": floor, "narrow": short, "wide": wide, "hiddenRecovery": True}
    (out / "bubble.json").write_text(json.dumps(result, indent=2), encoding="utf8")
    print(result)
    assert not errors


if __name__ == "__main__":
    args = ArgumentParser()
    args.add_argument("dist", type=Path)
    args.add_argument("out", type=Path)
    opts = args.parse_args()
    run(opts.dist.resolve(), opts.out.resolve())
