"""真实会话输入框的队列写回归。HTTP 与 WS 全部本地替身，不调用模型或真实文件。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

support = runpy.run_path(str(Path(__file__).resolve().parent / "design-support" / "room-progress.browser.py"))
base = "/api/collaboration/rooms/73"


def exercise(browser, args, operation):
    room = support["record"]("relay")
    queued = room["queue"][0]
    queued["prompt"] = "队列原文"
    if operation.endswith("-send"):
        room = support["record"]("parallel")
    page, errors, calls = support["fixture"]["open_room"](browser, args.dist, [room], legacy=args.legacy)
    page.set_default_timeout(20000)
    draft = page.locator(".co-composer textarea").first
    pending = page.locator('.co-queue [data-queue-item="q0"]')
    if not operation.endswith("-send"):
        expect(pending).to_contain_text(queued["prompt"])
    else:
        page.locator(".co-round").first.wait_for()
    writes, held = [], []
    def receive(req):
        p = urlsplit(req.request.url).path
        writes.append([req.request.method, p.removeprefix(base)])
        held.append(req)
    page.route(re.compile(r"^https?://local\.ui/api/collaboration/rooms/73/(?:queue|send)(?:$|/)"), receive)
    def click(label):
        op = page.get_by_role("button", name=label, exact=True)
        expect(op).to_be_enabled()
        op.evaluate("b=>{b.click();b.click();b.click()}")
        page.wait_for_timeout(280)
    def answer(payload):
        assert held, writes
        for req in held:
            req.fulfill(json=payload)
        held.clear()
        page.wait_for_timeout(350)
    if operation == "busy-edit":
        draft.fill("先写入的内容")
        click("编辑排队消息")
        expect(draft).to_have_value("先写入的内容")
        expect(page.locator(".co-error-banner")).to_contain_text("输入框")
        expect(pending).to_contain_text("队列原文")
    elif operation == "reject-send":
        draft.fill("检查阅读器样式")
        click("发送")
        answer(dict(id=907,prompt="错误会话内容",running=True,jobs=[]))
        expect(draft).to_have_value("检查阅读器样式")
        expect(page.locator(".co-error-banner")).to_contain_text("草稿已保留")
    elif operation == "accept-send":
        draft.fill("检查阅读器样式")
        click("发送")
        draft.fill("新草稿")
        sent = dict(room["rounds"][0],id=907,prompt="检查阅读器样式")
        room["rounds"].append(sent)
        answer(sent)
        expect(draft).to_have_value("新草稿")
    elif operation == "reject-edit":
        click("编辑排队消息")
        answer(dict(removed=False, queue=[]))
        if not args.before:
            expect(draft).to_have_value("")
            expect(page.locator(".co-error-banner")).to_be_visible()
    elif operation == "delay-edit":
        click("编辑排队消息")
        draft.fill("稍后写入的草稿")
        room.update(queue=[], queued=0)
        answer(dict(removed=True,queue=[]))
        if not args.before:
            expect(draft).to_have_value("稍后写入的草稿")
            restore = page.get_by_role("button", name="恢复排队草稿", exact=True)
            expect(restore).to_be_disabled()
            page.set_viewport_size({"width":640,"height":660})
            page.wait_for_timeout(420)
            held_panel = page.get_by_role("group", name="待恢复的排队草稿")
            page.screenshot(path=str(args.out / "recover.png"))
            assert held_panel.evaluate("e=>e.scrollWidth-e.clientWidth") <= 1
            held_panel.get_by_text("放弃",exact=True).click()
            held_panel.get_by_text("取消",exact=True).click()
            draft.fill("")
            restore.click()
            expect(draft).to_have_value("队列原文")
            expect(restore).to_have_count(0)
    elif operation == "reject-queue":
        draft.fill("不能清掉的草稿")
        click("加入排队")
        answer(dict(queued=False,queue=[queued]))
        if not args.before:
            expect(draft).to_have_value("不能清掉的草稿")
            expect(page.locator(".co-error-banner")).to_be_visible()
    elif operation == "accept-queue":
        draft.fill("继续检查")
        click("加入排队")
        added = dict(queued,id="q1",prompt="继续检查")
        room.update(queue=[queued,added], queued=2)
        answer(dict(queued=True,item=added,queue=[queued,added]))
        expect(draft).to_have_value("")
        expect(page.locator(".co-queue")).to_contain_text("继续检查")
    elif operation == "flush":
        click("立即插队发送：停止本轮并发送")
        queued.update(flushing=True)
        answer(dict(started=False,flushing=True,queue=[queued]))
        expect(pending).to_contain_text("正在插队")
    elif operation == "remove":
        click("移出队列")
        room.update(queue=[],queued=0)
        answer(dict(removed=True,queue=[]))
        expect(pending).to_have_count(0)
    summary = dict(operation=operation, writes=len(writes), draft=draft.input_value(), legacy=args.legacy)
    print(summary, flush=True)
    if not args.before:
        assert len(writes) == (0 if operation == "busy-edit" else 1), writes
    assert not errors, errors
    assert not [c for c in calls if c["method"] != "GET"], calls
    page.close()
    return summary


def run(args):
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch()
        operations = ["reject-edit", "delay-edit", "reject-queue", "accept-queue", "flush", "remove"]
        if not args.before:
            operations.extend(["busy-edit", "reject-send", "accept-send"])
        results = [exercise(browser, args, op) for op in operations]
        (args.out/"result.json").write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    for flag in ("before","legacy"):
        parser.add_argument("--"+flag, action="store_true")
    run(parser.parse_args())
