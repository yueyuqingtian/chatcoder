"""S07 记忆管理设置页真实冻结 Rust B3b 联调：初读、开关落库、候选确认、跨作用域升级、删除核库与四宽验收。"""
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


def seed_memories(db: Path) -> None:
    conn = sqlite3.connect(str(db))
    try:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(memory_entries)").fetchall()}
        assert cols, "seed.db 缺少 memory_entries 表"
        rows = [
            {
                "id": 101,
                "session_id": 1,
                "project_id": 1,
                "scope": "session",
                "kind": "fact",
                "text": "合成候选会话记忆：核对确认后转正",
                "candidate": 1,
                "usage_count": 2,
                "generated_at": "2026-12-17 08:00:00",
                "created_at": "2026-12-17 08:00:00",
            },
            {
                "id": 102,
                "session_id": 1,
                "project_id": 1,
                "scope": "project",
                "kind": "convention",
                "text": "合成项目约定记忆：待升格为全局",
                "candidate": 0,
                "usage_count": 5,
                "generated_at": "2026-12-17 08:05:00",
                "created_at": "2026-12-17 08:05:00",
            },
            {
                "id": 103,
                "session_id": None,
                "project_id": None,
                "scope": "global",
                "kind": "decision",
                "text": "合成全局决策记忆：待删除核库",
                "candidate": 0,
                "usage_count": 1,
                "generated_at": "2026-12-17 08:10:00",
                "created_at": "2026-12-17 08:10:00",
            },
        ]
        for row in rows:
            use_cols = [k for k in row if k in cols]
            placeholders = ",".join("?" for _ in use_cols)
            conn.execute(
                f"INSERT INTO memory_entries ({','.join(use_cols)}) VALUES ({placeholders})",
                [row[k] for k in use_cols],
            )
        conn.commit()
    finally:
        conn.close()


def query_memories(db: Path):
    conn = sqlite3.connect(str(db))
    try:
        return conn.execute("SELECT id, scope, candidate, text FROM memory_entries ORDER BY id").fetchall()
    finally:
        conn.close()


def run(dist: Path, exe: Path, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    db = bench["seed"](out)
    seed_memories(db)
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
            page.locator('.wb-settings button[data-page="memory"]').click()
            view = page.locator(".wb-memory")
            view.locator(".mr-row").first.wait_for()
            assert view.locator(".mr-row").count() == 3
            assert "全部 3" in view.locator(".mr-scopes").inner_text()
            page.screenshot(path=str(out / "memory-b3b-1360.png"))
            report["checks"]["initial_load"] = "PASS"

            # 1) 切换 AI 主动生成记忆开关并核验落库（真实 PUT /api/settings/global）
            ai_switch = view.locator(".n-switch").first
            ai_switch.click()
            page.wait_for_timeout(300)
            assert ai_switch.get_attribute("aria-checked") == "false"
            report["checks"]["toggle_memory_enabled"] = "PASS"

            # 2) 编辑并确认候选记忆 #101 -> SQLite candidate 变为 0 且文本更新
            view.locator(".mr-text").filter(has_text="合成候选会话记忆").click()
            modal = page.locator(".wb-memory-modal").last
            modal.locator("textarea").fill("已人工确认的会话记忆")
            modal.get_by_role("button", name="保存", exact=True).click()
            modal.wait_for(state="hidden")
            expect(view).to_contain_text("已保存记忆")
            rows_after_edit = dict((r[0], r) for r in query_memories(db))
            assert rows_after_edit[101][2] == 0 and rows_after_edit[101][3] == "已人工确认的会话记忆", rows_after_edit
            report["checks"]["confirm_candidate_and_sqlite"] = "PASS"

            # 3) 将项目记忆 #102 升格为全局记忆 -> SQLite scope 变为 global
            view.locator(".mr-text").filter(has_text="合成项目约定记忆").click()
            modal = page.locator(".wb-memory-modal").last
            modal.get_by_role("button", name="提升为全局记忆", exact=True).click()
            modal.get_by_role("button", name="确认变更", exact=True).click()
            modal.wait_for(state="hidden")
            expect(view).to_contain_text("已转为全局记忆")
            rows_after_promote = dict((r[0], r) for r in query_memories(db))
            assert rows_after_promote[102][1] == "global", rows_after_promote
            report["checks"]["promote_to_global_and_sqlite"] = "PASS"

            # 4) 删除全局记忆 #103 -> SQLite 行删除确认
            view.locator(".mr-row").filter(has_text="合成全局决策记忆").get_by_role("button", name="删除", exact=True).click()
            modal = page.locator(".wb-memory-modal").last
            modal.get_by_role("button", name="确认删除", exact=True).click()
            modal.wait_for(state="hidden")
            expect(view).to_contain_text("已删除 1 条")
            remaining_ids = [r[0] for r in query_memories(db)]
            assert remaining_ids == [101, 102], remaining_ids
            report["checks"]["delete_and_sqlite"] = "PASS"

            # 5) 四宽零横向溢出检查
            widths = {}
            for w in (1360, 640, 390, 320):
                page.set_viewport_size({"width": w, "height": 840})
                page.wait_for_timeout(160)
                ov = view.evaluate("el => el.scrollWidth - el.clientWidth")
                doc_ov = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
                widths[str(w)] = {"viewOverflow": ov, "docOverflow": doc_ov}
                assert ov <= 1 and doc_ov <= 1, (w, ov, doc_ov)
                if w == 320:
                    page.screenshot(path=str(out / "memory-b3b-320.png"))
            report["checks"]["four_widths"] = widths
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
