"""S17 索引库（默认 B3d + 真实 --disable-plugin=symbol_index 404 停用态）、S18 工作树、S19 诊断与 S21 乐园实测。"""
from argparse import ArgumentParser
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import urllib.request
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


def start_disabled_index_service(exe: Path, db_path: Path, out: Path):
    """以真实 --disable-plugin=symbol_index 启动独立隔离 B3d 实例，验证真实 Rust 404 停用响应（非 mock）。"""
    env = {
        **os.environ,
        "CHATCODER_SQLITE": str(db_path),
        "SERVER_PORT": "0",
        "USERPROFILE": str(out),
        "HOME": str(out),
        "APPDATA": str(out),
        "LOCALAPPDATA": str(out),
        "GIT_CONFIG_NOSYSTEM": "1",
    }
    log_path = out / "rust-disabled-symbol-index.log"
    log_file = log_path.open("w", encoding="utf8")
    proc = subprocess.Popen(
        [str(exe), "--writable", "--add-indexes", "--disable-plugin=symbol_index"],
        env=env,
        cwd=out,
        stdout=subprocess.PIPE,
        stderr=log_file,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    assert proc.stdout is not None
    raw = proc.stdout.readline()
    if not raw:
        proc.terminate()
        log_file.close()
        raise RuntimeError(f"停用索引插件实例未输出启动 JSON，日志见 {log_path}")
    ready = json.loads(raw)
    assert ready["pid"] == proc.pid and ready["engine"] == "rust", ready
    return proc, int(ready["port"]), log_file


def check_widths(page, locator, out: Path, prefix: str):
    res = {}
    for w in (1360, 640, 390, 320):
        page.set_viewport_size({"width": w, "height": 840})
        page.wait_for_timeout(150)
        ov = locator.evaluate("el => el.scrollWidth - el.clientWidth")
        doc_ov = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
        res[str(w)] = {"viewOverflow": ov, "docOverflow": doc_ov}
        assert ov <= 1 and doc_ov <= 1, (prefix, w, ov, doc_ov)
        if w == 320:
            page.screenshot(path=str(out / f"{prefix}-320.png"))
    page.set_viewport_size({"width": 1360, "height": 860})
    return res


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

    # 阶段 A：默认启用 symbol_index 的 B3d 实例
    with bench["service"](exe, out, db) as port:
        report["enabledPort"] = port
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

            # 1) S17 索引库（默认启用）
            page.locator('.wb-settings button[data-page="index"]').click()
            idx = page.locator('[data-native-settings="index"]')
            idx.locator(".wi-row").first.wait_for()
            assert idx.locator('[data-index-error]').count() == 0
            page.screenshot(path=str(out / "index-b3d-1360.png"))
            report["checks"]["s17_live_enabled"] = "PASS"
            report["checks"]["s17_four_widths"] = check_widths(page, idx, out, "index-b3d")

            # 2) S18 工作树
            page.locator('.wb-settings button[data-page="worktrees"]').click()
            wt = page.locator(".wb-worktrees")
            wt.locator("[data-project]").first.wait_for()
            page.screenshot(path=str(out / "worktrees-b3d-1360.png"))
            report["checks"]["s18_live_load"] = "PASS"
            report["checks"]["s18_four_widths"] = check_widths(page, wt, out, "worktrees-b3d")

            # 3) S19 诊断（显式点击开始检查，验证真实 /api/diagnostics）
            page.locator('.wb-settings button[data-page="diagnostics"]').click()
            dg = page.locator('[data-native-settings="diagnostics"]')
            dg.wait_for()
            dg.get_by_role("button", name="开始检查", exact=True).click()
            dg.locator(".dg-group").first.wait_for()
            assert dg.locator('[role="alert"]').count() == 0
            page.screenshot(path=str(out / "diagnostics-b3d-1360.png"))
            report["checks"]["s19_live_check"] = "PASS"
            report["checks"]["s19_four_widths"] = check_widths(page, dg, out, "diagnostics-b3d")

            # 4) S21 嗒嗒乐园（空闲门禁 0 WebGL 上下文 + 四宽）
            page.locator('.wb-settings button[data-page="playground"]').click()
            pg = page.locator('.pg-card[data-renderer="vue"]')
            pg.locator(".pg-start").wait_for()
            assert pg.locator("canvas").count() == 0
            page.screenshot(path=str(out / "playground-b3d-1360.png"))
            report["checks"]["s21_idle_gate"] = "PASS"
            report["checks"]["s21_four_widths"] = check_widths(page, pg, out, "playground-b3d")
            browser.close()

    # 阶段 B：真实启动 --disable-plugin=symbol_index 的 B3d 实例，核对真实 404 停用态（BE-SYMBOL-DOMAIN-001）
    dis_proc, dis_port, dis_log = start_disabled_index_service(exe, db, out)
    try:
        report["disabledPort"] = dis_port
        dis_host = f"127.0.0.1:{dis_port}"
        dis_base = f"http://{dis_host}"
        observed: list[tuple[str, int]] = []
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": 1360, "height": 860}, service_workers="block")
            page.on("pageerror", lambda e: errors.append(f"disabled-pageerror: {str(e)[:200]}"))
            page.on("response", lambda r: observed.append((urlsplit(r.url).path, r.status)) if "/api/symbol-index/" in r.url else None)

            def dis_handler(route):
                u = urlsplit(route.request.url)
                if u.netloc != dis_host:
                    errors.append(f"blocked external: {u.scheme}://{u.netloc}")
                    return route.abort()
                if u.path.startswith("/api/"):
                    return route.continue_()
                rel = unquote(u.path.lstrip("/")) or "index.html"
                item = (dist / rel).resolve()
                if not item.is_file() or not item.is_relative_to(dist):
                    return route.abort()
                return route.fulfill(path=item)

            page.route(re.compile(r"^https?://"), dis_handler)
            page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
            page.set_default_timeout(12000)
            page.goto(f"{dis_base}/index.html", timeout=90000)
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            page.locator('.wb-settings button[data-page="index"]').click()
            idx = page.locator('[data-native-settings="index"]')
            alert = idx.locator('[role="alert"][data-index-error="disabled"]')
            alert.wait_for()
            assert "符号索引能力当前已停用或不可用" in alert.inner_text()
            assert idx.locator(".wi-row").count() == 0
            page.screenshot(path=str(out / "index-b3d-disabled-404.png"))
            with urllib.request.urlopen(f"{dis_base}/api/health", timeout=2) as health_resp:
                assert health_resp.status == 200
            assert any(p == "/api/symbol-index/workspaces" and s == 404 for p, s in observed), observed
            report["checks"]["s17_genuine_b3d_disabled_404"] = observed
            browser.close()
    finally:
        dis_proc.terminate()
        try:
            dis_proc.wait(timeout=5)
        except Exception:
            dis_proc.kill()
        dis_log.close()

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
