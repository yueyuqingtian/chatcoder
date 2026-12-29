"""Offline archived tool cards: bounded SQL tables and explicit diff previews."""
from argparse import ArgumentParser
import json
from pathlib import Path
import runpy

from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).parent / "design" / "native-tools.browser.py"))
original = base["content"]

PATCH = "--- a/demo.txt\n+++ b/demo.txt\n@@ -1 +1 @@\n-before\n+after"
TOKEN = "<img src=forbidden.invalid onerror=window.toolPayloadExecuted=true>"


def fixture(path, query):
    if path != "/turns/sessions/1/messages/page":
        return original(path, query)
    rows = []

    def msg(kind, content):
        rows.append(dict(id=100 + len(rows), session_id=1, turn_id=7, thread_id=None,
                         sender_type="agent", sender_id=None, msg_type=kind,
                         created_at="2026-12-17T08:00:00Z", content=content))

    def pair(key, tool, args, out, *, ok=True, **more):
        msg("tool_call", dict(call_key=key, tool=tool, args=args))
        msg("tool_result", dict(call_key=key, tool=tool, output=out, ok=ok, **more))

    table = "| id | label |\n| --- | --- |\n" + "\n".join(
        f"| {i} | {TOKEN if i == 0 else 'row-' + str(i)} |" for i in range(37)
    )
    pair("query", "db_query", {"sql": "SELECT id,label FROM demo"}, f"耗时 3 ms\n{table}")
    pair("broken", "db_query", {"sql": "SELECT a,b FROM denied"}, "被拒绝\n| a | b |\n| --- | --- |\n| unexpected |", ok=False)
    pair("edit", "fs_edit", {"path": "demo.txt"}, PATCH, change_stat={"path": "demo.txt", "additions": 1, "deletions": 1})
    pair("no-patch", "fs_edit", {"path": "unknown.txt"}, "已更新", change_stat={"additions": 1, "deletions": 1})
    msg("text", {"text": "工具回放结束。"})
    return dict(items=rows, context=[], has_before=False, has_after=False, revision=1, boundary_turn_ids=[])


def exercise(page, args, report):
    base["install"].__globals__["content"] = fixture
    base["install"](page, args, report)
    page.goto("http://local.ui/index.html")
    page.locator('.desk-row[data-session-id="1"] .desk-open').first.click()
    group = page.locator(".ntr-flow .ntr-tools")
    expect(group).to_have_count(1)
    expect(group.locator(".ntr-step")).to_have_count(0)
    expect(group).to_have_attribute("data-tool-kind", "edit")
    group.locator(":scope > summary").click()
    steps = group.locator(".ntr-step")
    expect(steps).to_have_count(4)
    expect(group.locator(".ntr-step-body")).to_have_count(0)

    steps.nth(0).locator(":scope > summary").click()
    sql = steps.nth(0).locator(".ntr-tool-table")
    expect(sql.locator("tbody tr")).to_have_count(30)
    expect(sql.locator("td").nth(1)).to_have_text(TOKEN)
    expect(sql.locator("img")).to_have_count(0)
    expect(steps.nth(0).locator("[data-tool-truncated]")).to_be_visible()

    steps.nth(1).locator(":scope > summary").click()
    expect(steps.nth(1).locator(".ntr-tool-table")).to_have_count(0)
    expect(steps.nth(1).locator('[data-message-id="103"]')).to_contain_text("被拒绝")

    steps.nth(2).locator(":scope > summary").click()
    diff = steps.nth(2).locator(".ntr-tool-diff")
    expect(diff.locator('[data-diff-kind="add"]')).to_have_text("+after")
    expect(diff.locator('[data-diff-kind="remove"]')).to_have_text("-before")
    expect(steps.nth(2).locator("[data-diff-preview]")).to_be_visible()
    steps.nth(3).locator(":scope > summary").click()
    expect(steps.nth(3).locator(".ntr-tool-diff")).to_have_count(0)
    expect(steps.nth(3).locator('[data-message-id="107"]')).to_contain_text("已更新")

    assert not page.evaluate("window.toolPayloadExecuted === true")
    page.set_viewport_size({"width":390,"height":700})
    page.screenshot(path=args.out / "tool-cards-390.png")
    group.locator(":scope > summary").click()
    expect(group.locator(".ntr-step")).to_have_count(0)
    assert not report["blocked"] and not report["errors"], report


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    args.dist = args.dist.resolve()
    args.out.mkdir(parents=True, exist_ok=False)
    report = dict(passed=False, errors=[], blocked=[], reads=[], build=base["bind"](args.dist))
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width":1360, "height":820},
                                    reduced_motion="reduce", service_workers="block")
            exercise(page, args, report)
            report["passed"] = True
    finally:
        (args.out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")

