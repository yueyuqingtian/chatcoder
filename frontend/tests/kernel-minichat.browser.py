"""新版 Vue 真实入口右栏全屏 MiniChat 端到端回归（三态/停靠/拖拽取消与聚焦/五档视口/主会话复权发送排队停止/跨会话隔离）。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json, re, runpy, traceback
from playwright.sync_api import sync_playwright, expect

HERE = Path(__file__).resolve().parent
FIX = runpy.run_path(str(HERE / "kernel-workbench.browser.py"))

def mock_bridge_script(capabilities=None):
    cap_prop = ""
    if capabilities is not None:
        cap_prop = f"getNativeCapabilities: async () => ({json.dumps(capabilities)}),"
    return f"""(() => {{
  let term = 0;
  window.chatcoderAPI = {{
    platform: "win32",
    isDesktop: true,
    getBackendPort: async () => 19991,
    {cap_prop}
    onPetFocusSession: () => () => {{}},
    onPetOpenSettings: () => () => {{}},
    ptySpawn: async () => ({{ id: ++term }}),
    ptyKill: () => {{}},
    ptyResize: () => {{}},
    ptyWrite: () => {{}},
    onPtyData: () => () => {{}},
    onPtyExit: () => () => {{}},
  }};
}})();"""


def xy(loc):
    box = loc.bounding_box()
    assert box, "元素无可见包围盒"
    return [round(box["x"], 1), round(box["y"], 1)]


def drag(page, handle, delta, mode, measured=None):
    box = handle.bounding_box()
    assert box
    target = measured if measured is not None else handle
    start = xy(target)
    x = box["x"] + min(18, box["width"] / 2)
    y = box["y"] + box["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + delta[0], y + delta[1], steps=6)
    moved = xy(target)
    assert max(abs(a - b) for a, b in zip(start, moved)) >= 12, (mode, start, moved)
    if mode == "Escape":
        page.keyboard.press("Escape")
    elif mode == "blur":
        page.evaluate("window.dispatchEvent(new Event('blur'))")
    elif mode == "pointercancel":
        handle.dispatch_event("pointercancel", dict(pointerId=1, pointerType="mouse", bubbles=True))
    elif mode == "lost":
        handle.evaluate("el => el.releasePointerCapture(1)")
        page.mouse.move(x + delta[0] + 1, y + delta[1] + 1)
    elif mode != "commit":
        raise AssertionError(mode)
    page.mouse.up()
    page.wait_for_timeout(160)
    return start, moved


def open_page(browser, dist, state, width=1360, height=810, capabilities=None):
    page = browser.new_page(viewport=dict(width=width, height=height), service_workers="block")
    page.set_default_timeout(5000)
    page.on("pageerror", lambda e: state["errors"].append(str(e)[:200]))
    page.route_web_socket(re.compile(r"^wss?://"), lambda _: None)
    page.add_init_script(mock_bridge_script(capabilities))

    def handle_route(r):
        req = r.request
        u = urlsplit(req.url)
        local = u.netloc == "local.ui"
        api = u.netloc == "127.0.0.1:19991" or local
        headers = {
            "access-control-allow-origin": "http://local.ui",
            "access-control-allow-headers": "*",
            "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
        }
        if api and u.path.startswith("/api/"):
            if req.method == "OPTIONS":
                return r.fulfill(status=204, headers=headers)
            if req.method == "GET":
                if u.path == "/api/models":
                    return r.fulfill(json=state["models"], headers=headers)
                if u.path == "/api/approvals/pending":
                    return r.fulfill(json={"items": []}, headers=headers)
                if u.path == "/api/settings/global":
                    return r.fulfill(json={"queue_message_mode": "queue"}, headers=headers)
                if u.path == "/api/turns/sessions/30" and state.get("running_turn"):
                    turns = list(FIX["base"]["fixture"](u.path))
                    turns.append(state["running_turn"])
                    return r.fulfill(json=turns, headers=headers)
                data = FIX["base"]["fixture"](u.path)
                return r.fulfill(json=data, headers=headers)
            if req.method == "POST" and u.path == "/api/turns":
                body = req.post_data_json or {}
                state["posts"].append((u.path, body))
                turn = {
                    "id": 900 + len(state["posts"]),
                    "session_id": body.get("session_id"),
                    "status": "completed",
                    "inherited": False,
                }
                return r.fulfill(status=200, json=turn, headers=headers)
            if req.method == "POST" and re.fullmatch(r"/api/turns/\d+/cancel", u.path):
                state["cancels"].append(u.path)
                state["running_turn"] = None
                return r.fulfill(status=200, json={"ok": True}, headers=headers)
        if local and req.method == "GET":
            file = (dist / unquote(u.path.lstrip("/"))).resolve()
            if file.is_file() and file.is_relative_to(dist):
                return r.fulfill(path=file)
        state["blocked"].append((req.method, u.path))
        return r.abort()

    page.route(re.compile(r"^https?://"), handle_route)
    page.goto("http://local.ui/index.html", timeout=45000)
    page.locator(".desk-folder").first.wait_for()
    return page


def enter_full_chat(page, title="工作记录 30"):
    page.locator(".desk-task .desk-open").filter(has_text=title).click()
    expect(page.locator(".wb-shell")).to_have_attribute("data-route", "chat")
    page.locator(".message-flow").first.wait_for()
    page.keyboard.press("Control+j")
    page.locator(".right-panel [role=tab]").first.wait_for()
    page.locator(".wc-slot-fs button").first.click()
    expect(page.locator(".wb-shell")).to_have_class(re.compile(r"\brp-full\b"))


def run_suite(browser, dist, out):
    report = {}

    # 1. 停靠、提示与 Esc 分层、40 条尾部与贴底、拖拽取消保焦点、五档视口、收起与全屏草稿保留
    state = dict(errors=[], blocked=[], posts=[], cancels=[], models=list(FIX["models"]))
    page = open_page(browser, dist, state)
    try:
        enter_full_chat(page, "工作记录 30")
        pill = page.locator(".mini-chat-pill[data-mini-entry=vue]")
        expect(pill).to_be_visible()
        expect(page.locator(".rp-chat-dock .mini-chat-pill")).to_have_count(1)
        assert page.evaluate("localStorage.getItem('chatcoder.miniChat')") is None

        # 胶囊拖动取消仍留在顶栏停靠且不写 storage
        dock_origin = xy(pill)
        drag(page, pill, (-80, 140), "Escape")
        expect(page.locator(".rp-chat-dock .mini-chat-pill")).to_have_count(1)
        assert xy(pill) == dock_origin
        assert page.evaluate("localStorage.getItem('chatcoder.miniChat.pillAnchor')") is None

        # 键盘聚焦胶囊 -> tooltip -> Esc 先收提示不退全屏 -> Enter 展开并聚焦输入框
        pill.focus()
        pill.press("Tab")
        page.keyboard.press("Shift+Tab")
        expect(pill).to_be_focused()
        tip = page.locator(".wb-window-hint[role=tooltip]:visible")
        expect(tip).to_contain_text("打开主对话")
        page.keyboard.press("Escape")
        expect(tip).to_have_count(0)
        expect(page.locator(".wb-shell")).to_have_class(re.compile(r"\brp-full\b"))
        expect(pill).to_be_focused()

        pill.press("Enter")
        win = page.locator(".mini-chat[data-mini-window=vue]")
        box = win.locator(".mini-chat-input")
        head = win.locator(".mini-chat-head[data-mini-heading=vue]")
        pin = win.get_by_role("button", name="常驻显示", exact=True)
        collapse = win.get_by_role("button", name="收起对话小窗", exact=True)
        expect(win).to_be_visible()
        expect(box).to_be_focused()

        # 40 条尾部与初始贴底
        rows = win.locator(".mini-chat-flow > div")
        expect(rows).to_have_count(40)
        assert win.locator(".mini-chat-body").evaluate("el => el.scrollHeight - el.scrollTop - el.clientHeight < 4")

        # 输入草稿，四种取消拖动模式后位置还原、焦点和选区均留在输入框
        box.fill("尚未发出·待接着写")
        win.evaluate("el => Promise.all(el.getAnimations().map(a => a.finished.catch(() => {})))")
        initial = xy(win)
        drag_modes = []
        for mode in ("Escape", "blur", "pointercancel", "lost"):
            box.press("Home")
            box.press("Shift+ArrowRight")
            expect(box).to_be_focused()
            drag(page, head, (-140, -60), mode, win)
            assert xy(win) == initial, (mode, xy(win), initial)
            focus_state = box.evaluate("el => [document.activeElement === el, el.selectionStart, el.selectionEnd]")
            assert focus_state == [True, 0, 1], (mode, focus_state)
            drag_modes.append(mode)

        # 正常提交拖动
        _, moved = drag(page, head, (-120, -50), "commit", win)
        assert xy(win) == moved
        assert page.evaluate("localStorage.getItem('chatcoder.miniChat.anchor')") is not None

        # 常驻 + 点击外部不收起 + 五档视口无越界与按钮可点
        pin.click()
        expect(pin).to_have_attribute("aria-pressed", "true")
        page.mouse.click(12, 160)
        expect(win).to_be_visible()
        viewports = []
        for w, h in [(1360, 810), (720, 760), (640, 695), (390, 700), (320, 540)]:
            page.set_viewport_size(dict(width=w, height=h))
            page.wait_for_timeout(180)
            expect(box).to_have_value("尚未发出·待接着写")
            stats = win.evaluate("""el => {
              const h = el.querySelector('.mini-chat-head');
              const buttons = [...h.querySelectorAll('button')].map(btn => {
                const r = btn.getBoundingClientRect();
                const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
                return [btn.getAttribute('aria-label'), Math.round(r.width), Math.round(r.height), !!hit && btn.contains(hit)];
              });
              const r = el.getBoundingClientRect();
              return { x: r.x, y: r.y, w: r.width, h: r.height, overflow: h.scrollWidth - h.clientWidth, buttons };
            }""")
            assert stats["x"] >= -1 and stats["y"] >= -1 and stats["x"] + stats["w"] <= w + 1 and stats["y"] + stats["h"] <= h + 1, (w, h, stats)
            assert stats["overflow"] <= 1 and len(stats["buttons"]) == 2, (w, stats)
            assert all(b[1] >= 24 and b[2] >= 24 and b[3] for b in stats["buttons"]), (w, stats)
            viewports.append(dict(width=w, height=h, **stats))
            if w in (1360, 320):
                page.screenshot(path=out / f"minichat-{w}.png")

        # 回到桌面宽 -> 取消常驻 -> Esc 收起回焦胶囊且保持全屏 -> 再按 Esc 退全屏且主输入框保留小窗草稿
        page.set_viewport_size(dict(width=1360, height=810))
        page.wait_for_timeout(120)
        pin.click()
        expect(pin).to_have_attribute("aria-pressed", "false")
        box.focus()
        page.keyboard.press("Escape")
        expect(win).to_have_count(0)
        expect(pill).to_be_focused()
        expect(page.locator(".wb-shell")).to_have_class(re.compile(r"\brp-full\b"))
        page.keyboard.press("Escape")
        expect(page.locator(".wb-shell")).not_to_have_class(re.compile(r"\brp-full\b"))
        expect(page.locator(".chat-panel textarea.composer-input")).to_have_value("尚未发出·待接着写")

        assert not state["errors"] and not state["blocked"] and not state["posts"], state
        report["chrome_drag_focus_viewports"] = dict(passed=True, drag_modes=drag_modes, viewports=viewports)
    finally:
        page.close()

    # 2. 主会话复权：正常发送 + 不可用模型拒发（无旁路）+ 跨会话隔离
    state2 = dict(errors=[], blocked=[], posts=[], cancels=[], models=list(FIX["models"]))
    page = open_page(browser, dist, state2)
    try:
        enter_full_chat(page, "工作记录 30")
        page.locator(".mini-chat-pill[data-mini-entry=vue]").click()
        win = page.locator(".mini-chat[data-mini-window=vue]")
        box = win.locator(".mini-chat-input")
        box.fill("来自小窗的复权消息")
        box.press("Enter")
        expect(box).to_have_value("")
        assert len(state2["posts"]) == 1, state2["posts"]
        assert state2["posts"][0][1]["session_id"] == 30
        assert state2["posts"][0][1]["content"] == "来自小窗的复权消息"

        # 退出全屏切到会话 29 验证跨会话隔离
        page.keyboard.press("Escape")
        page.keyboard.press("Escape")
        page.locator(".desk-task .desk-open").filter(has_text="工作记录 29").click()
        expect(page.locator(".chat-panel textarea.composer-input")).to_have_value("")
        enter_full_chat(page, "工作记录 29")
        page.locator(".mini-chat-pill[data-mini-entry=vue]").click()
        expect(page.locator(".mini-chat[data-mini-window=vue] .mini-chat-title")).to_contain_text("工作记录 29")
        expect(page.locator(".mini-chat[data-mini-window=vue] .mini-chat-input")).to_have_value("")
        assert not state2["errors"] and not state2["blocked"], state2
        report["authorized_send_and_isolation"] = dict(passed=True, posts=len(state2["posts"]))
    finally:
        page.close()

    # 3. 隔离桌面受管模式：未授权/停用模型拒发（禁止小窗绕过主会话授权）
    disabled_models = [dict(m, is_active=False, provider_active=False, desktop_compatible=False) for m in FIX["models"]]
    state3 = dict(errors=[], blocked=[], posts=[], cancels=[], models=disabled_models)
    page = open_page(
        browser, dist, state3,
        capabilities=dict(isolated=True, protocols=["openai"], checkModels=True, git=False, textUploads=False, keyStorage=True),
    )
    try:
        enter_full_chat(page, "工作记录 30")
        page.locator(".mini-chat-pill[data-mini-entry=vue]").click()
        win = page.locator(".mini-chat[data-mini-window=vue]")
        box = win.locator(".mini-chat-input")
        box.fill("未授权模型不应发送")
        box.press("Enter")
        expect(page.locator(".native-toast")).to_contain_text("请先选择可用模型")
        assert len(state3["posts"]) == 0, state3["posts"]
        expect(box).to_have_value("未授权模型不应发送")
        assert not state3["errors"] and not state3["blocked"], state3
        report["unauthorized_model_blocked"] = dict(passed=True, posts=0)
    finally:
        page.close()

    # 4. 运行中队列入队与停止按钮绑定真实 runId
    state4 = dict(
        errors=[], blocked=[], posts=[], cancels=[], models=list(FIX["models"]),
        running_turn={"id": 888, "session_id": 30, "status": "running", "inherited": False},
    )
    page = open_page(browser, dist, state4)
    try:
        enter_full_chat(page, "工作记录 30")
        pill = page.locator(".mini-chat-pill[data-mini-entry=vue]")
        expect(pill).to_be_visible()
        pill.click()
        win = page.locator(".mini-chat[data-mini-window=vue]")
        expect(win.locator(".mini-chat-state")).to_have_attribute("data-running", "1")
        box = win.locator(".mini-chat-input")
        box.fill("排队下一句")
        queue_btn = win.locator(".mini-chat-queue-btn")
        expect(queue_btn).to_be_visible()
        queue_btn.click()
        expect(box).to_have_value("")
        assert len(state4["posts"]) == 0
        # 仍有内容时点停止按钮也必须执行 cancel 而非发送
        box.fill("半截草稿")
        win.get_by_role("button", name="停止", exact=True).click()
        page.wait_for_timeout(200)
        assert state4["cancels"] == ["/api/turns/888/cancel"], state4["cancels"]
        assert len(state4["posts"]) == 0
        expect(box).to_have_value("半截草稿")
        assert not state4["errors"] and not state4["blocked"], state4
        report["running_queue_and_stop"] = dict(passed=True, cancels=state4["cancels"])
    finally:
        page.close()

    return report


def main():
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    dist = args.dist.resolve(strict=True)
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=False)
    graph = dist.parent / "native-graph.json"
    result = dict(
        build=sha256(graph.read_bytes()).hexdigest() if graph.is_file() else "",
        script=sha256(Path(__file__).read_bytes()).hexdigest(),
        passed=False,
        checks={},
    )
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            result["checks"] = run_suite(browser, dist, out)
            browser.close()
        result["passed"] = all(c.get("passed") for c in result["checks"].values())
    except Exception as exc:
        result["error"] = str(exc)[:500]
        result["line"] = traceback.extract_tb(exc.__traceback__)[-1].lineno
        raise
    finally:
        (out / "report.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
    assert result["passed"], result
    print("ALL MINICHAT CHECKS PASSED:", list(result["checks"].keys()), flush=True)


if __name__ == "__main__":
    main()
