"""S15 定时自动化与 S10 工作流设置页真实冻结 Rust B3c 联调：真实 API 校验/CRUD/落库核对与四宽验收。"""
from argparse import ArgumentParser
import hashlib
import json
from pathlib import Path
import re
import runpy
import sqlite3
from urllib.parse import unquote, urlsplit
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[2]
bench = runpy.run_path(str(ROOT / "tools" / "bench-kernel.py"))


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def run(dist: Path, exe: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    db = bench["seed"](out)
    errors: list[str] = []
    report: dict[str, object] = {
        "exe": str(exe),
        "exeSha256": sha256_file(exe),
        "buildGraphSha256": sha256_file(dist.parent / "native-graph.json") if (dist.parent / "native-graph.json").exists() else None,
        "checks": {},
    }
    with bench["service"](exe, out, db) as port:
        report["port"] = port
        host = f"127.0.0.1:{port}"
        api_base = f"http://{host}"
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": 1360, "height": 860}, service_workers="block")
            page.on("pageerror", lambda e: errors.append(f"pageerror: {str(e)[:200]}"))

            def handler(route):
                u = urlsplit(route.request.url)
                if u.netloc != host:
                    errors.append(f"blocked external: {u.scheme}://{u.netloc}")
                    return route.abort()
                if u.path.startswith("/api/"):
                    return route.continue_()
                rel = unquote(u.path.lstrip("/")) or "index.html"
                item = (dist / rel).resolve()
                if not item.is_file() or not item.is_relative_to(dist):
                    return route.abort()
                return route.fulfill(path=item)

            page.route(re.compile(r"^https?://"), handler)
            page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
            page.set_default_timeout(12000)
            page.goto(f"{api_base}/index.html", timeout=90000)

            # ---- S15 定时自动化（直达入口 + 真实 B3c validate/POST/preview/PATCH/DELETE + SQLite 核对）----
            page.locator('.wb-shell [data-nav="scheduled"]').click(timeout=30000)
            sched = page.locator('[data-native-settings="scheduled"]')
            sched.locator(".wa-card").first.wait_for()
            sched.locator(".wa-card").first.click()
            form = page.locator(".wa-form")
            form.locator('input[aria-label="任务名称"]').fill("B3c 真实巡检")
            form.get_by_text("下次触发", exact=False).wait_for()
            form.get_by_role("button", name="创建", exact=True).click()
            task = sched.locator(".wa-task")
            task.get_by_text("B3c 真实巡检", exact=True).wait_for()
            page.screenshot(path=str(out / "schedule-b3c-1360.png"))

            # 排程预览、开关停用、编辑名称、核验 SQLite、删除并核验清空
            task.get_by_role("button", name="排程 B3c 真实巡检").click()
            task.locator("li").first.wait_for()
            task.get_by_role("switch", name="启用 B3c 真实巡检").click()
            page.wait_for_timeout(350)
            task.get_by_role("button", name="编辑 B3c 真实巡检").click()
            form.locator('input[aria-label="任务名称"]').fill("B3c 巡检改名")
            form.get_by_role("button", name="保存修改", exact=True).click()
            task.get_by_text("B3c 巡检改名", exact=True).wait_for()
            with sqlite3.connect(str(db)) as c:
                rows = c.execute("SELECT name, enabled FROM scheduled_tasks").fetchall()
                assert rows == [("B3c 巡检改名", 0)], rows
            report["checks"]["s15_live_crud_and_sqlite"] = "PASS"

            # S15 四宽零横向溢出
            s15_widths = {}
            for w in (1360, 640, 390, 320):
                page.set_viewport_size({"width": w, "height": 840})
                page.wait_for_timeout(160)
                ov = sched.evaluate("el => el.scrollWidth - el.clientWidth")
                doc_ov = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                s15_widths[str(w)] = {"viewOverflow": ov, "docOverflow": doc_ov}
                assert ov <= 1 and doc_ov <= 1, ("s15", w, ov, doc_ov)
                if w == 320:
                    page.screenshot(path=str(out / "schedule-b3c-320.png"))
            report["checks"]["s15_four_widths"] = s15_widths

            page.set_viewport_size({"width": 1360, "height": 860})
            task.get_by_role("button", name="删除 B3c 巡检改名").click()
            page.get_by_role("button", name="确认删除", exact=True).click()
            task.wait_for(state="detached")
            with sqlite3.connect(str(db)) as c:
                assert c.execute("SELECT count(*) FROM scheduled_tasks").fetchone()[0] == 0
            report["checks"]["s15_live_delete_and_sqlite"] = "PASS"

            # ---- S10 工作流设置（真实 B3c settings/pool/templates CRUD + 编辑器保存 + 四宽）----
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            page.locator('.wb-settings button[data-page="workflows"]').click()
            flow_root = page.locator(".wb-flow-settings")
            flow_root.locator('dl[aria-label="工作流概览"]').wait_for()
            flow_root.locator(".wb-flow-templates").wait_for()
            page.screenshot(path=str(out / "workflows-b3c-1360.png"))

            # 切换工作流开关触发真实 PUT /api/settings/global
            wf_switch = flow_root.locator('[aria-label="启用工作流"]').first
            before_state = wf_switch.get_attribute("aria-checked")
            wf_switch.click()
            flow_root.get_by_text("已保存", exact=True).wait_for()
            assert wf_switch.get_attribute("aria-checked") != before_state
            report["checks"]["s10_live_settings_save"] = "PASS"

            # 新建用户模板 -> 编辑器打开 -> 关闭 -> 停用 -> 删除
            flow_root.get_by_role("button", name="新建模板", exact=True).click()
            editor_modal = page.locator(".wb-flow-editor")
            editor_modal.wait_for()
            editor_modal.get_by_label("模板名称", exact=True).fill("B3c 合成模板")
            editor_modal.get_by_role("button", name="保存", exact=True).click()
            editor_modal.wait_for(state="hidden")
            user_tpl = flow_root.locator(".wb-flow-templates li").filter(has_text="B3c 合成模板").first
            user_tpl.wait_for()
            user_tpl.get_by_role("button", name="删除", exact=True).click()
            page.locator(".n-dialog").get_by_text("删除", exact=True).click()
            user_tpl.wait_for(state="detached")
            report["checks"]["s10_live_template_crud"] = "PASS"

            # S10 四宽零横向溢出
            s10_widths = {}
            for w in (1360, 640, 390, 320):
                page.set_viewport_size({"width": w, "height": 840})
                page.wait_for_timeout(160)
                ov = flow_root.evaluate("el => el.scrollWidth - el.clientWidth")
                doc_ov = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                s10_widths[str(w)] = {"viewOverflow": ov, "docOverflow": doc_ov}
                assert ov <= 1 and doc_ov <= 1, ("s10", w, ov, doc_ov)
                if w == 320:
                    page.screenshot(path=str(out / "workflows-b3c-320.png"))
            report["checks"]["s10_four_widths"] = s10_widths
            browser.close()
    report["errors"] = errors
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    assert not errors, errors


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("exe", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    run(args.dist.resolve(), args.exe.resolve(), args.out.resolve())
