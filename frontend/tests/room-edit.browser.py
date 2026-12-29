"""仅使用合成内容，验证重命名和角色分工的错误/不符/确认回执。"""
from argparse import ArgumentParser
from copy import deepcopy
from pathlib import Path
import json
import runpy

from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).resolve().parent / "design" / "room.browser.py"))


def trial(browser, args, phase):
    room = fixture["sample_room"]()
    room.update(roles_config=dict(planner_agent="codex", auto_review=True, max_rework_rounds=1,
                                 role_owners={"planner":"codex","reviewer":"chatcoder"}))
    room["members"][0]["roles"] = ["planner"]
    room["members"][2]["roles"] = ["reviewer"]
    page, errors, calls = fixture["open_room"](browser,args.dist,[room],legacy=args.legacy)
    page.set_default_timeout(15000)
    page.locator(".co-head").wait_for()
    writes, held = [], []
    def capture(req):
        if req.request.method == "GET":
            return req.fulfill(json=dict(more=False,rounds=[],queue=[]))
        assert req.request.method == "PATCH"
        writes.append(req.request.post_data_json)
        held.append(req)
    page.route("**/api/collaboration/rooms/73",capture)
    def open_dialog():
        page.locator(".co-head").get_by_role("button", name="会话更多操作", exact=True).click()
        page.get_by_text("重命名" if phase=="title" else "角色与分工配置", exact=True).click()
        modal.wait_for()
    modal = page.get_by_role("dialog",name="重命名会话" if phase=="title" else "配置角色与分工",exact=True)
    save = modal.get_by_role("button",name="保存" if phase=="title" else "保存分工",exact=True)
    open_dialog()
    if phase=="title":
        field = modal.get_by_role("textbox")
        title = "春日读书清单"
        field.fill(title)
    elif phase=="review":
        field = modal.get_by_role("switch", name="审查自动返工",exact=True)
        field.click()
        expect(field).to_have_attribute("aria-checked","false")
    else:
        group = modal.get_by_role("group",name="审查 负责人",exact=True)
        field = group.get_by_role("button",name="不指定",exact=True)
        field.click()
        expect(field).to_have_attribute("aria-pressed","true")
    def submit(correct):
        save.evaluate("b=>{b.click();b.click();b.click()}")
        for _ in range(50):
            if held: break
            page.wait_for_timeout(20)
        page.wait_for_timeout(150)
        assert len(held)==1,writes
        body = writes[-1]
        if phase=="title":
            assert body==dict(title=title)
        if phase=="clear":
            assert "reviewer" not in body["roles_config"]["role_owners"]
            if args.replace:
                assert body.get("replace_role_owners") is True
        reply = deepcopy(room)
        if correct:
            reply.update({k:v for k,v in body.items() if k in ("roles_config","title")})
            if phase=="clear":
                reply["members"][2]["roles"] = []
        reply["updated"] += len(writes)
        if correct:
            # 写入已确认后，列表重读也应返回新的合成快照。
            room.update(reply)
        held.pop().fulfill(json=reply)
        page.wait_for_timeout(400)
    submit(False)
    report = dict(action=phase, legacy=args.legacy, closed=not modal.is_visible(), requests=len(writes))
    print(report,flush=True)
    if not args.before:
        expect(modal).to_be_visible()
        expect(modal.get_by_role("alert")).to_be_visible()
        if phase=="title":
            expect(field).to_have_value(title)
        elif phase=="review":
            expect(field).to_have_attribute("aria-checked","false")
        else:
            expect(field).to_have_attribute("aria-pressed","true")
        submit(True)
        expect(modal).to_have_count(0)
        if phase=="title":
            expect(page.locator(".co-head")).to_contain_text(title)
        else:
            open_dialog()
            if phase=="review":
                expect(field).to_have_attribute("aria-checked","false")
            else:
                expect(field).to_have_attribute("aria-pressed","true")
        report["retry"] = len(writes)
    assert not errors, errors
    assert not [c for c in calls if c["method"] != "GET"]
    page.close()
    return report


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    for flag in ("before","legacy","replace"):
        parser.add_argument("--"+flag, action="store_true")
    args = parser.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as p:
        browser=p.chromium.launch()
        reports=[trial(browser,args,k) for k in ["title","review","clear"]]
        (args.out/"result.json").write_text(json.dumps(reports,indent=2),encoding="utf8")
        browser.close()
