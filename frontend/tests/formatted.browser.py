"""压缩版的首载边界：本人造语料区分 Vue 纯文本、异步富文本、失败及恢复。"""
from argparse import ArgumentParser
import json
from pathlib import Path
import re
from urllib.parse import unquote, urlsplit
from playwright.sync_api import sync_playwright


def run(browser, dist, fail):
    page = browser.new_page(viewport={"width": 960, "height": 780}, service_workers="block")
    pending, requests, unexpected, errors = [], [], [], []
    page.on("pageerror", lambda e: errors.append(str(e)[:200]))
    page.set_default_timeout(9000)

    def route(req):
        url = urlsplit(req.request.url)
        path = (dist / unquote(url.path.lstrip("/"))).resolve()
        if url.hostname != "local.ui" or not path.is_file() or not path.is_relative_to(dist):
            unexpected.append(url.path[:80])
            return req.abort()
        if path.name.startswith("RichMarkdown-") and path.suffix == ".js":
            pending.append((req, path))
            requests.append(path.name)
            return
        req.fulfill(path=path)

    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: errors.append("意外 WebSocket"))
    page.goto("https://local.ui/performance.html?formatted=1", timeout=60000)
    article = page.locator('article[data-test="formatted-probe"]')
    text = page.get_by_role("textbox", name="测试输入")
    article.get_by_text("原生文字").wait_for()
    assert article.locator('[data-text-renderer="vue"]').count() == 1 and not requests
    source = "## 示例\n\n<strong>原样</strong>\n\n**重点**"
    text.fill(source)
    wait = article.locator('[data-rich-state="loading"]')
    wait.wait_for()
    assert wait.text_content() == source and article.locator("strong").count() == 0
    for _ in range(40):
        if pending:
            break
        page.wait_for_timeout(25)
    assert len(pending) == 1, requests
    req, path = pending.pop()
    if fail:
        req.abort()
        fallback = article.locator('[data-rich-state="failed"]')
        fallback.wait_for()
        assert fallback.text_content() == source and article.locator("strong").count() == 0
    else:
        req.fulfill(path=path)
        article.locator("h2").wait_for()
        article.locator("strong").wait_for()
        assert article.locator("strong").all_text_contents() == ["重点"]
        assert "<strong>原样</strong>" in article.text_content()
        # 未闭合代码块、封块后正常高亮、流结束后公式与 GFM 表格。
        text.fill("```js\nconst a = 42")
        article.get_by_text("const a = 42", exact=False).first.wait_for()
        source = "```js\nconst a = 42\n```\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 2 |\n\n$x^2$"
        text.fill(source)
        article.locator("table").wait_for()
        page.get_by_role("button", name="结束输出").click()
        article.locator(".katex").first.wait_for()
        article.locator(".hljs-keyword").first.wait_for()
        assert article.locator("table").count() == 1 and article.locator(".md-body .md-body").count() == 0
        page.get_by_role("button", name="开始输出").click()
        text.fill("**恢复输出**")
        article.get_by_text("恢复输出").wait_for()
    text.fill("再次回到原生")
    article.get_by_text("再次回到原生").wait_for()
    assert article.locator('[data-text-renderer="vue"]').count() == 1
    page.close()
    assert not unexpected and not errors and len(requests) == 1, (unexpected, errors, requests)
    return {"simulateFailure": fail, "chunkRequests": requests, "vueBeforeAndAfter": True,
            "preservedLiteral": True, "errors": errors, "unexpected": unexpected}


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        results = [run(browser, args.dist.resolve(), fail) for fail in (False, True)]
        browser.close()
    args.out.mkdir(exist_ok=True, parents=True)
    (args.out / "formatted.json").write_text(json.dumps(results, indent=2), encoding="utf8")
    print(results)
