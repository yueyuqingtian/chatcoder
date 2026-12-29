"""S09 智能体团队与 S06 电脑操控设置页真实冻结 Rust B3c 联调：真实 API 读写、路线库 CRUD 与四宽验收。"""
from argparse import ArgumentParser
import hashlib
import json
from pathlib import Path
import re
import runpy
from urllib.parse import unquote, urlsplit
from playwright.sync_api import sync_playwright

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
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()

            # ---- S09 智能体团队（真实 B3c /api/subagents + /api/settings/global + 四宽）----
            page.locator('.wb-settings button[data-page="subagents"]').click()
            team = page.locator(".wb-team")
            team.get_by_role("button", name="新增成员", exact=True).wait_for()
            page.wait_for_timeout(300)
            assert team.locator('[role="alert"]').count() == 0, team.inner_text()
            page.screenshot(path=str(out / "team-b3c-1360.png"))

            # 新增自定义成员 -> 详情自动打开 -> 核验名称 -> 删除
            team.get_by_role("button", name="新增成员", exact=True).click()
            dlg = page.locator(".wb-team-dialog")
            dlg.get_by_label("新成员名称", exact=True).fill("B3c 合成成员")
            page.get_by_role("button", name="创建成员", exact=True).click()
            detail = team.locator("[data-detail]")
            detail.get_by_text("B3c 合成成员", exact=False).wait_for()
            report["checks"]["s09_live_create_member"] = "PASS"

            s09_widths = {}
            for w in (1360, 640, 390, 320):
                page.set_viewport_size({"width": w, "height": 840})
                page.wait_for_timeout(160)
                ov = team.evaluate("el => el.scrollWidth - el.clientWidth")
                doc_ov = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                s09_widths[str(w)] = {"viewOverflow": ov, "docOverflow": doc_ov}
                assert ov <= 1 and doc_ov <= 1, ("s09", w, ov, doc_ov)
                if w == 320:
                    page.screenshot(path=str(out / "team-b3c-320.png"))
            report["checks"]["s09_four_widths"] = s09_widths

            page.set_viewport_size({"width": 1360, "height": 860})
            detail.get_by_role("button", name="删除成员", exact=True).click()
            page.get_by_role("button", name="删除", exact=True).click()
            page.wait_for_timeout(300)
            assert team.locator("[data-member]").filter(has_text="B3c 合成成员").count() == 0
            report["checks"]["s09_live_delete_member"] = "PASS"

            # ---- S06 电脑操控（真实 B3c /api/desktop/status + /api/desktop/recipes CRUD + 四宽）----
            page.locator('.wb-settings button[data-page="desktop"]').click()
            desk = page.locator(".wb-desktop")
            desk.locator(".wb-desktop-basic").wait_for()
            page.screenshot(path=str(out / "desktop-b3c-1360.png"))
            report["checks"]["s06_live_status_load"] = "PASS"

            desk.get_by_role("button", name="操作路线", exact=True).click()
            desk.locator(".wb-recipes").wait_for()
            desk.get_by_role("button", name="新增", exact=True).click()
            rform = page.locator(".wb-recipe-form")
            rform.get_by_label("应用名", exact=True).fill("B3c 合成应用")
            rform.get_by_label("操作意图", exact=True).fill("核对路线落库")
            rform.get_by_label("通用原则", exact=True).fill("只验证本地元数据 CRUD，不触碰真实桌控引擎")
            page.get_by_role("button", name="保存", exact=True).click()
            row = desk.locator("[data-recipe]").filter(has_text="核对路线落库").first
            row.wait_for()
            report["checks"]["s06_live_recipe_create"] = "PASS"

            row.locator(".n-checkbox").click()
            desk.get_by_role("button", name="删除所选", exact=True).click()
            page.locator(".n-dialog").get_by_text("确认", exact=True).click()
            row.wait_for(state="detached")
            report["checks"]["s06_live_recipe_delete"] = "PASS"

            desk.get_by_role("button", name="基础配置", exact=True).click()
            desk.locator(".wb-desktop-basic").wait_for()
            s06_widths = {}
            for w in (1360, 640, 390, 320):
                page.set_viewport_size({"width": w, "height": 840})
                page.wait_for_timeout(160)
                ov = desk.evaluate("el => el.scrollWidth - el.clientWidth")
                doc_ov = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                s06_widths[str(w)] = {"viewOverflow": ov, "docOverflow": doc_ov}
                assert ov <= 1 and doc_ov <= 1, ("s06", w, ov, doc_ov)
                if w == 320:
                    page.screenshot(path=str(out / "desktop-b3c-320.png"))
            report["checks"]["s06_four_widths"] = s06_widths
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
