"""协作三端模型表仅使用合成来源；无真实供应商、外部扫描、发信和模型运行。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).resolve().parent / "design" / "room.browser.py"))


def catalog(n):
    for i in range(n):
        label = f"悠读 {i:04d}"
        pool = f"青屿 {i//100:02d}"
        yield dict(id=f"mock-{i}" if i else "chatcoder-sample", model_name=label, provider_id=i//100,
                   provider_name=pool, name=pool + " / " + label, efforts=["low", "medium", "high"],
                   default="medium", window=128000)


def case(browser,args,setup):
    room = fixture["sample_room"]()
    page, errors, calls = fixture["open_room"](browser,args.dist,[] if setup else [room],
                                              args.dark,1380,820,legacy=args.legacy)
    page.set_default_timeout(25000)
    data = list(catalog(args.count))
    writes, reads = [], []
    def models(req):
        assert req.request.method == "GET"
        reads.append(1)
        req.fulfill(json=dict(agent="chatcoder",models=data,installed=True,error=""))
    def edit(req):
        if req.request.method == "GET":
            return req.fulfill(json=dict(more=False,rounds=[],queue=[]))
        assert not setup and req.request.method == "PATCH"
        body = req.request.post_data_json
        writes.append(body)
        room["members"][-1].update(**body["update"][0],name=data[-1]["name"])
        room["updated"] += 1
        req.fulfill(json=room)
    page.route(re.compile(r"^https?://local\.ui/api/collaboration/agents/chatcoder(?:\?|$)"),models)
    page.route("**/api/collaboration/rooms/73",edit)
    page.reload(wait_until="domcontentloaded")
    if not setup:
        page.locator(".co-composer .co-ms-trigger").first.click()
        target = page.locator(".co-ms-pop")
    else:
        target = page.locator(".co-setup")
    target.wait_for()
    if setup:
        target.get_by_role("button",name="成员与模型",exact=True).click()
    if args.before or args.legacy:
        target.get_by_label("ChatCoder 模型", exact=True).click()
        options = page.get_by_role("option")
        options.first.wait_for()
        report = dict(setup=setup, mounted=options.count(), reads=len(reads))
        print(report, flush=True)
        page.keyboard.press("Escape")
    else:
        select = target.locator('.wb-room-model[data-provider="chatcoder"]')
        select.click()
        options = page.locator(".wb-room-model-menu .n-base-select-option")
        options.first.wait_for()
        report = dict(setup=setup, mounted=options.count(), reads=len(reads))
        print(report, flush=True)
        assert 0 < report["mounted"] < 70
        query = select.locator("input").first
        expect(query).to_have_attribute("aria-label","ChatCoder 模型")
        query.fill(data[-1]["model_name"])
        expect(options).to_have_count(1)
        expect(options).to_contain_text(data[-1]["model_name"])
        page.wait_for_timeout(270)
        page.screenshot(path=str(args.out / ("setup.png" if setup else "switcher.png")))
        if setup:
            query.press("Enter")
        else:
            options.first.click()
        expect(select).to_contain_text(data[-1]["model_name"])
        assert not setup or not writes
        if not setup:
            assert len(writes)==1 and writes[0]["update"][0]["model"]==data[-1]["id"],writes
            select.click()
            options.first.wait_for()
            query.press("Escape")
            expect(target).to_be_visible()
            page.wait_for_timeout(300)
            report["escape"] = options.evaluate_all("""els => {
              const node=els[0], b=node?.getBoundingClientRect();
              return {retained:els.length, visible:els.filter(e=>e.getClientRects().length>0).length,
                atPoint:!!node&&node.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))};
            }""")
            print(report["escape"], flush=True)
            expect(page.locator(".wb-room-model-menu:visible")).to_have_count(0)
            assert not report["escape"]["atPoint"]
        assert target.evaluate("e=>e.scrollWidth-e.clientWidth") <= 1
    assert not errors,errors
    assert not [c for c in calls if c["method"]!="GET"], calls
    page.close()
    return report


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--count", type=int, default=641)
    for flag in ("before","legacy","dark"):
        parser.add_argument("--"+flag,action="store_true")
    args = parser.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch()
        cases = [case(browser,args,setup) for setup in [False,True]]
        (args.out/"result.json").write_text(json.dumps(cases,indent=2),encoding="utf8")
        browser.close()
