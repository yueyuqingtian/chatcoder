"""普通入口系统行：过长切换说明、目标续跑、后台命令回执、工作流通知。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
LABEL = "切换到模型 monthly-harbor-" + "workspace_" * 19 + "R11"
NOTICE = "工作流 校对凭据已完成，等待确认。\n" + "归档验证 1234\n" * 30 + "末行保留"


def run(browser, dist, out, before=False, legacy=False):
    turns, rows = base["history"](30)
    user, text = rows[-2:]
    system = dict(user, msg_type="system", sender_type="system", sender_id=None)
    base["catalog"][30] = (turns[-1:], [
        dict(system, id=300001, turn_id=None, content={"text": "接续旧任务"}),
        dict(user, id=300002),
        dict(system, id=300003, content={"text": LABEL}),
        dict(user, id=300004, content={"text": "内部指令甲", "goal_continuation": True, "goal_turn": 3}),
        dict(user, id=300005, content={"text": "内部指令乙", "subagent_wakeup": True,
                                      "wakeup_reason": "bg_command_done"}),
        dict(user, id=300006, content={"text": "[系统通知] " + NOTICE, "workflow_wakeup": True}),
        dict(text, id=300007),
    ])
    errors, sizes = [], []

    def route(r):
        url = urlsplit(r.request.url)
        if url.hostname != "local.ui" or r.request.method != "GET":
            errors.append("unexpected request")
            return r.abort()
        if url.path.startswith("/api/"):
            return r.fulfill(json=base["fixture"](url.path))
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            return r.fulfill(path=item)
        return r.abort()

    def connect(ws):
        def incoming(data):
            if json.loads(data)["event"] == "sync.request":
                ws.send(json.dumps(dict(seq=0, event="sync.response", payload={"current_seq": 0})))
        ws.on_message(incoming)

    page = browser.new_page(viewport={"width": 1260, "height": 870}, service_workers="block")
    en = args.english and not before and not legacy
    if args.english:
        page.add_init_script("""localStorage.setItem('chatcoder.theme','dark');
              localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language:'en'}));""")
    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), connect)
    page.on("pageerror", lambda error: errors.append(str(error)[:150]))
    page.set_default_timeout(6000)
    try:
        page.goto("https://local.ui/index.html" + ("?legacy=1" if legacy else ""), timeout=90000)
        page.locator(".sb-session-title").filter(has_text="工作记录 30").first.click()
        flow = page.locator(".chat-panel .message-flow").first
        expect(flow).to_contain_text("摘要 30 轮次 50 已保存。")
        expect(flow).to_contain_text("接续旧任务")
        # 已完成轮次默认只显示汇报；通过真实折叠条展开过程中的系统行。
        flow.get_by_text("工作过程", exact=True).first.click()
        expect(flow).to_contain_text("Goal resumed · Round 3" if en else "目标续跑 · 第 3 轮")
        expect(flow).to_contain_text("Background command finished. Resuming" if en else "后台命令已完成，继续执行")
        assert "内部指令" not in flow.inner_text()
        label = flow.locator(".turn-divider-text").filter(has_text="monthly-harbor")
        notice = flow.locator(".wf-notice-row")
        expect(notice).to_be_visible()
        expect(notice).to_contain_text("校对凭据已完成")
        expect(label).to_have_text(LABEL)
        for width in (1260, 640, 390, 320):
            page.set_viewport_size({"width": width, "height": 870})
            page.emulate_media(reduced_motion="reduce" if width < 640 else "no-preference")
            page.wait_for_timeout(360)
            sizes.append(label.evaluate("""(label,w)=>{
              const row=label.closest(".turn-item-divider"),flow=row.closest(".message-flow");
              const box=row.getBoundingClientRect(),text=label.getBoundingClientRect(),line=flow.getBoundingClientRect();
              return {width:w, host:box.width, height:box.height, overflow:flow.scrollWidth-flow.clientWidth,
                labelOverflow: Math.max(0,line.left-text.left,text.right-line.right),
                native:row.dataset.transcriptSystem === 'vue'};
            }""", width))
            if not legacy and not before:
                expect(notice).to_contain_text("Workflow" if en else "工作流")
                line_button = flow.locator(".turn-item-divider").filter(has_text="monthly-harbor").locator(".wb-line-more")
                expect(line_button).to_be_visible()
                expect(line_button).to_have_attribute("aria-label", "Read full label" if en else "展开完整说明")
                line_button.focus()
                line_button.press("Space")
                expect(line_button).to_have_attribute("aria-expanded", "true")
                sizes[-1]["fullLabel"] = label.evaluate("""n=>n.scrollHeight<=n.clientHeight+1
                    && n.scrollWidth<=n.clientWidth+1 && getComputedStyle(n).whiteSpace !== 'nowrap'""")
                assert sizes[-1]["fullLabel"], sizes
                line_button.press("Escape")
                expect(line_button).to_have_attribute("aria-expanded", "false")
                expect(line_button).to_be_focused()
                expect(flow.locator("[data-transcript-system=vue]")).to_have_count(5)
            notice.focus()
            notice.press("Enter")
            expect(notice).to_have_attribute("aria-expanded", "true")
            body = flow.locator(".wf-notice-body")
            expect(body).to_be_visible()
            assert body.text_content() == NOTICE
            page.wait_for_timeout(280)
            sizes[-1]["bodyOverflow"] = body.evaluate("b=>b.scrollWidth-b.clientWidth")
            sizes[-1]["scrollable"] = body.evaluate("b=>b.scrollHeight>b.clientHeight")
            if not legacy and not before:
                assert notice.get_attribute("aria-controls") == body.get_attribute("id") and body.get_attribute("id")
                notice.press("Tab")
                expect(body).to_be_focused()
                body.press("Escape")
            else:
                notice.press("Space")
            expect(notice).to_have_attribute("aria-expanded", "false")
            expect(notice).to_be_focused()
            page.wait_for_timeout(400)
            if width in (1260, 320):
                page.screenshot(path=out/f"system-{width}-{'legacy' if legacy else 'default'}.png")
        data = {"sizes": sizes, "errors": errors, "before": before, "legacy": legacy}
        print(data, flush=True)
        return data
    except BaseException:
        print("failed", errors, page.locator("body").inner_text()[-520:])
        page.screenshot(path=out/"system-failed.png")
        raise
    finally:
        page.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--before", action="store_true")
    parser.add_argument("--english", action="store_true")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as main:
        browser = main.chromium.launch(headless=True)
        try:
            cases = [run(browser, args.dist.resolve(), args.out, args.before, legacy) for legacy in (False, True)]
        finally:
            browser.close()
    (args.out / "live-system.json").write_text(json.dumps(cases, indent=2), encoding="utf8")
    for case in cases:
        assert not case["errors"]
        assert all(row["scrollable"] and row["bodyOverflow"] <= 1 for row in case["sizes"])
        if not args.before and not case["legacy"]:
            assert all(row["native"] and row["labelOverflow"] <= 1 and row["overflow"] <= 1 for row in case["sizes"])
