"""文件树→引用到对话。合成项目；不打开本地文件或发送消息。"""
from entry_matrix import button, expect, project, rect, resize, run, settle, shot


def api(c, method, path, args, req):
    if method == "GET" and path in ("/api/preview/children", "/api/projects/1/tree"):
        root = project["path"]
        return {"path": root, "children": [{"name": "Page.vue", "path": root+"/Page.vue", "type": "file"}]}


def file_reference(c):
    p = c.page
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    area = p.locator(".app-center .chat-panel textarea.composer-input").first
    original = area.element_handle()
    opener = p.locator(".wc-slot-panel button").first
    pane = p.locator(".app-pane-right:not(.collapsed)")
    if opener.get_attribute("aria-expanded") != "true":
        opener.click()
    expect(pane.locator(".rp-launch-tile").first).to_be_visible()
    settle(p, 400)
    button(pane, "新增标签").click()
    p.locator('.rp-menu-add [data-panel-key="files"]').click()
    node = pane.locator(".ft-row").filter(has_text="Page.vue").first
    expect(node).to_be_visible()
    draft = "请帮我看这份文档。"
    for width, mode in [(1360, "dock"), (390, "narrow"), (1360, "fullscreen")]:
        if rect(area)["blocked"]:
            opener.click()
            settle(p, 480)
        area.fill(draft)
        area.evaluate("e=>e.setSelectionRange(1,3)")
        resize(p, width, 790)
        if not pane.is_visible():
            opener.click()
        if mode == "fullscreen" and "fullscreen" not in pane.get_attribute("class"):
            p.locator(".wc-slot-fs button").first.click()
        settle(p, 550)
        node.click(button="right")
        add = p.get_by_text("引用到对话", exact=True).first
        expect(add).to_be_visible()
        add.click()
        settle(p, 600)
        chip = p.locator(".app-center .composer-ref-file")
        row = c.result[mode] = {
            "active": area.evaluate("e=>e===document.activeElement"),
            "position": area.evaluate("e=>[e.selectionStart,e.selectionEnd]"),
            "hit": rect(area), "chip": chip.count(), "preserved": area.input_value() == draft,
            "same": area.evaluate("(e,o)=>e===o", original),
        }
        print(mode, c.legacy, row, flush=True)
        shot(c, mode)
        if c.before:
            continue
        assert row["same"] and row["active"] and row["position"] == [1, 3]
        assert row["chip"] == 1 and row["preserved"] and not row["hit"]["cut"] and not row["hit"]["blocked"]
        expect(chip).to_have_text("Page.vue")
        p.keyboard.insert_text("继续")
        expect(area).to_have_value(draft[:1]+"继续"+draft[3:])
        row["typedAtCaret"] = True
        if width == 1360:
            expect(pane).to_be_visible()
            assert "fullscreen" not in pane.get_attribute("class")
        else:
            expect(pane).to_be_hidden()
    assert all(method == "GET" for method, _, _ in c.requests)


if __name__ == "__main__":
    run({"files": (file_reference, api)})
