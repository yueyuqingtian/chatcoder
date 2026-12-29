"""面向用户的 DOM、拷贝文本及盒子高度与完整富文本对照，完全离线。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
from playwright.sync_api import sync_playwright


def run(dist, out):
    out.mkdir(exist_ok=True, parents=True)
    errors, checks = [], []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1140, "height": 850}, service_workers="block")

        def route(req):
            url = urlsplit(req.request.url)
            item = (dist / unquote(url.path.lstrip("/"))).resolve()
            if url.hostname != "local.ui" or not item.is_file() or not item.is_relative_to(dist):
                return req.abort()
            req.fulfill(path=item)

        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: errors.append("意外 WebSocket"))
        page.on("pageerror", lambda e: errors.append(str(e)[:200]))
        page.set_default_timeout(7000)
        page.goto("https://local.ui/performance.html?formatted=1&proof=1", timeout=90000)
        text = page.get_by_role("textbox", name="测试输入")
        page.get_by_role("button",name="结束输出").click()
        page.locator('aside .md-body .md-p').wait_for()
        page.evaluate("document.fonts.ready.then(()=>true)")
        for width in (640, 1200):
            page.set_viewport_size({"width":width, "height":850})
            for raw in [
                *["#"*level + " 基础标题\n\n普通  正文。" for level in range(1,7)],
                "说明\n\n- 使用 1\n- 使用 2\n\n1. 任务\n2. 对比\n3. 结果",
                "前言。\n\n段落 A\n\n段落 B\n\n# 完成",
                "## 一\n\n- 文\n- 文\n\n## 二\n\n- 文\n- 文",
                "1. 甲\n2. 乙\n\n- 丙\n- 丁",
                "- 结果\n\n后文。" + "构造足够长的中文测试换行。" * 46,
                "第一段\n\n" + "\n".join(str(i) + ". 工作" for i in range(1,61)),
                "安全文字🌱\n\n## 完成🚲\n\n- ok\n- 测试",
            ]:
                text.fill(raw)
                result = page.evaluate("""async () => {
                  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
                  const a=document.querySelector('article .md-body'), b=document.querySelector('aside .md-body');
                  const project = node => [node.tagName,node.className,node.textContent, Array.from(node.children,project)];
                  return {native:a.dataset.textRenderer==='vue-outline',
                    equal:JSON.stringify(project(a))===JSON.stringify(project(b)),
                    copied:a.innerText===b.innerText,
                    est:Math.abs(a.getBoundingClientRect().height-b.getBoundingClientRect().height),
                    nodes:a.querySelectorAll('*').length};
                }""")
                assert all(result[k] for k in ("native","equal","copied")) and result["est"] < 1.1, (width, raw[:32], result)
                checks.append(dict(width=width, **result))
        for source,selector in [
            ("文字\n\n**强调**", ".md-strong"),
            ("说明\n\n1. 甲\n\n2. 乙", ".md-li .md-p"),
            ("段落\n\n- 甲\n  - 乙", ".md-li .md-li"),
            ("## 题\n\n公式 $x+2$", ".katex"),
            ("# 首页\n\n1. [x] 完成", "input[type=checkbox]"),
        ]:
            text.fill(source)
            page.locator("article .md-body " + selector).first.wait_for(state="attached")
            assert not page.locator('article [data-text-renderer="vue-outline"]').count()
        browser.close()
    result = {"errors":errors,"checks":checks,"fallback":5}
    (out / "semantic.json").write_text(json.dumps(result,indent=2),encoding="utf8")
    print("Vue vs 完整解析器：", len(checks), "一致，5 组回退通过")
    assert not errors


if __name__ == "__main__":
    args = ArgumentParser()
    args.add_argument("dist", type=Path)
    args.add_argument("out", type=Path)
    opts = args.parse_args()
    run(opts.dist.resolve(),opts.out.resolve())
