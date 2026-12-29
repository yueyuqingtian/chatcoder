"""真实工作台 + 合成会话。采集原始 PNG 的背景主色与可操作状态；不重绘图片。"""
from argparse import ArgumentParser
from io import BytesIO
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from PIL import Image
from playwright.sync_api import sync_playwright

test = Path(__file__).resolve()
states = runpy.run_path(str(test.with_name("room-progress.browser.py")))
suite = runpy.run_path(str(test.parents[1] / "sessions.browser.py"))
room = states["fixture"]
bounds = {"width": 1440, "height": 900}
layers = {
    "left": ".sidebar", "selected": ".sb-session:has([aria-current=page])", "setup": ".co-launch",
    "stage": ".co-workspace,.chat-panel", "flow": ".co-flow,.message-flow", "right": ".co-wb,.app-pane-right,.right-panel", "empty": ".co-empty-card", "starter": ".co-starter-btn",
    "choice": ".co-route-choice>.btn[aria-pressed=false]", "chosen": ".co-route-choice>.btn[aria-pressed=true]",
    "member": ".co-mcard", "textbox": ".composer-main", "input": ".composer-input", "bubble": ".turn-user-bubble",
    "step": ".co-round-bar", "dial": ".tcard-capsule", "queue": ".co-queue", "prompt": ".co-launch-tools button",
    "submit": ".co-submit .btn-primary", "selectedButton": ".co-row-hit[aria-current=page],.sb-session-title[aria-current=page]",
    "top": ".co-head,.titlebar", "hint": ".cc-under", "status": ".co-round-brief",
}
probe = """e=>{
 const b=e.getBoundingClientRect(),s=getComputedStyle(e),a=e.closest('.sb-session')||e;
 const hit=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);
 return {rect:[b.left,b.top,b.right,b.bottom].map(Math.round),color:s.color,bg:s.backgroundColor,
   border:s.borderTopColor,outline:s.outline,shadow:s.boxShadow,hover:e.matches(':hover'),
   focus:e.matches(':focus-visible'),hit:e.contains(hit),selected:e.getAttribute('aria-current'),
   parentBG:getComputedStyle(a).backgroundColor, overflow:e.scrollWidth-e.clientWidth};
}"""


def chat(browser, dist, world):
    for rank, title in enumerate(["整理阅读器的书签交互", "封面与排版", "核对字号和字重", "列表页留白", "深色阅读体验"]):
        suite["sessions"][-1-rank]["title"] = title
    lines = [
        "阅读器里的书签应该存在哪里？", "先按书籍和章节分组，保存段落编号。用户下次打开时，直接回到上次阅读的位置。",
        "如果切换字体大小呢？", "字号会改变每一页能排下的字数。把位置记在段落上，再在新布局里找到它，就不必依赖原页码。",
        "再补一个容易遗漏的场景。", "试试删除已经收藏的章节。保留这枚书签，提示读者章节已移除，让他们自己决定是否清理。",
        "把这项加入验收清单。", "已整理成三项：重开后恢复位置、字号变化不漂移、章节删除后保留提示。",
    ]
    for _, history in suite["catalog"].values():
        for line, msg in zip(lines, history[-len(lines):]):
            msg["content"]["text"] = line
    errors, calls = [], []
    page = browser.new_page(viewport=bounds, color_scheme="dark", reduced_motion="reduce", service_workers="block")
    page.set_default_timeout(12000)

    def route(req):
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui" or req.request.method != "GET":
            errors.append(req.request.method + " " + url.path)
            return req.abort()
        if url.path.startswith("/api/"):
            calls.append(dict(method="GET", path=url.path))
            return req.fulfill(json=suite["fixture"](url.path))
        item = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        return req.fulfill(path=item)

    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
    page.on("pageerror", lambda e: errors.append(str(e)[:180]))
    if world:
        page.add_init_script("localStorage.setItem('chatcoder.world'," + json.dumps(world) + ")")
    page.goto("https://local.ui/index.html", timeout=90000)
    page.locator(".wb-shell").wait_for(timeout=30000)
    page.wait_for_timeout(730)
    if not page.locator(".sb-session-title").count():
        page.locator(".sb-project-name").first.click()
    page.locator(".sb-session-title").first.click()
    page.locator(".chat-panel .message-flow").get_by_text(re.compile("已整理成三项")).first.wait_for()
    return page, errors, calls


def main(config):
    dist = config.dist.resolve()
    out = config.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    result = {}
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for scenario in config.scenes or ["room", "chat", "empty", "setup"]:
            if scenario == "chat":
                page, errors, calls = chat(browser, dist, config.world)
            else:
                rooms = {"empty": [room["sample_room"]()], "room": [states["record"]("relay")], "setup": []}
                for group in rooms.values():
                    for item in group:
                        item.update(updated=item["updated"]*1000, title="阅读器书签回看")
                page, errors, calls = room["open_room"](browser, dist, rooms[scenario], False, 1440, 900)
                page.emulate_media(color_scheme="dark", reduced_motion="reduce")
                if config.world:
                    page.add_init_script("localStorage.setItem('chatcoder.world'," + json.dumps(config.world) + ")")
                page.reload(timeout=90000)
                page.locator({"empty": ".co-composer", "room": ".co-round-bar", "setup": ".co-launch"}[scenario]).first.wait_for()
            page.locator('html[data-theme="dark"]').wait_for()
            assert page.locator("html").get_attribute("data-world") == (config.world or "graphite")
            page.wait_for_timeout(440)
            loc = page.locator

            def capture(tag):
                path = out / f"{scenario}-{width}-{tag}.png"
                shot = Image.open(BytesIO(page.screenshot(path=str(path)))).convert("RGB")
                sample = dict(root=page.evaluate("document.documentElement.scrollWidth-innerWidth"), surfaces={})
                all_nodes = page.evaluate("""selectors=>{
                    const props = """ + probe + """;
                    return Object.fromEntries(Object.entries(selectors).map(([name, selector])=>
                        [name, Array.from(document.querySelectorAll(selector)).filter(e=>e.offsetWidth>0&&e.offsetHeight>0)
                            .map(props).filter(p=>p.hit)]));
                }""", layers)
                for name, options in all_nodes.items():
                    for prop in options[::-1 if name == "bubble" else 1]:
                        x, y, right, bottom = prop["rect"]
                        area = (max(x, 0), max(y, 0), min(right, width), min(bottom, height))
                        if area[2] - area[0] < 4 or area[3] - area[1] < 4:
                            continue
                        if name == "right" and area[2] - area[0] > 18:
                            area = (area[0]+4, area[1], area[0]+10, area[3])
                        n, color = max(shot.crop(area).getcolors(maxcolors=width*height))
                        prop["pixels"] = "#%02X%02X%02X" % color
                        prop["area"] = round(n / ((area[2]-area[0])*(area[3]-area[1])), 2)
                        sample["surfaces"][name] = prop
                        break
                if tag == "rest":
                    print(path.stem, {k: v["pixels"] for k, v in sample["surfaces"].items()}, flush=True)
                result[path.stem] = sample
                assert sample["root"] <= 1
                return sample

            for width, height in [(1440, 900), (640, 660)]:
                page.set_viewport_size(dict(width=width, height=height))
                page.wait_for_timeout(380)
                page.mouse.move(2, 2)
                page.evaluate("document.activeElement?.blur()")
                if scenario == "room":
                    loc(".co-flow").first.hover()
                    page.mouse.wheel(0, -3000)
                    page.wait_for_timeout(340)
                    page.mouse.move(2, 2)
                page.wait_for_timeout(200)
                sample = capture("rest")
                target = loc({"room": ".tcard-capsule", "empty": ".co-mode-btn",
                              "setup": ".co-launch-tools button", "chat": ".composer-input"}[scenario]).first
                if not target.is_visible():
                    target = loc(".composer-input").first
                target.scroll_into_view_if_needed()
                page.wait_for_timeout(100)
                idle = target.evaluate(probe)
                target.hover()
                page.wait_for_timeout(160)
                over = target.evaluate(probe)
                page.mouse.move(2, 2)
                page.keyboard.press("Tab")
                target.focus()
                page.wait_for_timeout(180)
                focused = target.evaluate(probe)
                sample["state"] = dict(idle=idle, hover=over, focus=focused)
                sample["edges"] = page.evaluate("""()=>{
                    const start=document.querySelector('.co-workspace,.chat-panel');
                    if(!start||start.scrollWidth<=start.clientWidth+1)return [];
                    const bounds=start.getBoundingClientRect();
                    return Array.from(start.querySelectorAll('*')).filter(el=>{
                        const r=el.getBoundingClientRect();return r.width>0&&r.height>0&&
                            (r.right > bounds.right+1 || r.left < bounds.left-1);
                    }).slice(0,16).map(el=>[el.tagName,String(el.className).slice(0,100),getComputedStyle(el).position,
                            Math.round(el.getBoundingClientRect().right-bounds.right),getComputedStyle(el).visibility]);
                }""")
                sample["theme"] = page.evaluate("""()=>{
                    const picked = document.querySelector('.co-route-choice>.btn[aria-pressed=true],.co-composer,.composer-main');
                    const style=getComputedStyle(picked);
                    const keys=['--wb-ink','--route-ink','--accent','--action','--focus-ring','--graphite-action'];
                    return Object.fromEntries(keys.map(k=>[k,style.getPropertyValue(k)]));
                }""")
                page.screenshot(path=str(out / f"{scenario}-{width}-focus.png"))
                sample["stable"] = idle["rect"] == over["rect"] == focused["rect"]
                sample["interactive"] = over["hover"] and focused["focus"] and focused["hit"]
                if scenario in ("chat", "room"):
                    # Naive UI 与旧壳类名顺序不同；只认对侧栏的语义开关，不误点模式菜单。
                    toggle = loc(".nav-cluster button.sb-nav-arrow[aria-expanded]")
                    toggle.wait_for()
                    assert toggle.count()==1 and toggle.is_enabled()
                    if width == 640 and toggle.get_attribute("aria-expanded") == "false":
                        toggle.click()
                        page.wait_for_timeout(400)
                    tab = loc(".sb-session-title[aria-current=page],.co-row-hit[aria-current=page]").first
                    if tab.is_visible():
                        tab.hover()
                        page.wait_for_timeout(160)
                        on = tab.evaluate(probe)
                        capture("selected-hover")
                        page.mouse.move(2, 2)
                        page.keyboard.press("Tab")
                        tab.focus()
                        page.wait_for_timeout(160)
                        sample["selected"] = dict(hover=on, focus=tab.evaluate(probe))
                        capture("selected-focus")
                (out / "surface.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
            assert not errors, errors[:2]
            assert not any(c["method"] != "GET" for c in calls)
            page.close()
        browser.close()
    for key, item in result.items():
        if "state" in item:
            print(key, "stable", item["stable"], "interactive", item["interactive"])
            assert item["stable"] and item["interactive"], key
            if config.neutral:
                refs = dict(left="#1C1C1C", selected="#2B2B2B", stage="#1E1E1E", flow="#1E1E1E",
                            bubble="#2D2D2D", right="#2E2E2E", empty="#2E2E2E", member="#363636",
                            input="#353535", textbox="#353535", dial="#363636")
                for layer, expected in refs.items():
                    if layer in item["surfaces"]:
                        assert item["surfaces"][layer]["pixels"] == expected, (key, layer, expected)
            if item.get("selected"):
                assert item["selected"]["hover"]["hover"] and item["selected"]["focus"]["focus"], key


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--world", choices=["graphite", "forest", "tide", "campfire", "breeze", "sakura"])
    parser.add_argument("--neutral", action="store_true")
    parser.add_argument("--scenes", nargs="+", choices=["room", "empty", "setup", "chat"])
    main(parser.parse_args())
