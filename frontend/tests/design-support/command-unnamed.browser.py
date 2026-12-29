"""V51 synthetic ordinary native palette: unnamed task lookup stays in the loaded main-session catalog."""
from pathlib import Path
import re
import runpy

tests = Path(__file__).resolve().parent.parent
shared = runpy.run_path(str(tests / "design" / "entry_matrix.py"))
expect = shared["expect"]
sessions = shared["session"]["sessions"]
catalog = {row["id"]: row.copy() for row in sessions}
catalog[30]["title"] = None
catalog[29]["title"] = " "
catalog[29]["pinned"] = True
catalog[28].update(title=None, side_kind="side", side_parent_id=25)
catalog[27].update(title=None, status="archived")


def api(_c, method, path, args, _request):
    if method != "GET":
        return None
    if path == "/api/sessions":
        return list(catalog.values())
    detail = re.fullmatch(r"/api/sessions/(\d+)", path)
    if detail:
        return catalog.get(int(detail[1]))
    if path.endswith("/files/search"):
        assert path.startswith("/api/projects/1/"), (path, args)
        return []


def scenario(c):
    if c.legacy:
        return  # the old source already has #ID; this checks the native implementation
    p = c.page
    modal = p.get_by_role("dialog", name="查找任务、操作和文件")
    field = modal.get_by_role("combobox")
    listbox = modal.get_by_role("listbox", name="搜索结果")

    def open_commands():
        p.keyboard.press("Control+k")
        expect(field).to_be_focused()

    open_commands()
    field.fill("#30")
    result = listbox.get_by_role("option", name=re.compile(r"^会话 #30\b"))
    expect(result).to_have_count(1)
    expect(result.locator(".cmd-center-item-label")).to_have_text("会话 #30")
    expect(result.locator(".cmd-center-item-hint")).to_have_text(re.compile(r"\S"))
    expect(result).to_have_attribute("aria-selected", "true")
    expect(field).to_have_attribute("aria-activedescendant", result.get_attribute("id"))
    field.press("Enter")
    expect(modal).to_have_count(0)
    expect(p.locator('.desk-task[data-session-id="30"] .desk-open[aria-current="page"]')).to_be_visible()

    open_commands()
    modal.get_by_role("button", name="任务", exact=True).click()
    field.fill("未命名")
    options = listbox.get_by_role("option")
    expect(options).to_have_count(2)
    expect(options.nth(0).locator(".cmd-center-item-label")).to_have_text("会话 #29")
    expect(options.nth(1).locator(".cmd-center-item-label")).to_have_text("会话 #30")
    field.press("ArrowDown")
    expect(options.nth(1)).to_have_attribute("aria-selected", "true")
    for absent in ("#27", "#28", "#26"):
        field.fill(absent)
        expect(options).to_have_count(0)
    field.fill("工作记录 26")
    expect(options).to_have_count(1)
    expect(options.first.locator(".cmd-center-item-label")).to_have_text("工作记录 26")
    field.press("Escape")
    expect(modal).to_have_count(0)
    assert all(method == "GET" for method, _, _ in c.requests)


if __name__ == "__main__":
    shared["run"]({"unnamed-tasks": (scenario, api)})
