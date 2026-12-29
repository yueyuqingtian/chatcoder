"""协作工作台：真实入口、长记录、筛选、焦点、页游标、原工具详情和只读 Git 空态。"""
from argparse import ArgumentParser
from copy import deepcopy
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
import json
import runpy

from playwright.sync_api import expect, sync_playwright

source = runpy.run_path(str(Path(__file__).resolve().parent / "design-support" / "room-progress.browser.py"))
fixture = source["fixture"]
status = runpy.run_path(str(Path(__file__).resolve().parent / "panels" / "panel_fixture.py"))["status"]


def records():
    room = source["record"]("parallel")
    base = room["rounds"][0]
    room["rounds"] = []
    for i in range(1, 138):
        row = deepcopy(base)
        row.update(id=600+i, prompt=f"阅读笔记 {i:03} · " + ("沿海采风记录" * 40 if i == 137 else "核对上一页的排版"),
                   started=base["started"] + (i-137)*60000)
        for pos, job in enumerate(row["jobs"]):
            job.update(job_id=f"job-{i}-{pos}", started=row["started"]+pos*1100, ended=row["started"]+pos*1100+800)
            if i == 15 and pos == 1:
                job["text"] = "只出现一次的独特搜索短语"
            for tool in job["tools"]:
                tool.update(key=f"read-{i}", started=job["started"], ended=job["ended"])
                if i == 9:
                    tool.update(state="failed", output="未找到对应章节。")
        room["rounds"].append(row)
    return room


def inspect(wb):
    return wb.evaluate("""e=>{
      const box = x=>({width:x.clientWidth,overflow:x.scrollWidth-x.clientWidth});
      return {tabs:box(e.querySelector(".co-wb-tabs")),scroll:box(e.querySelector(".co-wb-scroll")),
         active:e.querySelector('[role=tab][aria-selected=true]')?.getAttribute("aria-label")};
    }""")


def run(args):
    with sync_playwright() as p:
        browser = p.chromium.launch()
        room = records()
        args.out.mkdir(parents=True, exist_ok=True)
        page, errors, calls = fixture["open_room"](browser, args.dist, [room], args.dark, 1380, 900, legacy=args.legacy)
        page.locator(".co-round").last.wait_for(state="attached")
        wb = page.locator(".co-wb:visible")
        if not wb.count():
            page.get_by_role("button", name="展开右侧工作台").click()
        wb.wait_for()
        tab = lambda name: wb.get_by_role("tab", name=name, exact=True)
        button = lambda name: wb.get_by_role("button", name=name, exact=True)
        report = {"legacy": args.legacy, "dark": args.dark}
        tab("成员").focus()
        page.keyboard.press("End")
        expect(tab("记录")).to_be_focused()
        expect(tab("记录")).to_have_attribute("aria-selected", "true")
        history = wb.locator(".co-hist-row")
        expect(history.first).to_contain_text("阅读笔记 137")
        report["historyRows"] = history.count()
        report["history"] = inspect(wb)
        wb.screenshot(path=str(args.out / "history.png"))
        print(report, flush=True)
        if not args.before:
            expect(history).to_have_count(24)
            button("下一页记录").click()
            expect(history.first).to_contain_text("阅读笔记 113")
        query = wb.get_by_label("筛选协作轮次或回复")
        query.fill("独特搜索短语")
        expect(history).to_have_count(1)
        expect(history.first).to_contain_text("阅读笔记 015")
        query.fill("不存在的搜索记录")
        expect(wb).to_contain_text("没有匹配的协作记录")
        query.fill("")
        expect(history.first).to_contain_text("阅读笔记 137")
        tab("活动").click()
        tools = wb.locator(".co-act-item")
        tools.first.wait_for()
        report["activityRows"] = tools.count()
        if not args.before:
            expect(tools).to_have_count(60)
            button("下一页活动").click()
            expect(tools).to_have_count(60)
            button("下一页活动").click()
            expect(tools).to_have_count(17)
        else:
            wb.get_by_role("button", name="更多活动", exact=False).click()
            report["activityAfter"] = tools.count()
        button("失败").click()
        expect(tools).to_have_count(1)
        button("清除筛选").click()
        if not args.before:
            expect(tools).to_have_count(60)
        wb.get_by_role("button", name="交接快照", exact=False).click()
        expect(wb).to_contain_text("近期全员轮次")
        report["activity"] = inspect(wb)
        wb.screenshot(path=str(args.out / "activity.png"))
        valid = args.before
        git_reads = []

        def read_status(route):
            assert route.request.method == "GET"
            q = parse_qs(urlsplit(route.request.url).query)
            git_reads.append(q)
            assert q["project_id"] == [str(room["project"])] and "session_id" not in q
            body = dict(status(), branch="room-history") if valid else {"branch": "incomplete"}
            route.fulfill(json=body)

        page.route("**/api/git/status?*", read_status)
        tab("Git").click()
        wb.locator(".gp-panel").wait_for()
        report["gitVue"] = wb.locator(".wb-git").count()
        if not args.before:
            assert report["gitVue"] == int(not args.legacy)
            expect(wb).to_contain_text("Git 状态不完整")
            valid = True
            button("刷新状态").click()
        expect(wb).to_contain_text("room-history")
        report["statusReads"] = len(git_reads)
        page.set_viewport_size({"width": 640, "height": 700})
        page.wait_for_timeout(350)
        page.screenshot(path=str(args.out / "narrow.png"))
        if not wb.count():
            page.get_by_role("button", name="展开右侧工作台").click()
        tab("记录").click()
        expect(history.first).to_contain_text("阅读笔记 137")
        report["small"] = inspect(wb)
        wb.screenshot(path=str(args.out / "small.png"))
        if not args.before:
            for view in ["activity", "history", "small"]:
                assert all(report[view][part]["overflow"] <= 1 for part in ("tabs", "scroll")), report
        assert not errors, errors
        writes = [c for c in calls if c["method"] != "GET" and c["path"].startswith(fixture["root"])]
        assert not writes, writes
        print(report, flush=True)
        (args.out / "result.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
        browser.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    for flag in ("dark", "before", "legacy"):
        parser.add_argument("--"+flag, action="store_true")
    run(parser.parse_args())
