"""文件、浏览器标签和书签的窗口坐标菜单；不执行文件、导航或删除命令。"""
from entry_matrix import button, expect, project, rect, resize, run, settle, shot


def fixture(c, method, path, args, request):
    if method != "GET":
        return
    if path in ("/api/preview/children", "/api/projects/1/tree"):
        root = project["path"]
        return {"path": root, "children": [
            {"name": f"Page{i:02d}.vue", "path": f"{root}/Page{i:02d}.vue", "type": "file"} for i in range(36)
        ]}
    if path == "/api/browser/bookmarks":
        return {"items": [{"id": 900, "title": "合成参考", "url": "https://example.invalid/docs",
                           "sort_order": 1, "folder": ""}], "folders": [], "total": 1}
    if path == "/api/browser/history":
        return {"items": [], "total": 0}


def open_panel(p, key):
    p.locator(".sb-session-title").first.click()
    p.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
    opener = p.locator(".wc-slot-panel button").first
    pane = p.locator(".app-pane-right:not(.collapsed)")
    if opener.get_attribute("aria-expanded") != "true":
        opener.click()
    expect(pane.locator(".rp-launch-tile").first).to_be_visible()
    settle(p, 480)
    button(pane, "新增标签").click()
    p.locator(f'.rp-menu-add [data-panel-key="{key}"]').click()
    return pane, opener


def read(c, label, menu, owner=None):
    p = c.page
    expect(menu).to_be_visible()
    settle(p, 380)
    items = menu.get_by_role("menuitem")
    menu.evaluate("e=>e.scrollTop=0")
    settle(p, 80)
    result = c.result[label] = {
        "owner": owner, "entries": items.count(), "menu": rect(menu), "first": rect(items.first),
        "vue": menu.locator('.wb-point-commands .n-button[role="menuitem"]').count(),
        "active": items.first.evaluate("e=>e===document.activeElement"),
    }
    menu.evaluate("e=>e.scrollTop=e.scrollHeight")
    settle(p, 90)
    result["last"] = rect(items.last)
    result["overflow"] = menu.evaluate("e=>e.scrollHeight-e.clientHeight")
    print(label, c.legacy, result, flush=True)
    shot(c, label)
    if c.before:
        return
    assert result["active"] and result["entries"] >= 3
    assert result["vue"] == (0 if c.legacy else result["entries"])
    for key in ["first", "last", "menu"]:
        assert not result[key]["cut"] and not result[key]["blocked"], (label, key, result[key])


def files(c):
    p = c.page
    pane, opener = open_panel(p, "files")
    tree = pane.get_by_role("tree", name="项目文件", exact=True)
    nodes = tree.locator(".ft-row")
    expect(nodes.first).to_be_visible()
    for width, height in [(1360, 790), (960, 640), (960, 480), (390, 640)]:
        resize(p, width, height)
        if not pane.is_visible():
            opener.click()
        settle(p, 520)
        expect(tree).to_be_visible()
        idx = nodes.evaluate_all("""items=>items.map((e,i)=>({
          i,d:Math.abs(e.getBoundingClientRect().top+e.offsetHeight/2-innerHeight/2)
        })).sort((a,b)=>a.d-b.d)[0].i""")
        node = nodes.nth(idx)
        owner = rect(node)
        assert not owner["blocked"] and not owner["cut"], owner
        node.click(button="right")
        menu = p.locator(".point-menu").first
        read(c, f"{width}x{height}", menu, owner)
        if width == 1360:
            for w, h in [(960, 480), (1360, 790)]:
                resize(p, w, h)
                read(c, f"held-{w}x{h}", menu)
        p.keyboard.press("Escape")
        expect(menu).to_be_hidden()
    assert all(m == "GET" for m, _, _ in c.requests)


def browser(c):
    p = c.page
    pane, _ = open_panel(p, "browser")
    tab = pane.locator('.bp-tabs .bp-tab[role="tab"]').first
    expect(tab).to_be_visible()
    settle(p, 510)
    menu = p.locator(".point-menu").first
    items = menu.get_by_role("menuitem")
    original = tab.element_handle()
    tab.press("Shift+F10")
    settle(p, 320)
    first = {"same": tab.evaluate("(node,original)=>node===original", original), "opened": menu.is_visible()}
    print("first tab shortcut", c.legacy, first, flush=True)
    if c.before and not first["opened"]:
        # 仅做旧版对照，仍保留首次丢焦记录。修复版不允许第二次按键。
        tab.press("Shift+F10")
    elif not c.before:
        assert first == {"same": True, "opened": True}
    read(c, "tab", menu, first)
    if not c.before:
        p.keyboard.press("ArrowUp")
        expect(items.last).to_be_focused()
        p.keyboard.press("ArrowDown")
        expect(items.first).to_be_focused()
    p.keyboard.press("Escape")
    expect(menu).to_be_hidden()
    if not c.before:
        expect(tab).to_be_focused()
    mark = pane.locator(".bp-bookmarks-bar .bp-bookmark").filter(has_text="合成参考").first
    if not mark.is_visible():
        pane.locator(".bp-more-anchor button").first.click()
        p.get_by_text("显示书签栏", exact=True).click()
    expect(mark).to_be_visible()
    mark.focus()
    mark.click(button="right")
    read(c, "bookmark", menu)
    if not c.before:
        p.keyboard.press("ArrowDown")
        expect(items.nth(1)).to_be_focused()
    p.keyboard.press("Escape")
    expect(menu).to_be_hidden()
    if not c.before:
        expect(mark).to_be_focused()
    assert not p.locator("webview").count()
    assert all(m == "GET" for m, _, _ in c.requests)


if __name__ == "__main__":
    run({"files": (files, fixture), "browser": (browser, fixture)})
