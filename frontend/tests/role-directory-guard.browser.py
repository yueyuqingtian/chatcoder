"""桌面普通包的协作角色目录：只读合成数据、在途保护和写入回执。禁用外网、真实会话与命令。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright

fixture = runpy.run_path(str(Path(__file__).resolve().parent / "design" / "room.browser.py"))
roles_url = re.compile(r"^http://local\.ui/api/collaboration/roles(?:/[^/]+)?$")
sample = dict(id=22, key="proof", name="终校", description="查验书名", responsibilities="核对章节编号",
              system_prompt="仅供编辑界面的合成字段", color="purple", can_plan=False, is_builtin=False)


def btn(page, name):
    return page.get_by_role("button", name=name, exact=True)


def several(item):
    item.evaluate("e => {e.click(); e.click(); e.click()}")


def until(page, done):
    for _ in range(240):
        if done():
            return
        page.wait_for_timeout(35)
    raise AssertionError("未收到预期的本地响应")


def open_settings(page, classic):
    if classic:
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        page.locator(".settings-sidebar .sb-list button.sb-nav-item").filter(has_text="协作").first.click()
    else:
        btn(page, "连接模型").click()
        page.locator('.wb-settings button[data-page="collaboration"]').click()
    page.get_by_text("角色分工", exact=True).first.wait_for()


def role_directory(browser, dist, out, classic, before):
    page, errors, others = fixture["open_room"](browser, dist, [], dark=True, sync_mode=False,
                                                  workspace=False, legacy=classic)
    observed = []
    page.on("request", lambda req: observed.append(Path(urlsplit(req.url).path).name.split("-")[0])
            if req.resource_type == "script" else None)
    data = [dict(row) for row in fixture["roles"]] + [dict(sample)]
    writes, held, reads = [], [], []
    report = dict(classic=classic, writes=writes, errors=errors, widths=[])
    tag = "classic" if classic else "vue"

    def serve(route):
        req = route.request
        method, key = req.method, urlsplit(req.url).path.rsplit("/", 1)[-1]
        if method == "GET" and key == "roles":
            reads.append(len(data))
            return route.fulfill(json=data)
        writes.append(method)
        if method == "PATCH" and key == "proof":
            values = req.post_data_json
            assert values == {k: v for k, v in dict(sample, name="审校").items()
                              if k not in ("id", "key", "is_builtin")}, values
            if writes.count(method) == 1:
                held.append(route)
                return
            if writes.count(method) == 2:
                # 标识符和名字正确，规划权限错误。不能将错误回执发布为已保存。
                return route.fulfill(json=dict(sample, name="审校", can_plan=True))
            data[-1].update(values)
            return route.fulfill(json=data[-1])
        if method == "DELETE" and key == "proof":
            if writes.count(method) == 1:
                return route.fulfill(json={"ok": True})
            data.pop()
            return route.fulfill(json=True)
        errors.append([method, key])
        return route.abort()

    page.route(roles_url, serve)
    try:
        open_settings(page, classic)
        assert not reads and "RoleDirectory" not in observed
        page.get_by_text("角色分工", exact=True).first.click()
        grid = page.locator(".co-roles-grid")
        edit = btn(grid, "编辑角色 终校")
        edit.wait_for()
        assert reads == [5] and "QuotaSettings" not in observed
        report["directoryLoaded"] = "RoleDirectory" in observed
        if not before:
            assert report["directoryLoaded"] is not classic, observed
            expect(page.locator('[data-role-library="vue"]')).to_have_count(0 if classic else 1)
        assert grid.locator('[aria-label^="删除角色"]').count() == 1
        assert sample["system_prompt"] not in grid.inner_text()
        editor = page.locator(".co-login-form")
        name = editor.locator("input").first
        edit.click()
        expect(name).to_have_value("终校")
        name.fill("审校")
        several(btn(page, "保存修改"))
        until(page, lambda: len(held) == 1)
        page.wait_for_timeout(75)
        report.update(fieldLocked=name.is_disabled(), cancelLocked=btn(page, "取消").is_disabled())
        page.keyboard.press("Escape")
        page.wait_for_timeout(320)
        report["escapedWhileSubmitting"] = not editor.is_visible()
        assert writes == ["PATCH"]
        held.pop().fulfill(status=409, json={"detail": "模拟冲突，请核对后重试。"})
        page.wait_for_timeout(250)
        if before and report["escapedWhileSubmitting"]:
            edit.click()
            name.fill("审校")
        else:
            assert report["fieldLocked"] and report["cancelLocked"] and not report["escapedWhileSubmitting"]
            expect(name).to_have_value("审校")
            expect(editor.get_by_role("alert")).to_be_visible()
            expect(name).to_be_enabled()
        several(btn(page, "保存修改"))
        until(page, lambda: len(reads) >= 2)
        page.wait_for_timeout(300)
        report["wrongPlanPublished"] = not editor.is_visible()
        if not before:
            assert not report["wrongPlanPublished"]
            expect(name).to_have_value("审校")
            expect(editor.get_by_role("alert")).to_contain_text("未收到对应")
            expect(btn(page, "保存修改")).to_have_count(0)
            assert name.evaluate("el=>el.readOnly && !el.disabled")
            btn(page, "返回角色列表").click()
            expect(editor).to_have_count(0)
            edit.click()
            expect(name).to_have_value("终校")
            name.fill("审校")
            if not classic:
                modal = page.locator(".wb-role-dialog")
                for width, height in [(320, 500), (390, 660), (640, 710), (1390, 850)]:
                    page.set_viewport_size(dict(width=width, height=height))
                    page.wait_for_timeout(330)
                    check = modal.evaluate("""el => {
                        const r=el.getBoundingClientRect(), f=el.querySelector('.wb-role-footer').getBoundingClientRect();
                        const blocks=[el, el.querySelector('.wb-role-body'), el.querySelector('.wb-role-form')];
                        return {width:innerWidth,left:r.left,right:r.right,top:r.top,bottom:r.bottom,
                          footerVisible:f.bottom<=innerHeight+1 && f.top>=-1,
                          overflow:Math.max(...blocks.map(item=>item.scrollWidth-item.clientWidth))};
                    }""")
                    report["widths"].append(check)
                    assert check["left"] >= -1 and check["right"] <= width + 1 and check["overflow"] <= 1, check
                    assert check["top"] >= -1 and check["bottom"] <= height + 1 and check["footerVisible"], check
                    expect(name).to_have_value("审校")
                    if width == 320:
                        page.screenshot(path=str(out / "narrow-role.png"))
                page.keyboard.press("Escape")
                btn(page, "继续编辑").click()
                expect(name).to_have_value("审校")
            several(btn(page, "保存修改"))
            expect(editor).to_have_count(0)
            remove = btn(grid, "删除角色 审校")
            remove.click()
            several(btn(page, "确认删除"))
            until(page, lambda: len(reads) >= 4)
            if classic:
                expect(btn(page, "确认删除")).to_have_count(0)
            else:
                btn(page, "返回角色列表").click()
            expect(remove).to_be_visible()
            remove.click()
            several(btn(page, "确认删除"))
            expect(remove).to_have_count(0)
            assert writes == ["PATCH", "PATCH", "PATCH", "DELETE", "DELETE"]
            assert reads == [5, 5, 5, 5, 4], reads
            if not classic:
                add = btn(page, "新增自定义角色")
                add.focus()
                add.press("Enter")
                name.fill("新增角色草稿")
                btn(page, "取消").click()
                btn(page, "放弃并关闭").click()
                expect(editor).to_have_count(0)
                expect(add).to_be_focused()
        assert not errors and all(x["method"] == "GET" for x in others), (errors, others)
        report["reads"] = reads
        return report
    finally:
        for route in held:
            route.abort()
        (out / (tag + ".json")).write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf8")
        page.close()


def capacity(browser, dist, classic, before):
    data = [dict(row) for row in fixture["roles"]] + [
        dict(sample, id=i+100, key="editor_"+str(i), name="编校 "+str(i), description="图书附录"*42)
        for i in range(1, 201)]
    page, errors, calls = fixture["open_room"](browser, dist, [], dark=True, sync_mode=False,
                                                 workspace=False, legacy=classic, role_list=data)
    report = dict(classic=classic, total=len(data), errors=errors)
    try:
        open_settings(page, classic)
        page.get_by_text("角色分工", exact=True).first.click()
        grid = page.locator(".co-roles-grid")
        cards = grid.locator(".co-role-card")
        grid.wait_for()
        expect(cards).to_have_count(len(data) if classic and before else 24)
        report["mounted"] = cards.count()
        if not before:
            btn(grid, "角色下一页").click()
            expect(btn(grid, "编辑角色 编校 21")).to_be_visible()
            search = grid.get_by_label("搜索角色", exact=True)
            search.fill(sample["system_prompt"])
            expect(grid.get_by_text("没有匹配的角色", exact=True)).to_be_visible()
            search.fill("编校 200")
            expect(cards).to_have_count(1)
            target = btn(grid, "编辑角色 编校 200")
            for width in [320, 640, 1390]:
                page.set_viewport_size(dict(width=width, height=760))
                page.wait_for_timeout(310)
                expect(target).to_be_visible()
                assert grid.evaluate("el=>el.scrollWidth<=el.clientWidth+1"), width
            target.click()
            editor = page.locator(".co-login-form")
            expect(editor.locator("input").first).to_have_value("编校 200")
            btn(page, "取消").click()
            expect(editor).to_have_count(0)
            expect(search).to_have_value("编校 200")
            search.fill("")
            expect(cards).to_have_count(24)
            report["widths"] = [320, 640, 1390]
        assert not errors and all(row["method"] == "GET" for row in calls), (errors, calls)
        assert sum(row["path"] == "/api/collaboration/roles" for row in calls) == 1
        return report
    finally:
        page.close()


def lazy(browser, dist, broken):
    page, errors, calls = fixture["open_room"](browser, dist, [], sync_mode=False, workspace=False)
    held, attempts = [], []

    def script(route):
        parsed = urlsplit(route.request.url)
        location = (dist / parsed.path.lstrip("/")).resolve()
        assert parsed.hostname == "local.ui" and location.is_relative_to(dist) and location.is_file()
        attempts.append(location.name)
        if broken:
            return route.fulfill(status=503, content_type="text/plain", body="offline fixture")
        held.append((route, location))
    page.route(re.compile(r"^http://local\.ui/[^?]*/RoleDirectory-[^/]+\.js$"), script)
    reads = lambda: sum(row["path"] == "/api/collaboration/roles" for row in calls)
    try:
        open_settings(page, False)
        assert not attempts and not reads()
        root = page.locator(".wb-collaboration")
        btn(root, "角色分工").click()
        if broken:
            failure = root.locator('[data-widget="roles"]').get_by_role("alert")
            btn(failure, "重试").click()
            expect(failure).to_contain_text("重试后仍未加载")
            expect(btn(failure, "重试")).to_have_count(0)
        else:
            until(page, lambda: len(held) == 1)
        btn(root, "交接").click()
        if not broken:
            route, path = held.pop()
            route.fulfill(path=path)
        page.wait_for_timeout(310)
        expect(root).to_have_attribute("data-panel", "handoff")
        assert not reads()
        if not broken:
            btn(root, "角色分工").click()
            expect(root.locator(".co-role-card")).to_have_count(4)
            assert reads() == 1 and len(attempts) == 1
        assert not errors and all(row["method"] == "GET" for row in calls), (errors, calls)
        return dict(broken=broken, attempts=len(attempts), reads=reads())
    finally:
        for route, _ in held:
            route.abort()
        page.close()


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--before", action="store_true")
    p.add_argument("--qa", action="store_true")
    args = p.parse_args()
    dist = args.dist.resolve()
    assert (dist / "performance.html").exists() == args.qa
    args.out.mkdir(parents=True)
    result = dict(index=sha256((dist / "index.html").read_bytes()).hexdigest(),
                  build="qa" if args.qa else "ordinary", before=args.before)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        result["capacity"] = [capacity(browser, dist, old, args.before) for old in (False, True)]
        print("capacity", result["capacity"], flush=True)
        result["roles"] = [role_directory(browser, dist, args.out, old, args.before) for old in (False, True)]
        print("roles", result["roles"], flush=True)
        if not args.before:
            result["lazy"] = [lazy(browser, dist, broken) for broken in (False, True)]
        browser.close()
    (args.out / "result.json").write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf8")
    print(json.dumps(result, ensure_ascii=False))
