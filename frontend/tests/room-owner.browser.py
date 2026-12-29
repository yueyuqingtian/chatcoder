"""回放基准导出的双端纯合成回执，不连接服务、账号或实际项目。"""
from argparse import ArgumentParser
from copy import deepcopy
from pathlib import Path
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).resolve().parent / "design" / "room.browser.py"))


def trial(browser, args, backend, rows):
    current = deepcopy(rows[0]["response"])
    assert current["id"] == 8 and current["project"] == 1
    assert current["roles_config"]["role_owners"] == {"planner":"chatcoder", "reviewer":"codex"}
    fixture["projects"][0]["id"] = current["project"]
    page, errors, calls = fixture["open_room"](browser, args.dist, [current], legacy=args.legacy)
    page.set_default_timeout(20000)
    sockets, writes = [], []

    def handle(req):
        if req.request.method == "GET":
            return req.fulfill(json=dict(more=False,rounds=[],queue=[]))
        assert req.request.method == "PATCH"
        body = req.request.post_data_json
        writes.append(body)
        if len(writes) == 1:
            return req.fulfill(status=422, json={"detail":"合成旧端暂不支持撤回"})
        assert len(writes) == 2, writes
        return req.fulfill(json=rows[1]["response"])

    page.route("**/api/collaboration/rooms/8",handle)
    page.route_web_socket(re.compile(r"^wss?://local\.ui/ws/collaboration/8"), lambda wire:sockets.append(wire))
    page.reload(wait_until="domcontentloaded")
    page.locator(".co-head").wait_for()
    for _ in range(100):
        if sockets: break
        page.wait_for_timeout(20)
    assert sockets
    modal = page.get_by_role("dialog", name="配置角色与分工", exact=True)
    save = modal.get_by_role("button", name="保存分工", exact=True)
    def edit():
        page.locator(".co-head").get_by_role("button",name="会话更多操作",exact=True).click()
        page.get_by_text("角色与分工配置", exact=True).click()
        modal.wait_for()

    def role(name):
        return modal.get_by_role("group",name=name+" 负责人",exact=True)

    def click_save():
        save.evaluate("b=>{b.click();b.click();b.click()}")

    edit()
    expect(role("统筹").get_by_role("button",name="不指定",exact=True)).to_have_count(0)
    lead = role("统筹").get_by_role("button",name="ChatCoder",exact=True)
    expect(lead).to_have_attribute("aria-pressed","true")
    lead.click()
    expect(lead).to_have_attribute("aria-pressed","true")
    withdraw = role("审查").get_by_role("button",name="不指定",exact=True)
    withdraw.click()
    expect(withdraw).to_have_attribute("aria-pressed","true")
    click_save()
    expect(modal.get_by_role("alert")).to_contain_text("撤回分工未获确认")
    expect(withdraw).to_have_attribute("aria-pressed","true")
    page.wait_for_timeout(180)
    assert len(writes)==1 and writes[0]==dict(replace_role_owners=True,roles_config=rows[1]["response"]["roles_config"]),writes
    click_save()
    expect(modal).to_have_count(0)
    assert len(writes)==2 and writes[1]==writes[0]
    edit()
    expect(withdraw).to_have_attribute("aria-pressed","true")
    # 同一房间同一成员，外层仅标题有变时不应丢失输入；分工变化后须显式复核。
    sockets[-1].send(json.dumps(rows[2]["event"]))
    role("审查").get_by_role("button",name="Codex",exact=True).click()
    change = deepcopy(rows[3]["event"])
    change["payload"]["title"] = "另一客户端已修改分工"
    sockets[-1].send(json.dumps(change))
    expect(page.locator(".co-head")).to_contain_text("另一客户端已修改分工")
    click_save()
    expect(modal.get_by_role("alert")).to_contain_text("成员或角色分工已变更")
    assert len(writes)==2
    assert not errors,errors
    assert not [r for r in calls if r["method"]!="GET"]
    result = dict(backend=backend,legacy=args.legacy,patches=len(writes),autoReplay=0,staleWrites=0)
    print(result,flush=True)
    page.close()
    return result


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--receipts",required=True,type=Path)
    parser.add_argument("--legacy",action="store_true")
    args=parser.parse_args()
    samples=json.loads(args.receipts.read_text(encoding="utf-8-sig"))
    args.out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as p:
        browser=p.chromium.launch()
        result=[trial(browser,args,k,samples[k]) for k in ("python","rust")]
        (args.out/"result.json").write_text(json.dumps(result,indent=2),encoding="utf8")
        browser.close()
