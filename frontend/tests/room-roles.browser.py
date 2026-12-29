"""协作角色库、并发读写和子代理详情。全程使用离线合成响应，不运行任何真实会话。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
import json
import re
import runpy

from playwright.sync_api import sync_playwright


progress = runpy.run_path(str(Path(__file__).resolve().parent / "design-support" / "room-progress.browser.py"))
fixture = progress["fixture"]


def button(page, name):
    return page.get_by_role("button", name=name, exact=True)


def multi(target):
    target.evaluate("el => {el.click();el.click();el.click()}")


def catalog(browser, dist, out, before):
    page, errors, calls = fixture["open_room"](browser, dist, [], sync_mode=False, workspace=False)
    data = list(fixture["roles"])
    held, reads, writes = [], [], []
    custom = "proof"

    def roles(req):
        m = req.request.method
        key = urlsplit(req.request.url).path.split("/")[-1]
        if m == "GET":
            reads.append(key)
            if len(reads) == 1:
                held.append(req)
                return
            if writes and writes[-1] == "DELETE" and len(reads) == 4:
                return req.fulfill(status=503, json={"detail": "模拟重读失败。"})
            return req.fulfill(json=data)
        writes.append(m)
        if m == "POST" and key == "roles":
            body = req.request.post_data_json
            assert body == dict(name="校对", description="查验书名", responsibilities="章节编号",
                                system_prompt="只返回建议", color="purple", can_plan=True), body
            data.append(dict(id=22, key=custom, is_builtin=False, **body))
            return req.fulfill(json=data[-1])
        if m == "PATCH" and key == custom:
            body = req.request.post_data_json
            if writes.count("PATCH") == 1:
                return req.fulfill(status=409, json={"detail": "模拟冲突，请核对后重试。"})
            data[-1].update(body)
            return req.fulfill(json=data[-1])
        if m == "DELETE" and key == custom:
            data.pop()
            return req.fulfill(json=True)
        errors.append(m + " " + key)
        return req.abort()

    page.route(re.compile(r"^http://local\.ui/api/collaboration/roles(?:/[^/]+)?$"), roles)
    button(page, "连接模型").click()
    page.locator('.wb-settings button[data-page="collaboration"]').click()
    button(page.locator(".wb-collaboration"), "角色分工").click()
    button(page, "新增自定义角色").click()
    editor = page.locator('[data-room-view="editor"]')
    editor.wait_for()
    assert len(held) == 1
    assert button(page, "创建角色").is_disabled()
    for label, value in [("角色名称", " 校对 "), ("一句话定位", "查验书名"), ("核心职责范围", "章节编号"),
                         ("角色执行提示词（自动注入对应成员）", "只返回建议")]:
        editor.get_by_label(label, exact=True).fill(value)
    button(editor, "丁香紫").click()
    editor.get_by_role("switch").click()
    page.set_viewport_size({"width": 640, "height": 710})
    page.wait_for_timeout(310)
    assert editor.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
    multi(button(page, "创建角色"))
    editor.wait_for(state="detached")
    catalog = page.locator('[data-room-view="catalog"]')
    role = button(catalog, "编辑角色 校对")
    role.wait_for()
    assert writes == ["POST"], writes
    held.pop().fulfill(json=fixture["roles"])
    page.wait_for_timeout(230)
    result = {"lateReadLostSavedRole": not role.is_visible(), "reads": len(reads), "writes": writes}
    if not before:
        assert not result["lateReadLostSavedRole"], result
        assert catalog.locator(".co-role-card").count() == 5
        assert catalog.locator('[aria-label^="删除角色"]').count() == 1
        role.click()
        editor.wait_for()
        name = editor.get_by_label("角色名称", exact=True)
        assert name.input_value() == "校对"
        assert editor.get_by_role("switch").get_attribute("aria-checked") == "true"
        name.fill("终校")
        multi(button(page, "保存修改"))
        editor.get_by_role("alert").wait_for()
        assert name.input_value() == "终校" and writes == ["POST", "PATCH"]
        button(page, "保存修改").click()
        editor.wait_for(state="detached")
        remove = button(catalog, "删除角色 终校")
        remove.wait_for()
        page.screenshot(path=str(out / "room-roles.png"))
        remove.click()
        button(page, "取消").click()
        button(page, "确认删除").wait_for(state="detached")
        assert "DELETE" not in writes
        remove.click()
        multi(button(page, "确认删除"))
        remove.wait_for(state="detached")
        assert writes == ["POST", "PATCH", "PATCH", "DELETE"], writes
        assert catalog.locator(".co-role-card").count() == 4
        retry = button(page, "重新读取角色")
        retry.wait_for()
        data.extend(many())
        multi(retry)
        retry.wait_for(state="detached")
        assert len(reads) == 5, reads
        assert catalog.locator(".co-role-card").count() == 24
        button(catalog, "角色下一页").click()
        button(catalog, "编辑角色 编校 21").wait_for()
        search = catalog.get_by_label("搜索角色", exact=True)
        search.fill("不可索引")
        catalog.get_by_text("没有匹配的角色", exact=True).wait_for()
        search.fill("编校 200")
        target = button(catalog, "编辑角色 编校 200")
        target.wait_for()
        target.click()
        editor.get_by_label("角色名称", exact=True).wait_for()
        assert editor.get_by_label("角色名称", exact=True).input_value() == "编校 200"
        button(page, "取消").click()
        editor.wait_for(state="detached")
        assert search.input_value() == "编校 200"
        assert catalog.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
        assert catalog.locator(".co-role-card").count() == 1
        result.update(total=len(data), maxCards=24, searchResults=1, retryReads=1)
    assert not errors and all(x["method"] == "GET" for x in calls), (errors, calls)
    page.close()
    return {**result, "reads": len(reads)}


def many():
    return [dict(id=i + 100, key=f"editor_{i}", name=f"编校 {i}", description="核对书名" * 20,
                 responsibilities="查改缺字", system_prompt="不可索引", color="accent", can_plan=False,
                 is_builtin=False) for i in range(1, 201)]


def assignment(browser, dist, out):
    rows = fixture["roles"] + many()
    page, errors, calls = fixture["open_room"](browser, dist, [], True, 640, 710, role_list=rows)
    launch = page.locator(".co-launch")
    launch.get_by_text("建议组合，可调整", exact=True).wait_for()
    button(launch, "规划编排").click()
    button(launch, "角色与分工").click()
    view = launch.locator('[data-room-view="roles"]')
    search = view.get_by_label("搜索角色", exact=True)
    search.wait_for()
    assert view.locator(".co-assign-row").count() == 24
    search.fill("编校 200")
    group = view.get_by_role("group", name="编校 200 负责人", exact=True)
    owner = button(group, "ChatCoder")
    owner.click()
    search.fill("")
    assert view.locator(".co-assign-row").count() == 24
    search.fill("编校 200")
    assert owner.get_attribute("aria-pressed") == "true"
    assert view.locator(".co-assign-rows").evaluate("el=>el.scrollWidth<=el.clientWidth+1")
    page.screenshot(path=str(out / "assignment.png"))
    button(launch, "创建编排会话").click()
    page.locator(".co-head-members").first.wait_for()
    writes = [entry["body"] for entry in calls if entry["method"] == "POST"]
    assert len(writes) == 1 and writes[0]["roles_config"]["role_owners"]["editor_200"] == "chatcoder"
    assert not errors, errors
    page.close()
    return {"roles": len(rows), "maxRows": 24, "assigned": True, "posts": 1}


def delegates(browser, dist, out, legacy):
    room = progress["record"]("relay")
    job = room["rounds"][0]["jobs"][1]
    job.update(context_id="sample", messages=[dict(id="n", sender="a", recipient="sample", text="已收到核对结果")],
               subagents=[
                   dict(id="a", state="running", title="校对", description="第一次核对",
                        plan=[dict(status="in_progress", step="核对序号")],
                        messages=[dict(id="n2", sender="a", recipient="b", text="请检查附录")],
                        tools=[dict(key="preview", name="read_file", kind="read", state="done", args="{}",
                                    path="sample.md", output="目录")]),
                   dict(id="b", parent_id="a", state="idle", title="校对", stop_reason="error",
                        error="模拟：未收到完整结果")])
    page, errors, calls = fixture["open_room"](browser, dist, [room], True, 860, 780, legacy=legacy)
    root = page.locator(".co-delegates").first
    root.wait_for()
    assert bool(root.get_attribute("data-room-view")) != legacy
    a = button(root, "校对，执行中")
    b = button(root, "校对 2，失败")
    assert a.get_attribute("aria-expanded") == b.get_attribute("aria-expanded") == "false"
    a.focus()
    a.press("Enter")
    root.get_by_text("请检查附录", exact=True).wait_for()
    root.get_by_label("子代理执行计划").get_by_text("核对序号").wait_for()
    root.get_by_label("子代理工具调用").get_by_text("read_file").wait_for()
    b.click()
    root.get_by_text("上级：校对", exact=True).wait_for()
    assert a.get_attribute("aria-expanded") == b.get_attribute("aria-expanded") == "true"
    a.click()
    assert a.get_attribute("aria-expanded") == "false" and b.get_attribute("aria-expanded") == "true"
    root.get_by_role("button", name=re.compile("主代理通信")).click()
    root.get_by_text("已收到核对结果").wait_for()
    page.set_viewport_size({"width": 640, "height": 710})
    page.wait_for_timeout(260)
    assert root.evaluate("el=>el.scrollWidth<=el.clientWidth+1")
    page.screenshot(path=str(out / ("delegates-old.png" if legacy else "delegates.png")))
    assert not errors and all(c["method"] == "GET" for c in calls), (errors, calls)
    page.close()
    return {"legacy": legacy, "independent": True, "narrow": True, "writes": 0}


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--before", action="store_true")
    parser.add_argument("--skip-catalog", action="store_true")
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        result = {}
        if not args.skip_catalog:
            result["catalog"] = catalog(browser, args.dist, args.out, args.before)
            print(result["catalog"], flush=True)
        if not args.before:
            result["assignment"] = assignment(browser, args.dist, args.out)
        result["delegates"] = [delegates(browser, args.dist, args.out, old) for old in (False, True)]
        browser.close()
        (args.out / "room-roles.json").write_text(json.dumps(result, indent=2), encoding="utf8")
        print(result)
