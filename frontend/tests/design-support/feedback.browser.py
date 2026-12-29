"""印笺 · 离线首屏交互基线；标注 --before 仅区分历史构建，不会注入样式。"""
from argparse import ArgumentParser
import hashlib
import json
from pathlib import Path
import re
import runpy
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

TESTS = Path(__file__).resolve().parents[1]
SUITE = runpy.run_path(str(TESTS / "sessions.browser.py"))
VIEWS = ((1440, 900), (860, 780), (718, 760), (640, 660))
MODES = {
    "paper": dict(color_scheme="light"),
    "night": dict(color_scheme="dark"),
    "quiet": dict(reduced_motion="reduce", color_scheme="dark"),
    "system": dict(forced_colors="active", contrast="more", color_scheme="light"),
}

STATE = """el => {
 const s=getComputedStyle(el), r=el.getBoundingClientRect(), hit=document.elementFromPoint(
   r.left+r.width/2,r.top+r.height/2);
 return {size:[r.width,r.height],layout:[s.width,s.height,el.offsetWidth,el.offsetHeight],hit:!!hit && el.contains(hit),
   key:el.matches(':focus-visible'),hover:el.matches(':hover'),active:el.matches(':active'),
   outline:[s.outlineStyle, s.outlineWidth, s.outlineColor],
   paint:[s.color,s.backgroundColor,s.boxShadow], icon:getComputedStyle(el.querySelector('svg')||el).transform,
   durations:s.transitionDuration, over:document.documentElement.scrollWidth-innerWidth,
   clipped:!!el.clientWidth&&el.scrollWidth>el.clientWidth+2};
}"""


def run(options):
    out = options.out.resolve()
    dist = options.dist.resolve()
    assert (dist / "index.html").is_file()
    out.mkdir(exist_ok=True, parents=True)
    name = "baseline" if options.before else "built"
    report = dict(bundle=dist.name, source=name, rows={}, screens={}, errors=[], timings={}, skipped=[])
    report["digest"] = hashlib.sha256((dist / "index.html").read_bytes()).hexdigest()
    q = report["rows"]
    script_errors = report["errors"]
    def save():
        (out / "feedback.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")

    def route(req):
        u = urlsplit(req.request.url)
        if u.hostname != "local.ui":
            return req.abort()
        if u.path.startswith("/api/"):
            if not populated:
                return req.fulfill(json=SUITE["base"](u.path, False))
            search = re.fullmatch(r"/api/turns/sessions/(\d+)/messages/search", u.path)
            if search:
                data = SUITE["catalog"][int(search[1])][1]
                hits = [dict(id=m["id"], turn_id=m["turn_id"], snippet=m["content"]["text"]) for m in data[-3::2]]
                return req.fulfill(json=dict(items=hits, has_more=False))
            return req.fulfill(json=SUITE["fixture"](u.path))
        item = (dist / unquote(u.path.lstrip("/"))).resolve()
        if item.is_relative_to(dist) and item.is_file():
            return req.fulfill(path=item)
        return req.abort()

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for mode, prefs in MODES.items():
            if options.mode and mode != options.mode:
                continue
            page = browser.new_page(viewport=dict(width=1440, height=900), service_workers="block", **prefs)
            page.route(re.compile(r"^https?://"), route)
            page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
            page.on("pageerror", lambda e: script_errors.append(str(e)[:180]))
            page.set_default_timeout(9500)
            loc = page.locator
            key = page.keyboard.press

            def open_page():
                page.goto("https://local.ui/index.html", timeout=90000)
                loc(".wb-shell").wait_for(timeout=30000)
                page.wait_for_timeout(500)
                print(mode, name, page.evaluate("document.documentElement.dataset.theme"), flush=True)

            def size(w=1440, h=900):
                page.set_viewport_size(dict(width=w, height=h))
                page.wait_for_timeout(245)

            def shot(stage):
                label = f"{mode}-{stage}-{page.viewport_size['width']}"
                page.wait_for_timeout(135)
                report["screens"][label] = page.evaluate("""() => ({
                    focus:document.activeElement.className,root:document.documentElement.scrollWidth-innerWidth,
                    theme:document.documentElement.dataset.theme,
                    reduced:matchMedia('(prefers-reduced-motion:reduce)').matches,
                    forced:matchMedia('(forced-colors:active)').matches
                })""")
                page.screenshot(path=str(out / (label + ".png")), animations="allow")
                save()

            def examine(label, target, optional=False):
                uid = f"{mode}-{label}-{page.viewport_size['width']}"
                if optional and not target.is_visible():
                    report["skipped"].append(uid)
                    return
                page.mouse.move(1, 1)
                page.evaluate("document.activeElement?.blur()")
                target.scroll_into_view_if_needed()
                page.wait_for_timeout(145)
                entry = q[uid] = {"idle": target.evaluate(STATE)}
                target.hover()
                page.wait_for_timeout(185)
                entry["hover"] = target.evaluate(STATE)
                page.mouse.down()
                page.wait_for_timeout(95)
                entry["press"] = target.evaluate(STATE)
                # 移开后释放，只取按压态，不激活按钮或触发提交。
                page.mouse.move(1, 1)
                page.mouse.up()
                key("Tab")
                target.focus()
                page.wait_for_timeout(180)
                entry["focus"] = target.evaluate(STATE)
                if not entry["focus"]["key"] or not entry["focus"]["hit"] or not entry["press"]["active"]:
                    print(uid, entry, flush=True)
                save()
                assert entry["focus"]["key"] and entry["focus"]["hit"] and entry["press"]["active"], uid
                assert all(not v["over"] for v in entry.values()), uid
                # 同一 90.75px 徽标在仅 Y 轴平移时，两个坐标相减可能落在 .75 两侧。
                # 按十分位先取整会错误报出 0.1px 跳变。布局值必须全等；另测未取整的绘制差。
                base = entry["idle"]
                assert all(v["layout"] == base["layout"] for v in entry.values()), uid
                assert all(abs(a-b)<1/64 for v in entry.values() for a,b in zip(v["size"],base["size"])), uid
                return entry

            populated = False
            open_page()
            loc(".wb-home .es-composer textarea").first.wait_for()
            badge = loc(".wb-home .es-badge")
            examine("badge", badge)
            before = badge.get_attribute("aria-label")
            key("ArrowRight")
            page.wait_for_function("a=>document.querySelector('.es-badge').ariaLabel!==a", arg=before)
            page.wait_for_timeout(500)
            assert loc('.es-dot[aria-current=true]').count() == 1
            key("Tab")
            assert loc('.es-dot:focus-visible').count() == 1
            shot("dots")
            examine("guide", loc(".wb-caption button"))
            draft = loc(".wb-steps button").last
            for w, h in VIEWS:
                size(w, h)
                examine("draft", draft)
                shot("draft")
                key("Enter")
                page.wait_for_function("() => !!document.activeElement.closest('.es-composer')")
                editor = loc(".es-composer textarea").first
                page.keyboard.insert_text("查漏补缺")
                assert editor.input_value() == "查漏补缺"
                editor.fill("")
            size()
            shot("input")
            save()
            page.close()
        browser.close()
    print(name, len(q), "controls", len(report["screens"]), "screens", len(script_errors), "errors")
    assert not script_errors, script_errors


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--before", action="store_true")
    parser.add_argument("--mode", choices=list(MODES))
    run(parser.parse_args())
