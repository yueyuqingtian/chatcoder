"""plan-fix21-1 在隔离工作区回归首页浮层、切页和模式入口。"""
from pathlib import Path
import runpy
from playwright.sync_api import expect, sync_playwright

HERE = Path(__file__).resolve().parent
open_room = runpy.run_path(str(HERE / "room.browser.py"))["open_room"]


def verify(browser):
    page, errors, _ = open_room(browser, HERE.parents[1] / "build/dist", [],
                                sync_mode=False, workspace=True, width=1390, height=840)
    page.set_default_timeout(5000)
    page.route("**/api/scheduled-tasks*", lambda route: route.fulfill(json=[]))

    def click(label):
        page.get_by_text(label, exact=True).first.click()

    def healthy():
        expect(page.locator(".native-stage-note,[data-surface-failure]")).to_have_count(0)
        assert not errors, errors[:3]

    message = page.locator(".app-center textarea.composer-input:visible")
    expect(message).to_have_count(1)
    message.fill("第一行")
    message.press("Shift+Enter")
    page.keyboard.insert_text("第二行")
    expect(message).to_have_value("第一行\n第二行")
    expect(message).to_be_focused()
    message.fill("")

    for width, height in [(1390, 840), (820, 700)]:
        page.set_viewport_size(dict(width=width, height=height))
        buttons = page.locator(".app-center .desk-project-picker:visible")
        expect(buttons).to_have_count(2)
        for button in buttons.all():
            button.click()
            menu = page.locator(".cc-ws-pop:visible")
            expect(menu).to_have_count(1)
            # 等过渡完成再量取最终边界。
            menu.evaluate("(el) => Promise.allSettled(el.getAnimations().map(a => a.finished))")
            box = menu.bounding_box()
            assert box["width"] > 190 and box["x"] >= 0 and box["x"] + box["width"] <= width, box
            assert box["y"] >= 0 and box["y"] + box["height"] <= height, box
            page.keyboard.press("Escape")
            expect(menu).to_have_count(0)
    page.set_viewport_size(dict(width=1390, height=840))
    for _ in range(2):
        click("自动化")
        page.get_by_role("button", name="新建自动化", exact=True).first.click()
        dialog = page.get_by_role("dialog")
        expect(dialog).to_be_visible()
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        click("返回工作区")
        expect(page.locator(".wb-shell")).to_have_attribute("data-route", "home")
        healthy()

    click("智能体")
    modes = page.locator(".cc-plus-pop-card")
    expect(modes.get_by_text("探索市场", exact=True)).to_have_count(0)
    modes.get_by_text("工作流", exact=True).click()
    expect(modes).not_to_be_visible()
    expect(page.locator(".wb-shell")).to_have_attribute("data-route", "home")
    click("工作流")
    modes.get_by_text("目标", exact=True).click()
    expect(page.get_by_text("保存目标", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    healthy()
    page.close()


if __name__ == "__main__":
    with sync_playwright() as pw:
        verify(pw.chromium.launch(headless=True))
