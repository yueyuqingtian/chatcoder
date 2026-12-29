"""仅用本机模拟数据检查协作 @ 会话引用。等待新结果、失败、选择时不允许写请求。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).resolve().parent / "design" / "room.browser.py"))


def entry(i, title, **updates):
    row = dict(id=i, kind="chat", title=title, project_id=19, project_name="青屿工作区", archived=False,
               updated_at="2026-12-16",summary_hint="常规会话")
    row.update(updates)
    return row


def run(args):
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch()
        room = fixture["sample_room"]()
        room["members"] = room["members"][-1:]
        page, errors, calls = fixture["open_room"](browser, args.dist, [room], legacy=args.legacy)
        page.set_default_timeout(16000)
        draft = page.locator(".co-composer textarea").first
        chips = page.locator(".co-resource-draft .co-session-chip")
        box = page.get_by_role("listbox", name="可引用的会话列表")
        draft.wait_for()
        held, reads = [], []
        def route(req):
            assert req.request.method == "GET"
            query = parse_qs(urlsplit(req.request.url).query)
            assert query["project_id"] == ["19"] and query["room_id"] == ["73"]
            key = query.get("query", [""])[0]
            reads.append(key)
            if key == "山":
                held.append(req)
            elif key == "海":
                req.fulfill(json=[entry(1,"海上夜读")])
            elif key == "雪" and reads.count(key) == 1:
                req.fulfill(status=503,json=dict(detail="模拟离线"))
            elif key == "雪":
                req.fulfill(json=[entry(3,"雪地笔记"), entry(3,"重复条目"),
                                  entry(73,"本会话",kind="collaboration"),entry(4,"其他目录",project_id=20),
                                  entry(6,"归档笔记",archived=True)])
            else:
                req.fulfill(json=[])
        page.route(re.compile(r"^https?://local\.ui/api/collaboration/session-candidates\?"),route)
        draft.fill("约稿 @海")
        expect(box).to_contain_text("海上夜读")
        draft.fill("约稿 @山")
        for _ in range(65):
            if held: break
            page.wait_for_timeout(20)
        assert held, reads
        draft.press("Enter")
        page.wait_for_timeout(100)
        report = dict(legacy=args.legacy,pendingText=draft.input_value(),stale=chips.count(),reads=reads)
        print(report, flush=True)
        for req in held:
            req.fulfill(json=[entry(2,"山林记事")])
        if not args.before:
            assert report["stale"] == 0 and report["pendingText"] == "约稿 @山", report
            expect(box).to_contain_text("山林记事")
            draft.dispatch_event("keydown", {"key":"Enter","isComposing":True})
            expect(chips).to_have_count(0)
            draft.press("Enter")
            expect(chips).to_contain_text("山林记事")
            expect(draft).to_have_value("约稿 ")
            draft.fill("约稿 @雪")
            retry = page.get_by_role("button", name="重试会话查询", exact=True)
            retry.wait_for()
            draft.press("Enter")
            expect(chips).to_have_count(1)
            expect(draft).to_have_value("约稿 @雪")
            retry.click()
            expect(box.get_by_role("option")).to_have_count(1)
            expect(box).to_contain_text("雪地笔记")
            draft.press("Tab")
            expect(chips).to_have_count(2)
            draft.fill("约稿 @无")
            expect(box).to_contain_text("未找到")
            draft.press("Enter")
            expect(draft).to_have_value("约稿 @无")
            draft.press("Escape")
            expect(box).to_have_count(0)
        assert not errors, errors
        assert not [c for c in calls if c["method"] != "GET"], calls
        (args.out/"result.json").write_text(json.dumps(report, ensure_ascii=False, indent=2),encoding="utf8")
        browser.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    for flag in ("before","legacy"):
        parser.add_argument("--"+flag, action="store_true")
    run(parser.parse_args())
