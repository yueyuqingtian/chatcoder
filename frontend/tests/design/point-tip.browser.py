"""视觉覆盖与命中不同。只检查菜单显示前后原路径气泡，不对文件执行任何动作。"""
from pathlib import Path
import runpy
from entry_matrix import expect, resize, run, settle, shot

base = runpy.run_path(str(Path(__file__).with_name("point-surfaces.browser.py")))


def scenario(c):
    p = c.page
    pane, opener = base["open_panel"](p, "files")
    resize(p, 390, 640)
    if not pane.is_visible():
        opener.click()
    tree = pane.get_by_role("tree", name="项目文件", exact=True)
    row = tree.locator(".ft-row").filter(has_text="Page03.vue").first
    label = row.locator(".ft-label")
    expect(label).to_be_visible()
    settle(p, 480)
    expect(row).to_have_attribute("aria-description", "D:/sample/site/Page03.vue")
    tip = p.locator(".n-popover__content").filter(has_text="Page03.vue")
    label.hover()
    expect(tip).to_be_visible()
    shot(c, "before")
    label.click(button="right")
    menu = p.locator(".point-menu").first
    expect(menu).to_be_visible()
    settle(p, 700)
    covered = menu.evaluate("""el=> {
      const box = el.getBoundingClientRect();
      const tips = [...document.querySelectorAll(".n-popover__content")].filter(t=>t.textContent.includes("Page03.vue"));
      return tips.some(t=>{
        const r = t.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.right > box.left && r.left < box.right &&
          r.bottom > box.top && r.top < box.bottom;
      });
    }""")
    shot(c, "open")
    c.result.update(shownBefore=True, overlap=covered, shownDuring=tip.is_visible())
    if not c.before:
        assert not covered and not tip.is_visible()
    p.mouse.move(10, 10)
    p.keyboard.press("Escape")
    expect(menu).to_be_hidden()
    settle(p, 350)
    label.hover()
    expect(tip).to_be_visible()
    shot(c, "after")
    assert all(m == "GET" for m, _, _ in c.requests)
    c.result["shownAfter"] = True
    print("covered while open", covered, "before/after both visible", flush=True)


if __name__ == "__main__":
    run({"tip": (scenario, base["fixture"])})
