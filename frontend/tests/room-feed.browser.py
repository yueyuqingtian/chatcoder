"""协作流：本地截获真实 WS、延迟 HTTP，复现旧页面覆盖新队列与运行切换重连。"""
from argparse import ArgumentParser
from copy import deepcopy
from pathlib import Path
from urllib.parse import urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

source = runpy.run_path(str(Path(__file__).resolve().parent / "design-support" / "room-progress.browser.py"))
fixture = source["fixture"]


def run(args):
    with sync_playwright() as p:
        browser = p.chromium.launch()
        room = source["record"]("relay")
        old = room["rounds"][0]
        room["queue"][0]["prompt"] = "旧排队提示"
        queue = [dict(room["queue"][0], prompt="最新排队提示")]
        latest = deepcopy(old)
        latest["jobs"][1]["text"] = "增量片段编号零"
        latest["rev"] = 10
        args.out.mkdir(parents=True, exist_ok=True)
        page, errors, calls = fixture["open_room"](browser, args.dist, [room], legacy=args.legacy)
        page.locator(".co-round").last.wait_for(state="attached")
        wires, held, reads = [], [], []
        block = True
        def fetch(route):
            url = urlsplit(route.request.url)
            assert route.request.method == "GET"
            reads.append(url.query)
            if block:
                held.append(route)
            else:
                route.fulfill(json=dict(rounds=[latest], queue=queue, more=False))

        page.route(re.compile(r"^https?://local\.ui/api/collaboration/rooms/73(?:\?|$)"), fetch)
        page.route_web_socket(re.compile(r"^wss?://local\.ui/ws/collaboration/73"), lambda wire: wires.append(wire))
        page.reload(wait_until="domcontentloaded")
        for _ in range(250):
            if wires and held:
                break
            page.wait_for_timeout(30)
        assert wires and held
        count = 0
        def event(kind, body):
            nonlocal count
            if kind == "round.snapshot":
                count += 1
            wires[-1].send(json.dumps(dict(event=kind, payload=body), ensure_ascii=False))

        event("round.snapshot", latest)
        event("room.queue", {"items":queue})
        body = page.locator("#co-901-job-1")
        queued = page.locator(".co-queue")
        expect(body).to_contain_text("增量片段编号零")
        expect(queued).to_contain_text("最新排队提示")
        page.wait_for_timeout(320)
        report = {"legacy":args.legacy, "held":len(held), "connections":len(wires)}
        block = False
        for req in held:
            req.fulfill(json=dict(rounds=[old], queue=room["queue"], more=False))
        page.wait_for_timeout(350)
        report["queuePreserved"] = "最新排队提示" in queued.inner_text()
        report["progressPreserved"] = "增量片段编号零" in body.inner_text()
        print(report, flush=True)
        if not args.before:
            assert report["held"] == report["connections"] == 1, report
            assert report["queuePreserved"] and report["progressPreserved"], report
        for number in range(11, 111):
            latest["rev"] = number
            latest["jobs"][1]["text"] = f"阅读位置同步至 {number:03}"
            event("round.snapshot", latest)
        event("round.snapshot", old)
        expect(body).to_contain_text("阅读位置同步至 110")
        latest.update(rev=111, running=False)
        for job in latest["jobs"]:
            job["state"] = "done"
        latest["jobs"][1]["text"] = "本轮终态已经保留"
        latest["jobs"][2]["text"] = "已完成复核"
        queue.clear()
        room.update(running=False, queued=0, active=[], active_targets=[])
        event("room.queue", {"items":[]})
        event("round.snapshot", latest)
        event("room.updated", {k:v for k,v in room.items() if k not in ("rounds", "queue")})
        expect(body).to_contain_text("本轮终态已经保留")
        page.wait_for_timeout(600)
        event("round.snapshot", old)
        page.wait_for_timeout(200)
        expect(body).to_contain_text("本轮终态已经保留")
        expect(page.locator(".co-job-card[data-state=running]")).to_have_count(0)
        report.update(finalConnections=len(wires), reads=reads, snapshotCount=count)
        print(report, flush=True)
        if not args.before:
            assert report["finalConnections"] == 1
        assert not errors, errors
        assert not [c for c in calls if c["method"] != "GET" and c["path"].startswith(fixture["root"])]
        (args.out / "result.json").write_text(json.dumps(report, indent=2), encoding="utf8")
        browser.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    for flag in ("before", "legacy"):
        parser.add_argument("--"+flag, action="store_true")
    run(parser.parse_args())
