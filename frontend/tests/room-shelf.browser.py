"""协作侧栏：在大量历史、置顶、归档和项目分组之间切换，只用拦截后的本机内存数据。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import runpy
import time

from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).resolve().parent / "design" / "room.browser.py"))


def rooms():
    now = int(time.time() * 1000)
    data = []
    for i in range(1, 223):
        row = fixture["sample_room"]()
        row.update(id=600+i, title=f"读书笔记 {i:03}", updated=now-(223-i)*1000, project=19,
                   pinned=120 <= i < 151, archived=i > 161)
        data.append(row)
    return data


def run(args):
    with sync_playwright() as p:
        browser = p.chromium.launch()
        args.out.mkdir(parents=True, exist_ok=True)
        page, errors, calls = fixture["open_room"](browser, args.dist, rooms(), args.dark, 1540, 900, legacy=args.legacy)
        page.set_default_timeout(22000)
        side = page.locator(".co-sidebar:visible")
        rows = side.locator(".sb-session")
        side.wait_for()
        active = side.locator('.co-row-hit[aria-current="page"]')
        expect(active).to_contain_text("读书笔记 001")
        if not args.before:
            expect(active).to_be_in_viewport(ratio=.8)
        report = dict(legacy=args.legacy, dark=args.dark, project=rows.count())
        side.get_by_text("分组", exact=True).click()
        expect(active).to_contain_text("读书笔记 001")
        if not args.before:
            expect(active).to_be_in_viewport(ratio=.8)
        report["time"] = rows.count()
        page.screenshot(path=str(args.out / "sidebar.png"))
        side.get_by_text("搜索协作", exact=True).click()
        query = page.get_by_role("combobox", name="搜索协作会话")
        query.fill("读书笔记")
        found = page.get_by_role("listbox", name="协作搜索结果")
        entries = found.get_by_role("option")
        entries.first.wait_for()
        report["searchMounted"] = entries.count()
        query.press("End")
        selected = found.locator('[aria-selected="true"]')
        report["last"] = selected.inner_text().splitlines()[0]
        print(report, flush=True)
        if not args.before:
            assert report["project"] <= 60 and report["time"] <= 60, report
            assert report["searchMounted"] <= 24
            expect(selected).to_contain_text("读书笔记 161")
            expect(selected).to_have_attribute("aria-setsize", "161")
            expect(selected).to_have_attribute("aria-posinset", "161")
            query.press("ArrowDown")
            expect(selected).to_contain_text("读书笔记 001")
            query.press("PageDown")
            expect(selected).to_contain_text("读书笔记 025")
            query.press("ArrowUp")
            expect(selected).to_contain_text("读书笔记 024")
            query.fill("读书笔记 010")
            expect(entries).to_have_count(1)
            query.dispatch_event("keydown", {"key":"Enter", "isComposing": True})
            expect(query).to_be_visible()
            query.fill("读书笔记")
            query.press("End")
            expect(selected).to_contain_text("读书笔记 161")
            assert await_id(query) == selected.get_attribute("id")
            page.get_by_role("dialog", name="搜索协作会话").screenshot(path=str(args.out / "search.png"))
            query.press("Enter")
            expect(active).to_contain_text("读书笔记 161")
            expect(active).to_be_in_viewport(ratio=.8)
            assert rows.count() <= 60
        else:
            query.press("Escape")
        side.get_by_text("已归档", exact=True).click()
        side.get_by_text("已归档 · 61", exact=True).wait_for()
        page.wait_for_timeout(300)
        report["archived"] = rows.count()
        print(report, flush=True)
        if not args.before:
            assert 0 < report["archived"] <= 24
            side.get_by_role("button", name="下一页项目会话", exact=True).click()
            expect(rows.first).to_contain_text("读书笔记 198")
            side.get_by_text("搜索协作", exact=True).click()
            query.fill("读书笔记 161")
            expect(entries).to_have_count(1)
            query.press("Enter")
            expect(active).to_contain_text("读书笔记 161")
            expect(active).to_be_in_viewport(ratio=.8)
            expect(side.get_by_text("返回列表", exact=True)).to_have_count(0)
            report["overflow"] = side.evaluate("e=>e.scrollWidth-e.clientWidth")
            assert report["overflow"] <= 1
        assert not errors, errors
        assert not [c for c in calls if c["method"]!="GET" and c["path"].startswith(fixture["root"])]
        (args.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()


def await_id(query):
    return query.get_attribute("aria-activedescendant")


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    for flag in ("before","legacy","dark"):
        parser.add_argument("--"+flag, action="store_true")
    run(parser.parse_args())
