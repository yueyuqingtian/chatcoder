"""自动化两个入口离线验证。只有 Playwright 进程内的假任务和路由，不启动对话或调度。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))["fixture"]
next_time = "2028-01-03T00:00:00Z"


def run(dist, out):
    out.mkdir(exist_ok=True, parents=True)
    tasks, delayed, checks, calls, errors = [], [], [], [], []

    def route(req):
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            return req.abort()
        method, key = req.request.method, url.path
        tag = method + " " + key
        if key == "/api/scheduled-tasks/meta/validate":
            cron = parse_qs(url.query)["cron"][0]
            checks.append(cron)
            if len(checks) == 1:
                delayed.append(req)
                return
            if cron == "x":
                return req.fulfill(json={"valid": False, "error": "演示错误"})
            return req.fulfill(json={"valid": True, "next_run_at": next_time, "never_fires": False})
        if key.startswith("/api/scheduled-tasks"):
            if tag == "GET /api/scheduled-tasks":
                return req.fulfill(json=tasks)
            calls.append(tag)
            if tag == "POST /api/scheduled-tasks":
                row = dict(req.request.post_data_json)
                assert row["session_id"] and row["cron"] == "0 8 * * 1"
                row.update(id=93, enabled=True, last_status=None, last_error=None, last_run_at=None,
                           next_run_at=next_time)
                tasks.append(row)
                return req.fulfill(json=row)
            if tag == "PATCH /api/scheduled-tasks/93":
                data = req.request.post_data_json
                assert "session_id" not in data
                tasks[0].update(data)
                return req.fulfill(json=tasks[0])
            if tag == "GET /api/scheduled-tasks/93/preview":
                assert url.query == "count=5"
                return req.fulfill(json={"cron": tasks[0]["cron"], "next_runs": [next_time] * 5})
            if tag == "POST /api/scheduled-tasks/93/run":
                return req.fulfill(json={"ok": True, "task_id": 93, "triggered_at": next_time})
            if tag == "DELETE /api/scheduled-tasks/93":
                tasks.clear()
                return req.fulfill(json={"ok": True})
            errors.append(tag)
            return req.abort()
        if url.path.startswith("/api/"):
            return req.fulfill(json=base(url.path))
        file = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not file.is_file() or not file.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=file)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1366, "height": 840}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:200]))
        page.set_default_timeout(8500)
        page.goto("https://local.ui/index.html", timeout=90000)
        page.locator('.wb-shell [data-nav="scheduled"]').click(timeout=30000)
        panel = page.locator('[data-native-settings="scheduled"]')
        gallery = panel.locator(".wa-card")
        gallery.first.wait_for()
        assert gallery.count() == 7
        page.screenshot(path=str(out / "automation.png"))
        gallery.first.click()
        form = page.locator(".wa-form")
        name = form.locator('input[aria-label="任务名称"]')
        name.wait_for()
        assert name.input_value() == "Git 站会摘要"
        for _ in range(70):
            if delayed:
                break
            page.wait_for_timeout(30)
        assert delayed
        form.locator(".wa-select").filter(has_text="触发频率").locator(".n-select").click()
        page.locator(".n-base-select-option").filter(has_text="自定义").click()
        cron = form.locator('input[aria-label="自定义 cron 表达式"]')
        create = form.get_by_role("button", name="创建", exact=True)
        cron.fill("x")
        form.get_by_text("演示错误").wait_for()
        delayed.pop().fulfill(json={"valid": True, "next_run_at": next_time})
        page.wait_for_timeout(300)
        assert create.is_disabled() and not calls
        name.fill("操作演示")
        cron.fill("0 8 * * 1")
        form.get_by_text("下次触发", exact=False).wait_for()
        page.screenshot(path=str(out / "automation-edit.png"))
        create.click()
        task = panel.locator(".wa-task")
        task.get_by_text("操作演示", exact=True).wait_for()
        assert len(tasks) == 1
        task.get_by_role("button", name="排程 操作演示").click()
        task.locator("li").nth(4).wait_for()
        task.get_by_role("button", name="立即试跑 操作演示").click()
        page.get_by_role("button", name="取消", exact=True).last.click()
        page.wait_for_timeout(400)
        assert not any(c.endswith("/run") for c in calls)
        task.get_by_role("button", name="立即试跑 操作演示").click()
        page.get_by_role("button", name="确认试跑", exact=True).click()
        page.wait_for_timeout(400)
        task.get_by_role("switch", name="启用 操作演示").click()
        page.wait_for_timeout(350)
        assert not tasks[0]["enabled"]
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        page.locator(".wb-settings").wait_for()
        page.locator('.wb-settings button[data-page="scheduled"]').click()
        panel.locator(".wa-grid").first.wait_for(state="detached")
        task.get_by_role("button", name="编辑 操作演示").click()
        name.fill("编辑后")
        form.get_by_role("button", name="保存修改", exact=True).click()
        task.get_by_text("编辑后", exact=True).wait_for()
        assert tasks[0]["name"] == "编辑后"
        page.set_viewport_size({"width": 640, "height": 740})
        page.wait_for_timeout(450)
        assert panel.evaluate("el=>el.scrollWidth <= el.clientWidth+1")
        task.get_by_role("button", name="删除 编辑后").click()
        page.get_by_role("button", name="确认删除", exact=True).click()
        task.wait_for(state="detached")
        assert not tasks and len(calls) == 6
        browser.close()
    result = {"errors": errors, "checks": checks, "calls": calls, "lateValidationIgnored": True,
              "cancelledBeforeRun": True, "sameTaskBothEntries": True}
    (out / "schedule.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
    print(result)
    assert not errors


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    opts = parser.parse_args()
    run(opts.dist.resolve(), opts.out.resolve())
