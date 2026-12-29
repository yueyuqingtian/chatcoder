"""全屏文件树的上下文菜单：Esc 还焦给树；引用成功后交给主输入框。"""
from pathlib import Path
import runpy

from entry_matrix import button, expect, rect, run, settle, shot


script = runpy.run_path(str(Path(__file__).with_name("file-reference.browser.py")))


def keyboard(c):
    p = c.page
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    area = p.locator(".app-center .chat-panel textarea.composer-input").first
    area.fill("保留我。")
    opener = p.locator(".wc-slot-panel button").first
    pane = p.locator(".app-pane-right:not(.collapsed)")
    if opener.get_attribute("aria-expanded") != "true":
        opener.click()
    expect(pane.locator(".rp-launch-tile").first).to_be_visible()
    settle(p, 450)
    button(pane, "新增标签").click()
    p.locator('.rp-menu-add [data-panel-key="files"]').click()
    tree = pane.get_by_role("tree", name="项目文件", exact=True)
    node = tree.locator(".ft-row").filter(has_text="Page.vue").first
    expect(node).to_be_visible()
    p.locator(".wc-slot-fs button").first.click()
    settle(p, 480)
    tree.press("End")
    tree.press("Shift+F10")
    menu = p.locator(".point-menu").first
    expect(menu).to_be_visible()
    first = menu.get_by_role("menuitem").first
    expect(first).to_be_focused()
    p.keyboard.press("Escape")
    expect(menu).to_be_hidden()
    expect(tree).to_be_focused()
    assert "fullscreen" in pane.get_attribute("class")
    assert area.input_value() == "保留我。"
    c.result["escapeRestored"] = True
    shot(c, "cancel")

    tree.press("Shift+F10")
    expect(first).to_be_focused()
    target = menu.get_by_role("menuitem", name="引用到对话", exact=True)
    expect(target).to_be_visible()
    for _ in range(15):
        if target.evaluate("e=>e===document.activeElement"):
            break
        p.keyboard.press("ArrowDown")
    expect(target).to_be_focused()
    p.keyboard.press("Enter")
    expect(area).to_be_focused()
    expect(menu).to_be_hidden()
    settle(p, 450)
    assert "fullscreen" not in pane.get_attribute("class")
    hit = rect(area)
    assert not hit["cut"] and not hit["blocked"] and area.input_value() == "保留我。"
    expect(area).to_be_focused()
    expect(p.locator(".app-center .composer-ref-file")).to_have_count(1)
    p.keyboard.press("End")
    p.keyboard.insert_text("另加一行")
    expect(area).to_have_value("保留我。另加一行")
    c.result["enterRestored"] = True
    shot(c, "enter")
    assert all(m == "GET" for m, _, _ in c.requests)
    print("Shift+F10 Escape and Enter", c.legacy, "passed", flush=True)


if __name__ == "__main__":
    run({"keyboard": (keyboard, script["api"])})
