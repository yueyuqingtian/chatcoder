"""协作额度目录：仅使用内存中的演示快照。禁用外联、真实账号、登录与工具调用。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright


fixture = runpy.run_path(str(Path(__file__).resolve().parent / "design" / "room.browser.py"))
base = "/api/collaboration/accounts"


def button(root, name):
    return root.get_by_role("button", name=name, exact=True)


def repeat(target):
    target.evaluate("el => {el.click();el.click();el.click()}")


def account(i):
    def bucket(n):
        return dict(id=f"q{n}", label=f"演示周期 {n}", window="model" if n else "day", reset_at="",
                    reset_epoch=9999999999, remaining_pct=37 if n else 55, used_pct=45)
    return dict(id=i, provider="codex", label=f"小组 {i:02}", email=f"demo-{i}@example.invalid",
                account_uid=f"synthetic-{i}", is_active=i == 1, plan_type="演示", status="ok", error="",
                min_remaining_pct=37, quota_stale=True, quota_last_success_at=None,
                buckets=[bucket(n) for n in range(101 if i == 1 else 1)])


def run(browser, dist, out):
    page, errors, calls = fixture["open_room"](browser, dist, [], sync_mode=False, workspace=False)
    accounts = [account(i) for i in range(1, 27)]
    reads, writes = [], []

    def route(req):
        m = req.request.method
        u = urlsplit(req.request.url)
        p = u.path
        if p == base and m == "GET" and u.query in ("snapshot=1", "refresh=1"):
            reads.append(u.query)
            return req.fulfill(json=accounts)
        writes.append([m, p.removeprefix(base)])
        if p == base + "/2/refresh" and m == "POST":
            accounts[1]["buckets"][0]["remaining_pct"] = 71
            return req.fulfill(json=accounts[1])
        if p == base + "/2" and m == "PATCH":
            body = req.request.post_data_json
            assert body == {"label": "校对组"}
            accounts[1].update(body)
            return req.fulfill(json=accounts[1])
        if p == base + "/2" and m == "DELETE":
            accounts.pop(1)
            return req.fulfill(json=True)
        errors.append(m + " " + p)
        return req.abort()

    page.route(re.compile(r"^http://local\.ui/api/collaboration/accounts(?:[/?].*)?$"), route)
    page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    page.locator('.wb-settings button[data-page="collaboration"]').click()
    # plan-co25-1 桌面宽度使用分段导航。非隔离服务会先读本地快照，再刷新当前额度。
    page.locator(".wb-collaboration").get_by_role("tab", name="接入与账号", exact=True).click()
    root = page.locator('[data-room-view="accounts"]')
    root.wait_for()
    expect(button(page, "刷新额度")).to_be_enabled()
    assert reads == ["snapshot=1", "refresh=1"], reads
    expect(root.locator(".co-acct-card")).to_have_count(12)
    first = root.get_by_role("article", name="小组 01", exact=True)
    assert button(first, "移除账号").count() == 0 and button(first, "切换使用").count() == 0
    expect(first.locator(".co-quota-row")).to_have_count(1)
    assert first.get_by_text("上次成功额度（非实时）", exact=True).count() == 1
    assert first.get_by_text("重置", exact=False).count() == 0
    button(first, "查看其余 100 项逐模型额度").click()
    assert first.locator(".co-quota-row").count() == 13
    button(first, "加载更多（还剩 88 项）").click()
    assert first.locator(".co-quota-row").count() == 25
    button(first, "收起逐模型额度").click()
    expect(first.locator(".co-quota-row")).to_have_count(1)
    button(root, "下一页").click()
    root.get_by_role("article", name="小组 13", exact=True).wait_for()
    search = root.get_by_label("搜索 Codex 账号", exact=True)
    search.fill("synthetic-2")
    root.get_by_text("没有匹配的账号", exact=True).wait_for()
    search.fill("小组 02")
    card = root.get_by_role("article", name="小组 02", exact=True)
    repeat(button(card, "刷新 小组 02 额度"))
    card.get_by_text("剩余 71%", exact=True).wait_for()
    assert writes == [["POST", "/2/refresh"]], writes
    page.set_viewport_size({"width": 640, "height": 710})
    page.wait_for_timeout(340)
    button(card, "重命名备注").click()
    draft = card.get_by_label("账号备注", exact=True)
    draft.fill(" 校对组 ")
    draft.evaluate("el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,isComposing:true}))")
    page.wait_for_timeout(150)
    assert len(writes) == 1
    assert root.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
    repeat(button(card, "保存"))
    root.get_by_text("没有匹配的账号", exact=True).wait_for()
    search.fill("校对组")
    updated = root.get_by_role("article", name="校对组", exact=True)
    remove = button(updated, "移除账号")
    remove.click()
    page.get_by_text("独立登录资料也会被删除", exact=False).wait_for()
    button(page, "取消").click()
    button(page, "确认移除").wait_for(state="detached")
    assert len(writes) == 2, writes
    remove.click()
    page.screenshot(path=str(out / "account-confirm.png"))
    repeat(button(page, "确认移除"))
    root.get_by_text("没有匹配的账号", exact=True).wait_for()
    assert writes == [["POST", "/2/refresh"], ["PATCH", "/2"], ["DELETE", "/2"]], writes
    search.fill("")
    root.get_by_text("25 个账号", exact=False).wait_for()
    assert reads == ["snapshot=1", "refresh=1", "snapshot=1", "snapshot=1"], reads
    assert root.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
    assert not errors and all(x["method"] == "GET" or
        (x["method"],x["path"]) == ("POST","/api/batch") for x in calls), errors
    page.close()
    return {"rows": 26, "mounted": 12, "modelMeters": [1, 13, 25, 1], "ime": True, "narrow": True,
            "activeProtected": True, "removalCancel": True, "reads": reads, "writes": writes, "errors": errors}


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        result = run(browser, args.dist, args.out)
        browser.close()
        (args.out / "quota.json").write_text(json.dumps(result, indent=2), encoding="utf8")
        print(result)
