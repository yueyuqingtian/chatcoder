"""S16 用量设置页（真实 B3b 非零流水读回 + 503 忙态恢复 + 真实 --disable-plugin=usage 404 停用态，绝不显示零）与 S13 钩子能力文案实测。"""
from argparse import ArgumentParser
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import socket
import sqlite3
import subprocess
import time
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


def seed_usage_rows(db_path: Path) -> None:
    """向隔离临时 SQLite 的 usage_records 表写入 1 条合成调用（当天 UTC），不触碰真实用户库。"""
    conn = sqlite3.connect(str(db_path))
    try:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(usage_records)").fetchall()}
        assert cols, "seed.db 缺少 usage_records 表"
        now_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        row_map = {
            "session_id": 1,
            "model_name": "synthetic-usage-1",
            "provider_name": "合成测试源",
            "prompt_tokens": 1200,
            "completion_tokens": 450,
            "cached_tokens": 300,
            "reasoning_tokens": 50,
            "first_token_ms": 620,
            "gen_ms": 2400,
            "created_at": now_utc,
        }
        use_cols = [c for c in row_map if c in cols]
        placeholders = ",".join("?" for _ in use_cols)
        conn.execute(
            f"INSERT INTO usage_records ({','.join(use_cols)}) VALUES ({placeholders})",
            [row_map[c] for c in use_cols],
        )
        conn.commit()
    finally:
        conn.close()


def start_disabled_usage_service(exe: Path, db_path: Path, out: Path):
    """以真实 --disable-plugin=usage 启动独立隔离 Rust 实例，验证真实 404 停用响应（非 mock）。"""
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
    log_path = out / "rust-disabled-usage.log"
    log_file = log_path.open("w", encoding="utf8")
    proc = subprocess.Popen(
        [str(exe), "--writable", "--add-indexes", "--disable-plugin=usage"],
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
        raise RuntimeError(f"停用用量插件实例未输出启动 JSON，日志见 {log_path}")
    ready = json.loads(raw)
    assert ready["pid"] == proc.pid and ready["engine"] == "rust", ready
    return proc, int(ready["port"]), log_file


def run(dist: Path, exe: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    db = bench["seed"](out)
    seed_usage_rows(db)
    errors: list[str] = []
    fault_mode: dict[str, int | None] = {"stats": None, "records": None}
    report: dict[str, object] = {
        "exe": str(exe),
        "exeSha256": sha256_file(exe),
        "buildGraphSha256": sha256_file(dist.parent / "native-graph.json") if (dist.parent / "native-graph.json").exists() else None,
        "checks": {},
    }

    # 阶段 A：正常启用 usage 插件的真实 Rust 实例
    with bench["service"](exe, out, db) as port:
        report["enabledPort"] = port
        host = f"127.0.0.1:{port}"
        api_base = f"http://{host}"
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1360, "height": 860}, service_workers="block")
            page = context.new_page()
            page.on("pageerror", lambda e: errors.append(f"pageerror: {str(e)[:200]}"))

            def handler(route):
                url = urlsplit(route.request.url)
                if url.netloc != host:
                    errors.append(f"blocked external: {url.scheme}://{url.netloc}")
                    return route.abort()
                if url.path == "/api/usage/stats" and fault_mode["stats"] is not None:
                    code = fault_mode["stats"]
                    fault_mode["stats"] = None
                    return route.fulfill(
                        status=code,
                        content_type="application/json",
                        body=json.dumps({"detail": "usage report busy"}),
                    )
                if url.path == "/api/usage/records" and fault_mode["records"] is not None:
                    code = fault_mode["records"]
                    fault_mode["records"] = None
                    return route.fulfill(
                        status=code,
                        content_type="application/json",
                        body=json.dumps({"detail": "usage report busy"}),
                    )
                if url.path.startswith("/api/"):
                    return route.continue_()
                rel = unquote(url.path.lstrip("/")) or "index.html"
                item = (dist / rel).resolve()
                if not item.is_file() or not item.is_relative_to(dist):
                    return route.abort()
                return route.fulfill(path=item)

            page.route(re.compile(r"^https?://"), handler)
            page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
            page.set_default_timeout(12000)
            page.goto(f"{api_base}/index.html", timeout=90000)
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()

            # 1) 核对 S13 HookSettings.vue 能力边界文案（FE-S13-CAPABILITY-001）与真实后端加载无误
            page.locator('.wb-settings button[data-page="hooks"]').click()
            hooks_root = page.locator(".wb-hooks")
            hooks_root.wait_for()
            page.wait_for_timeout(300)
            hooks_text = hooks_root.inner_text()
            assert "此页仅管理钩子配置，查看或编辑不会试运行脚本；是否按事件执行取决于当前后端运行能力。" in hooks_text, hooks_text
            assert hooks_root.locator('[role="alert"]').count() == 0, hooks_text
            report["checks"]["s13_capability_copy"] = "PASS"

            # 2) 进入 S16 用量页，核对真实 Rust 非零 SQLite 统计读回（1,650 Token + 模型分布）
            page.locator('.wb-settings button[data-page="usage"]').click()
            view = page.locator(".wb-usage")
            view.locator(".ua-metrics").wait_for()
            assert view.locator(".ua-metric").count() == 6
            assert view.locator("[data-usage-error]").count() == 0
            stats_text = view.inner_text()
            assert "1,200" in stats_text and "450" in stats_text and "synthetic-usage-1" in stats_text, stats_text[:400]
            page.screenshot(path=str(out / "usage-live-1360.png"))
            report["checks"]["s16_live_nonzero_stats"] = "PASS"

            # 切换调用记录，核对真实记录行
            view.get_by_role("button", name="调用记录", exact=True).click()
            view.locator(".ua-calls").wait_for()
            rec_text = view.inner_text()
            assert "synthetic-usage-1" in rec_text and "合成测试源" in rec_text, rec_text[:400]
            report["checks"]["s16_live_nonzero_records"] = "PASS"

            # 3) 受控注入 503 过载忙态：必须区分忙态提示与重试，且绝不渲染任何 0 统计卡片
            fault_mode["stats"] = 503
            view.get_by_role("button", name="概览", exact=True).click()
            busy_alert = view.locator('[role="alert"][data-usage-error="busy"]')
            busy_alert.wait_for()
            assert "并发已达上限" in busy_alert.inner_text()
            assert view.locator(".ua-metric").count() == 0
            page.screenshot(path=str(out / "usage-503-busy.png"))
            # 点击重试恢复真实非零统计
            busy_alert.get_by_role("button", name="重试", exact=True).click()
            view.locator(".ua-metrics").wait_for()
            assert "1,200" in view.inner_text()
            assert view.locator("[data-usage-error]").count() == 0
            report["checks"]["s16_503_busy_and_recover"] = "PASS"

            # 4) 受控注入调用记录 503 忙态并恢复真实记录
            fault_mode["records"] = 503
            view.get_by_role("button", name="调用记录", exact=True).click()
            rec_busy = view.locator('[role="alert"][data-usage-error="busy"]')
            rec_busy.wait_for()
            assert view.locator(".ua-record-summary").count() == 0
            rec_busy.get_by_role("button", name="重试", exact=True).click()
            view.locator(".ua-calls").wait_for()
            assert "synthetic-usage-1" in view.inner_text()
            report["checks"]["s16_records_503_and_recover"] = "PASS"

            # 5) 切回概览并验证四宽零横向溢出
            view.get_by_role("button", name="概览", exact=True).click()
            view.locator(".ua-metrics").wait_for()
            widths_report = {}
            for width in (1360, 640, 390, 320):
                page.set_viewport_size({"width": width, "height": 840})
                page.wait_for_timeout(180)
                overflow = view.evaluate("el => el.scrollWidth - el.clientWidth")
                doc_overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                widths_report[str(width)] = {"viewOverflow": overflow, "docOverflow": doc_overflow}
                assert overflow <= 1 and doc_overflow <= 1, (width, overflow, doc_overflow)
                if width == 320:
                    page.screenshot(path=str(out / "usage-live-320.png"))
            report["checks"]["s16_four_widths"] = widths_report
            browser.close()

    # 阶段 B：真实启动 --disable-plugin=usage 实例，验证真实 Rust 404 停用不可用态（无任何 mock 注入）
    dis_proc, dis_port, dis_log = start_disabled_usage_service(exe, db, out)
    try:
        report["disabledPort"] = dis_port
        dis_host = f"127.0.0.1:{dis_port}"
        dis_base = f"http://{dis_host}"
        observed_statuses: list[tuple[str, int]] = []
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": 1360, "height": 860}, service_workers="block")
            page.on("pageerror", lambda e: errors.append(f"disabled-pageerror: {str(e)[:200]}"))
            page.on("response", lambda r: observed_statuses.append((urlsplit(r.url).path, r.status)) if "/api/usage/" in r.url else None)

            def dis_handler(route):
                url = urlsplit(route.request.url)
                if url.netloc != dis_host:
                    errors.append(f"blocked external: {url.scheme}://{url.netloc}")
                    return route.abort()
                if url.path.startswith("/api/"):
                    return route.continue_()
                rel = unquote(url.path.lstrip("/")) or "index.html"
                item = (dist / rel).resolve()
                if not item.is_file() or not item.is_relative_to(dist):
                    return route.abort()
                return route.fulfill(path=item)

            page.route(re.compile(r"^https?://"), dis_handler)
            page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
            page.set_default_timeout(12000)
            page.goto(f"{dis_base}/index.html", timeout=90000)
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            page.locator('.wb-settings button[data-page="usage"]').click()
            view = page.locator(".wb-usage")
            dis_alert = view.locator('[role="alert"][data-usage-error="disabled"]')
            dis_alert.wait_for()
            assert "不代表历史用量为零" in dis_alert.inner_text()
            assert view.locator(".ua-metric").count() == 0
            page.screenshot(path=str(out / "usage-live-disabled-404.png"))
            # 切到调用记录同样展示真实 404 停用不可用态
            view.get_by_role("button", name="调用记录", exact=True).click()
            dis_rec_alert = view.locator('[role="alert"][data-usage-error="disabled"]')
            dis_rec_alert.wait_for()
            assert view.locator(".ua-record-summary").count() == 0
            # 健康接口保持 200
            with urllib.request.urlopen(f"{dis_base}/api/health", timeout=2) as health_resp:
                assert health_resp.status == 200
            assert any(p == "/api/usage/stats" and s == 404 for p, s in observed_statuses), observed_statuses
            assert any(p == "/api/usage/records" and s == 404 for p, s in observed_statuses), observed_statuses
            report["checks"]["s16_genuine_rust_disabled_404"] = observed_statuses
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
