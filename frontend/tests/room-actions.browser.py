"""协作菜单：所有创建、删除仅在本地内存回执中模拟，不触达真实会话。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import runpy

from playwright.sync_api import expect, sync_playwright

source = runpy.run_path(str(Path(__file__).resolve().parent / "design-support" / "room-progress.browser.py"))
fixture = source["fixture"]


def run(args):
    with sync_playwright() as p:
        args.out.mkdir(parents=True, exist_ok=True)
        browser = p.chromium.launch()
        for operation in ("remove", "same"):
            room = source["record"]("parallel")
            page, errors, calls = fixture["open_room"](browser, args.dist, [room], legacy=args.legacy)
            page.locator(".co-round").last.wait_for(state="attached")
            reads, writes, held = [], [], []
            valid = False
            rows = [{k:v for k,v in room.items() if k not in ("queue","rounds")}]
            rooms = fixture["rooms_path"]
            def route(req):
                method = req.request.method
                if method == "GET":
                    reads.append(method)
                    return req.fulfill(json=rows)
                assert method == "POST" and operation == "same"
                writes.append(method)
                body = req.request.post_data_json
                assert body["project"] == room["project"]
                assert [m["agent"] for m in body["members"]] == [m["agent"] for m in room["members"]]
                record = dict(rows[-1], id=74+len(writes), project=room["project"] if valid else 20, title="新协作")
                rows.insert(0, record)
                if not valid:
                    held.append((req,record))
                    return
                req.fulfill(json=record)
            def remove(req):
                if req.request.method != "DELETE":
                    return req.fallback()
                writes.append("DELETE")
                if valid:
                    rows.clear()
                req.fulfill(json=valid)
            page.route("**" + rooms, route)
            page.route("**" + rooms + "/73", remove)
            def current():
                return page.evaluate("localStorage.getItem('cc.collaboration.room')")
            def pick(label):
                page.locator(".co-head").get_by_role("button", name="会话更多操作", exact=True).click()
                page.get_by_text(label, exact=True).click()
            def confirm():
                page.get_by_role("button", name="永久删除", exact=True).evaluate("e=>{e.click();e.click();e.click()}")
            if operation == "remove":
                pick("删除会话")
                page.get_by_role("button", name="取消", exact=True).click()
                assert not writes
                pick("删除会话")
                confirm()
            else:
                pick("按相同成员新建")
                for _ in range(40):
                    if held: break
                    page.wait_for_timeout(20)
                assert held
                pick("按相同成员新建")
                page.wait_for_timeout(200)
                for req, result in held:
                    req.fulfill(json=result)
            page.wait_for_timeout(500)
            report = dict(operation=operation, legacy=args.legacy, writes=len(writes), reads=len(reads), current=current())
            print(report, flush=True)
            if not args.before:
                assert len(writes) == 1 and current() == "73", report
                valid = True
                if operation == "remove":
                    pick("删除会话")
                    confirm()
                    page.locator(".co-setup").wait_for()
                    assert current() in (None,"","0"), current()
                else:
                    pick("按相同成员新建")
                    page.wait_for_function("localStorage.getItem('cc.collaboration.room') === '76'")
                assert len(writes) == 2 and not errors, (writes,errors)
                report["confirmed"] = True
            (args.out / (operation+".json")).write_text(json.dumps(report, indent=2),encoding="utf8")
            page.close()
        browser.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    for flag in ("before", "legacy"):
        parser.add_argument("--"+flag, action="store_true")
    run(parser.parse_args())
