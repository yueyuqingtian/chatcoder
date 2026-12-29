"""工作流补充与侧聊发回：保留主稿、侧边草稿和焦点。不运行工作流、发送消息或连接后端。"""
from pathlib import Path
import runpy
from entry_matrix import button, expect, rect, resize, run, session, settle, shot


base = runpy.run_path(str(Path(__file__).with_name("entry-tools.browser.py")))
base["snapshot"]["flows"][0]["nodes"] = [{
    "id": 720, "key": "confirm", "kind": "gate", "status": "waiting_human",
    "title": "段落", "question": "继续检查吗？", "conflict": {"kind": "gate"},
    "attempt_no": 0, "rework_round": 0,
}]
REPLY = "副线答复。"
QUOTE = "关于工作流「阅读检查 · 段落」："
SIDE_DRAFT = "侧栏留稿。"


def side_api(c, method, path, args, req):
    if method != "GET":
        return None
    if path == "/api/sessions/30/side-sessions" or path == "/api/sessions/101":
        child = dict(session["sessions"][0], id=101, side_parent_id=30, side_kind="side", title="副线记录")
        return [child] if path.endswith("side-sessions") else child
    if path in ("/api/turns/sessions/101/messages", "/api/turns/sessions/101"):
        turns, messages = session["history"](101)
        messages[1]["content"]["text"] = REPLY
        return messages[:2] if path.endswith("messages") else turns[:1]
    if path.startswith("/api/turns/sessions/101/"):
        return session["fixture"](path.replace("/sessions/101/", "/sessions/1/"))


def prepare(c, tool):
    p = c.page
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    opener = p.locator(".wc-slot-panel button").first
    if opener.get_attribute("aria-expanded") != "true":
        opener.click()
    pane = p.locator(".app-pane-right:not(.collapsed)")
    expect(pane.locator(".rp-launch-tile").first).to_be_visible()
    settle(p, 500)
    button(pane, "新增标签").click()
    p.locator('.rp-menu-add [data-panel-key="' + tool + '"]').click()
    if tool == "workflow":
        pane.locator(".wf-run").first.press("Enter")
        expect(pane.locator(".wf-detail-title")).to_have_text(base["title"])
        go = button(pane, "补充说明")
    else:
        go = button(pane, "发回到主对话")
        expect(go).to_be_enabled(timeout=12000)
        pane.locator("textarea.composer-input").first.fill(SIDE_DRAFT)
    return pane, opener, go


def check(c, tool):
    p = c.page
    pane, opener, go = prepare(c, tool)
    quote = QUOTE if tool == "workflow" else REPLY
    area = p.locator(".app-center .chat-panel textarea.composer-input").first
    original = area.element_handle()
    for width, state, draft in [
        (1360, "docked", "我已写好这句。"),
        (640, "sheet", ""),
        (390, "existing", "此处请保留。"),
        (1360, "fullscreen", ""),
    ]:
        if rect(area)["blocked"]:
            opener.click()
            settle(p, 480)
        area.fill(draft)
        resize(p, width, 650)
        if not pane.is_visible():
            opener.click()
        if state == "fullscreen" and "fullscreen" not in pane.get_attribute("class"):
            p.locator(".wc-slot-fs button").first.click()
        settle(p, 520)
        expect(go).to_be_enabled()
        go.scroll_into_view_if_needed()
        item = c.result[state] = {"button": rect(go)}
        if state == "existing":
            go.press("Enter")
        else:
            go.click()
        settle(p, 520)
        expected = (draft + "\n" if draft else "") + quote
        item.update(
            preserved=area.input_value() == expected,
            sameInput=area.evaluate("(e,o)=>e===o", original),
            active=area.evaluate("e=>e===document.activeElement"),
            position=area.evaluate("e=>[e.selectionStart,e.selectionEnd]"),
            hit=rect(area),
        )
        print(c.legacy, tool, state, item, flush=True)
        shot(c, state)
        if c.before:
            continue
        assert item["sameInput"] and item["preserved"] and item["active"], item
        assert item["position"] == [len(expected)] * 2
        assert all(not item[k]["blocked"] and not item[k]["cut"] for k in ("button", "hit"))
        if width == 1360:
            expect(pane).to_be_visible()
            assert "fullscreen" not in pane.get_attribute("class")
            go.press("Enter")
            settle(p, 300)
            expect(area).to_have_value(expected)
            expect(area).to_be_focused()
            item["oneQuote"] = True
        else:
            expect(pane).to_be_hidden()
        p.keyboard.insert_text("接着查")
        expect(area).to_have_value(expected + "接着查")
        item["typedAtCaret"] = True
    if tool == "side":
        expect(pane.locator("textarea.composer-input").first).to_have_value(SIDE_DRAFT)
        c.result["sideDraftUntouched"] = True
    assert all(m == "GET" for m, _, _ in c.requests)
    c.result["writes"] = 0


if __name__ == "__main__":
    run({"workflow": (lambda c: check(c, "workflow"), base["api"]),
         "side": (lambda c: check(c, "side"), side_api)})
