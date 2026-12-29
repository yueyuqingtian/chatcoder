"""合成协作目录：列表失效通知、并发房间推送、乱序回执与确切移除。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).resolve().parent / "design" / "room.browser.py"))


def trial(browser,args):
    sample = fixture["sample_room"]()
    page, errors, calls = fixture["open_room"](browser,args.dist,[sample],legacy=args.legacy)
    page.set_default_timeout(20000)
    head = page.locator(".co-head")
    head.wait_for()
    row = {k:v for k,v in sample.items() if k not in ("rounds","queue")}
    def named(label,delta):
        return dict(row,title=label,updated=row["updated"]+delta)
    directory, room, held, reads = [], [], [], []
    snapshot = [row]
    pause = False

    def read(route):
        assert route.request.method == "GET"
        reads.append(True)
        if pause:
            held.append(route)
            return
        route.fulfill(json=snapshot)

    page.route("**/api/collaboration/rooms",read)
    page.route_web_socket(re.compile(r"^wss?://local\.ui/ws/collaboration$"),lambda wire:directory.append(wire))
    page.route_web_socket(re.compile(r"^wss?://local\.ui/ws/collaboration/73$"),lambda wire:room.append(wire))
    page.reload(wait_until="domcontentloaded")
    head.wait_for()
    for _ in range(300):
        if directory and room and reads:break
        page.wait_for_timeout(20)
    assert room and directory and reads
    page.wait_for_timeout(300)
    reads.clear()
    def notify():
        directory[-1].send('{"event":"rooms.changed"}')
    def push(item):
        room[-1].send(json.dumps(dict(event="room.updated",payload=item),ensure_ascii=False))
    def wait_held():
        for _ in range(200):
            if held:break
            page.wait_for_timeout(20)
        assert held
    def resume():
        nonlocal pause
        pause=False
        for req in held:
            req.fulfill(json=snapshot)
        held.clear()
        page.wait_for_timeout(400)
    pause=True
    for _ in range(40):
        notify()
    wait_held()
    page.wait_for_timeout(450)
    first=len(held)
    latest=named("已核对的分工",2)
    push(latest)
    expect(head).to_contain_text(latest["title"])
    snapshot=[named("过期目录",1)]
    resume()
    result=dict(legacy=args.legacy,initial=first,reads=len(reads),
                pushSurvived=latest["title"] in head.inner_text())
    push(row)
    page.wait_for_timeout(180)
    result["lateEventRejected"]=latest["title"] in head.inner_text()
    print(result,flush=True)
    if not args.before:
        assert first==1 and len(reads)==2,result
        assert result["pushSurvived"] and result["lateEventRejected"]
        fresh=named("服务端新标题",3)
        snapshot=[fresh]
        notify()
        expect(head).to_contain_text(fresh["title"])
        # 一次在途读取：若时间戳相同但推送发生在读取之后，优先保留推送。
        pause=True
        notify()
        wait_held()
        tie=named("同刻最后变更",3)
        push(tie)
        expect(head).to_contain_text(tie["title"])
        resume()
        expect(head).to_contain_text(tie["title"])
        # 旧空列表不足以证明刚刚更新的房间已删除；下一次明确重读确实为空才能离开。
        pause=True
        notify()
        wait_held()
        live=named("仍在协作",4)
        push(live)
        expect(head).to_contain_text(live["title"])
        snapshot=[]
        resume()
        expect(head).to_contain_text(live["title"])
        notify()
        # 新建页与对话共用 .co-head；确认路由、存储和启动表单已同步。
        expect(head).to_contain_text("新建协作")
        expect(page.locator(".co-start .co-launch")).to_be_visible()
        assert not page.evaluate("localStorage.getItem('cc.collaboration.room')")
        result.update(sameTimestamp=True,oldEmptyIgnored=True,removed=True)
    assert not errors,errors
    assert not [r for r in calls if r["method"]!="GET"]
    page.close()
    return result


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    for flag in ("before","legacy"):
        parser.add_argument("--"+flag,action="store_true")
    args=parser.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as p:
        browser=p.chromium.launch()
        result=trial(browser,args)
        (args.out/"result.json").write_text(json.dumps(result,indent=2),encoding="utf8")
        browser.close()
