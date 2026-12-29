"""plan-20261216-letterpress：在完全离线的 Chromium 上按相同路径拍摄前、后两个版本。
python -B -X utf8 frontend/tests/design/book.browser.py <dist> <out> [--before] [--home]
"""
from argparse import ArgumentParser
from pathlib import Path
import json
import re
import runpy
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

api = runpy.run_path(str(Path(__file__).resolve().parents[1] / "workbench.browser.py"))["api"]

MEASURE = """() => {
 const body = document.querySelector('.app-center');
 const box = (query) => {
   let target = body.querySelector(query); if (!target) return null;
   let {left, top, width, height} = target.getBoundingClientRect();
   return [left,top,width,height].map(Math.round);
 };
 const clips = Array.from(body.querySelectorAll('button, .print-step-copy, .wb-steps .n-button__content'))
   // 邮票的活动印签故意越出纸面；不把装饰的探出量当作按钮文案截断。
   .filter(x => !x.closest('.es-badge-wrap') && x.clientWidth && x.clientHeight && (x.scrollWidth>x.clientWidth+2 || x.scrollHeight>x.clientHeight+3))
   .map(x => x.dataset.page || x.innerText.slice(0,24)).filter(Boolean).slice(0,8);
 return {rootOverflow: document.documentElement.scrollWidth - innerWidth,
   paneOverflow:body.scrollWidth - body.clientWidth, theme:document.documentElement.dataset.theme,
   firstStep: box('.wb-steps button'), composer:box('.es-composer .composer'), clips,
   heatBelowFold: Math.ceil(Math.max(0, (body.querySelector('.es-usage-foot')?.getBoundingClientRect().bottom ?? 0)
     - (body.querySelector('.es-hero')?.getBoundingClientRect().bottom ?? 0))),
   alerts: [...body.querySelectorAll('[role=alert]')].map(x=>x.innerText.slice(0,55)).filter(Boolean),
   motion:document.getAnimations().filter(a=>/^print-/.test(a.animationName)).map(a=>a.animationName)};
}"""

def run(dist, out, before, home_only):
    assert (dist / "index.html").is_file()
    out.mkdir(exist_ok=True, parents=True)
    errors, report, startup = [], {}, []

    def route(req):
        u = urlsplit(req.request.url)
        if u.hostname != "local.ui":
            return req.abort()
        if u.path == "/api/upload":
            return req.fulfill(json=dict(file_id="draft", filename="notes.txt", path="draft/notes.txt",
                                         url="/api/uploads/draft/notes.txt", size=13, mime_type="text/plain", type="text"))
        if u.path.startswith("/api/"):
            return req.fulfill(json=api(u.path, False))
        item = (dist / unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True)
        page = b.new_page(viewport={"width": 1440, "height": 900}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:240]))
        page.set_default_timeout(6500)
        page.add_init_script("""new MutationObserver((_, observer) => {
          if (!document.querySelector('.wb-home .es-composer textarea')) return;
          performance.mark('editor-ready'); observer.disconnect();
        }).observe(document,{childList:true,subtree:true})""")

        def shot(name, delay=320):
            page.wait_for_timeout(delay)
            report[name] = page.evaluate(MEASURE)
            page.screenshot(path=str(out / (name + ".png")), animations="allow", timeout=12000)
            if any(report[name][key] for key in ("alerts", "rootOverflow", "paneOverflow", "clips", "heatBelowFold")):
                print(name, report[name], flush=True)

        def size(w=1440, h=900):
            page.set_viewport_size({"width":w, "height":h})

        def start():
            page.goto("http://local.ui/index.html", wait_until="load", timeout=90000)
            page.locator(".wb-home .es-composer textarea").first.wait_for(timeout=30000)
            page.wait_for_timeout(220)
            startup.append(page.evaluate("""() => Object.fromEntries(performance.getEntries()
              .filter(x=>['editor-ready','first-contentful-paint'].includes(x.name))
              .map(x=>[x.name,Math.round(x.startTime)]))"""))

        start()
        shot("home", 600)
        for w, h in [(640, 660), (960, 720), (1240, 760), (1920, 1080)]:
            size(w, h)
            shot("home-" + str(w))
        size()
        steps = page.locator(".wb-steps")
        steps.get_by_role("button", name="描述任务", exact=True).click()
        page.wait_for_function("() => !!document.activeElement.closest('.es-composer')")
        page.keyboard.insert_text("统计本项目中尚未覆盖的测试路径")
        shot("draft")
        editor = page.locator(".es-composer textarea").first
        if not before:
            draft = "\n".join(["先读取项目说明，列出尚未覆盖的测试路径。", "1. 按模块分组。", "2. 标记优先级。",
                               "3. 对比输入窗口在展开、收起与伸缩时的表现。", "4. 写清复现步骤。", "5. 不要改动源文件。"])
            editor.fill(draft)
            page.locator('.es-composer input[type="file"]').first.set_input_files(dict(
                name="notes.txt", mimeType="text/plain", buffer=b"example notes"))
            attachment = page.get_by_role("button", name="移除附件 notes.txt")
            attachment.wait_for()
            for w,h in [(640,660), (1050,745), (640,660)]:
                size(w,h)
                page.wait_for_timeout(300)
                assert editor.input_value() == draft and attachment.is_visible()
            # 真实 Tab 路径：第三步之后是用量维度而不是额外的占位控件。
            steps.get_by_role("button", name="描述任务", exact=True).focus()
            page.keyboard.press("Tab")
            page.wait_for_function("() => !!document.activeElement.closest('.es-usage-head')")
            focus_visible = """() => {
              const el = document.activeElement.getBoundingClientRect()
              const host = document.querySelector('.es-hero').getBoundingClientRect()
              const composer = document.querySelector('.es-composer').getBoundingClientRect()
              return el.top>=host.top-1 && el.bottom<=host.bottom+1 && host.bottom<=composer.top+1
            }"""
            page.wait_for_function(focus_visible)
            hero = page.locator('.es-hero')
            hero.hover()
            page.mouse.wheel(0, 2600)
            page.wait_for_function("""() => {
              const foot = document.querySelector('.es-usage-foot').getBoundingClientRect()
              const hero = document.querySelector('.es-hero').getBoundingClientRect()
              return foot.top>=hero.top && foot.bottom<=hero.bottom+1
            }""")
            assert page.locator(".es-heat").get_attribute("tabindex") in (None, "-1")
            assert page.evaluate(focus_visible), "日历最后一行与已聚焦的用量维度按钮无法同时看到"
            page.wait_for_function("""draft => {
              const data = JSON.parse(localStorage.getItem('chatcoder.composer-drafts') || '{}').home
              return data?.text === draft && data?.attachments?.length === 1
            }""", arg=draft)
            shot("attachment-final")
            attachment.click()
            size()
        editor.fill("")
        if not before:
            # 等两次原生防抖写入完成再刷新，否则上次的多行草稿会被当成默认首屏。
            page.wait_for_function("""() => {
              const data = JSON.parse(localStorage.getItem('chatcoder.composer-drafts') || '{}').home
              return !data?.text && !data?.attachments?.length
            }""")
            assert steps.locator('[aria-current=step]').count() == 1
            assert steps.locator('.print-step-copy').count() == 3
            assert page.locator('.es-usage[data-activity="empty"]').count() == 1
            assert "使用模型后" in page.locator(".es-usage-foot").inner_text()
            page.locator('.es-usage-head').get_by_text('会话', exact=True).click()
            page.locator(".es-usage-foot").get_by_text(re.compile("新建会话后")).wait_for()
        for theme in ["dark", "light"]:
            page.emulate_media(color_scheme=theme, reduced_motion="reduce")
            start()
            page.locator(f'html[data-theme="{theme}"] .wb-home').wait_for()
            shot("home-" + theme)
            assert not report["home-" + theme]["motion"]
        page.emulate_media(forced_colors="active", reduced_motion="reduce")
        steps.get_by_role("button", name="连接模型", exact=True).focus()
        shot("home-contrast")
        page.emulate_media(forced_colors="none", reduced_motion="no-preference")
        if not home_only:
            nav = page.locator(".wb-primary")
            for view in ["scheduled", "skills", "chat", "search"]:
                nav.locator('[data-nav="' + view + '"]').click()
                shot("nav-" + view, 480)
            page.keyboard.press("Escape")
            page.get_by_role("button", name="连接模型", exact=True).click()
            menu = page.locator(".wb-settings")
            menu.wait_for()
            items = menu.locator("button[data-page]").evaluate_all("els => els.map(x=>x.dataset.page)")
            for key in items:
                assert re.fullmatch(r"[a-zA-Z0-9_-]+", key)
                menu.locator('[data-page="' + key + '"]').click()
                menu.locator('[data-page="' + key + '"][aria-current="page"]').wait_for()
                shot("page-" + key, 500)
                size(640, 660)
                shot("narrow-" + key)
                size()
                menu.wait_for()
            menu.locator(".sb-back-item").click()
        page.locator(".wb-home").wait_for()
        page.get_by_role("button", name="收起引导", exact=True).click()
        page.locator(".wb-actions").wait_for()
        shot("return")
        b.close()
    print("静态首屏", startup, "视图", len(report), "页面错误", errors[:3])
    (out / "book.json").write_text(json.dumps(dict(startup=startup, shots=report, errors=errors),
                                              ensure_ascii=False, indent=2), encoding="utf8")
    assert not errors
    assert not any(row["rootOverflow"] for row in report.values())
    if not before:
        assert not any(row["clips"] or row["heatBelowFold"] for name,row in report.items() if name.startswith("home"))

if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--before", action="store_true")
    p.add_argument("--home", action="store_true")
    a = p.parse_args()
    run(a.dist.resolve(), a.out.resolve(), a.before, a.home)
