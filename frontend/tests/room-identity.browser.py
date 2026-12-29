"""重复成员任务的准确定位、搜索和仅一次的成员调整回执，仅模拟协作接口。"""
from argparse import ArgumentParser
from copy import deepcopy
from pathlib import Path
import json
import runpy

from playwright.sync_api import expect, sync_playwright

source = runpy.run_path(str(Path(__file__).resolve().parent / "design-support" / "room-progress.browser.py"))
fixture = source["fixture"]


def repeat(target):
    target.evaluate("(e)=>{e.click(); e.click(); e.click()}")


def run(args):
    with sync_playwright() as p:
        browser = p.chromium.launch()
        room = source["record"]("parallel")
        row = room["rounds"][0]
        jobs = row["jobs"]
        jobs[1] = deepcopy(jobs[0])
        jobs[1].update(job_id="review-reader", text="只有第二个复核任务包含独特短语")
        jobs[1]["tools"][0].update(path="summary.md", state="failed", started=row["started"]+5000)
        args.out.mkdir(parents=True, exist_ok=True)
        page, errors, calls = fixture["open_room"](browser, args.dist, [room], legacy=args.legacy)
        page.locator(".co-round").last.wait_for(state="attached")
        wb = page.locator(".co-wb:visible")
        if not wb.count():
            page.get_by_role("button", name="展开右侧工作台").click()
        wb.wait_for()
        report = {"legacy": args.legacy}
        tab = lambda name: wb.get_by_role("tab", name=name, exact=True)
        tab("记录").click()
        wb.get_by_label("筛选协作轮次或回复").fill("独特短语")
        wb.locator(".co-hist-row").first.click()
        target = page.locator(".co-round .is-located")
        report["search"] = target.first.get_attribute("id")
        tab("活动").click()
        tools = wb.locator(".co-act-item")
        tools.first.wait_for()
        report["groups"] = tools.count()
        wb.get_by_role("button", name="失败", exact=True).click()
        page.wait_for_timeout(1200)
        tools.first.locator(".co-act-meta button").click()
        report["failed"] = target.first.get_attribute("id")
        print(report, flush=True)
        if not args.before:
            assert report["search"] == report["failed"] == "co-901-review-reader", report
            assert report["groups"] == 2, report

        tab("成员").click()
        members = wb.locator(".co-mcard")
        expect(members).to_have_count(3)
        changes = []
        valid = False

        def save(change):
            if change.request.method != "PATCH":
                return change.fallback()
            data = change.request.post_data_json
            changes.append(data)
            result = {k:v for k,v in room.items() if k not in ("queue", "rounds")}
            if not valid:
                result["id"] += 11
            result["members"] = [m for m in room["members"] if not m["agent"] in data["remove"]]
            change.fulfill(json=result)

        page.route("**/api/collaboration/rooms/" + str(room["id"]), save)
        def remove():
            members.first.locator("button[aria-label^='操作 ']").click()
            page.get_by_text("移出此成员", exact=True).click()
            confirm = page.get_by_role("button", name="移出成员", exact=True)
            repeat(confirm)
            page.wait_for_timeout(350)
        remove()
        report["writes"] = len(changes)
        report["members"] = members.count()
        print(report, flush=True)
        if not args.before:
            assert changes == [{"remove": ["codex"]}], changes
            expect(members).to_have_count(3)
            expect(page.get_by_text("成员调整未确认", exact=False).first).to_be_visible()
            expect(members.first.locator("button[aria-label^='操作 ']")).to_be_disabled()
            path = fixture["rooms_path"]
            reads = lambda: sum(c["method"] == "GET" and c["path"] == path for c in calls)
            before = reads()
            reread = wb.get_by_role("button", name="重新读取成员", exact=True)
            repeat(reread)
            expect(reread).to_have_count(0)
            assert reads() == before + 1 and len(changes) == 1, (reads(), before, changes)
            report["reread"] = reads() - before
            valid = True
            remove()
            expect(members).to_have_count(2)
            assert len(changes) == 2
            report["validRemoval"] = True
        assert not errors, errors
        (args.out / "result.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
        browser.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    for flag in ("before", "legacy"):
        parser.add_argument("--"+flag, action="store_true")
    run(parser.parse_args())
