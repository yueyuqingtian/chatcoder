"""S14 执行策略设置页真实 B2z Rust 后端 + 独立 SQLite + 四宽窄屏端到端验收。"""
from argparse import ArgumentParser
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json, re, runpy, sqlite3, urllib.request, urllib.error
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[2]
BENCH = runpy.run_path(str(ROOT / "tools/bench-kernel.py"))


def http_json(url, method="GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = raw
        return err.code, parsed


def run(dist: Path, exe: Path, out: Path):
    out.mkdir(parents=True, exist_ok=True)
    db = BENCH["seed"](out)
    errors, outside = [], []
    report = dict(
        exe=str(exe),
        exe_sha256=BENCH["digest"](exe),
        build=BENCH["digest"](dist.parent / "native-graph.json"),
        passed=False,
        checks={},
    )
    with BENCH["service"](exe, out, db) as port:
        host = f"127.0.0.1:{port}"
        api_base = f"http://{host}"
        # 通过真实 B2z HTTP 接口写入种子规则（含一条会话级规则与一条全局规则）
        st, r1 = http_json(f"{api_base}/api/exec-policy", "POST", {
            "session_id": 1, "command_pattern": "git status", "decision": "ask", "justification": "初始会话规则",
        })
        assert st == 200 and r1["id"] > 0 and r1["session_id"] == 1, (st, r1)
        st, r2 = http_json(f"{api_base}/api/exec-policy", "POST", {
            "command_pattern": "npm test", "decision": "ask", "justification": "待并发删除核对",
        })
        assert st == 200 and r2["id"] > 0 and r2["session_id"] is None, (st, r2)

        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": 1360, "height": 800}, service_workers="block")
            page.set_default_timeout(10000)
            page.on("pageerror", lambda e: errors.append(str(e)[:200]))
            page.route_web_socket(re.compile(r"^wss?://"), lambda _: None)

            def route(r):
                u = urlsplit(r.request.url)
                if u.netloc == host and u.path.startswith("/api/"):
                    return r.continue_()
                if u.netloc == host and r.request.method == "GET":
                    file = (dist / unquote(u.path.lstrip("/"))).resolve()
                    if file.is_file() and file.is_relative_to(dist):
                        return r.fulfill(path=file)
                outside.append((r.request.method, r.request.url))
                return r.abort()

            page.route(re.compile(r"^https?://"), route)
            try:
                page.goto(f"{api_base}/index.html", timeout=45000)
                page.locator(".sb-user-settings").first.click()
                page.locator('.wb-settings [data-page="policy"]').click()
                root = page.locator(".wb-policy")
                row1 = root.locator(f'[data-rule="{r1["id"]}"]')
                row2 = root.locator(f'[data-rule="{r2["id"]}"]')
                row1.wait_for()
                row2.wait_for()
                expect(row1).to_contain_text("会话 1")
                expect(row2).to_contain_text("全局")
                report["checks"]["initial_load"] = True

                # 1. 前端严格校验拦截保留前缀 (tool) 与正常创建命令规则并落库回读
                root.get_by_role("button", name="新建规则", exact=True).click()
                dlg = page.locator(".wb-rule-dialog")
                edit = page.locator(".wb-rule-edit")
                pat = edit.get_by_label("命令前缀", exact=True)
                pat.fill("  (tool)bash")
                expect(edit.get_by_role("alert")).to_contain_text("保留前缀")
                assert dlg.get_by_role("button", name="保存", exact=True).is_disabled()
                pat.fill("pnpm test")
                edit.get_by_label("理由说明", exact=True).fill("前端创建测试")
                edit.get_by_role("button", name="放行", exact=True).click()
                dlg.get_by_role("button", name="保存", exact=True).click()
                page.locator(".n-dialog").get_by_text("确认", exact=True).click()
                edit.wait_for(state="detached")
                expect(root.get_by_role("status")).to_contain_text("规则已创建")
                st, after_create = http_json(f"{api_base}/api/exec-policy")
                created_cmd = [x for x in after_create if x["command_pattern"] == "pnpm test"]
                assert len(created_cmd) == 1 and created_cmd[0]["decision"] == "allow" and created_cmd[0]["tool_name"] is None
                report["checks"]["create_command_and_validation"] = True

                # 2. 创建工具规则，校验 (tool)name 写入与无授权说明
                root.get_by_role("button", name="新建规则", exact=True).click()
                edit.get_by_role("button", name="工具", exact=True).click()
                expect(edit).to_contain_text("不会自动授予执行权")
                edit.locator(".n-select").click()
                page.locator(".n-base-select-option").first.click()
                edit.get_by_role("button", name="拒绝", exact=True).click()
                dlg.get_by_role("button", name="保存", exact=True).click()
                page.locator(".n-dialog").get_by_text("确认", exact=True).click()
                edit.wait_for(state="detached")
                st, after_tool = http_json(f"{api_base}/api/exec-policy")
                tool_rows = [x for x in after_tool if x["tool_name"]]
                assert len(tool_rows) == 1 and tool_rows[0]["command_pattern"] == "(tool)" + tool_rows[0]["tool_name"]
                report["checks"]["create_tool_rule"] = True

                # 3. 真实 409 并发冲突：打开编辑 r1 后另一客户端先 PATCH r1，前端提交收真实 409 并刷新恢复
                row1.get_by_role("button", name="编辑", exact=True).click()
                edit.get_by_label("理由说明", exact=True).fill("前端过期编辑")
                st_ext, r1_new = http_json(f"{api_base}/api/exec-policy/{r1['id']}", "PATCH", {
                    "expected": r1,
                    "command_pattern": r1["command_pattern"],
                    "decision": "deny",
                    "justification": "外部窗口已更新",
                    "tool_name": None,
                })
                assert st_ext == 200 and r1_new["decision"] == "deny", (st_ext, r1_new)
                dlg.get_by_role("button", name="保存", exact=True).click()
                page.locator(".n-dialog").get_by_text("确认", exact=True).click()
                expect(edit.get_by_role("alert")).to_contain_text("发生变化")
                assert dlg.get_by_role("button", name="保存", exact=True).is_disabled()
                dlg.get_by_role("button", name="取消", exact=True).click()
                edit.wait_for(state="detached")
                root.get_by_role("button", name="刷新", exact=True).click()
                expect(row1).to_contain_text("外部窗口已更新")
                expect(row1).to_contain_text("拒绝")
                report["checks"]["conflict_409_and_recover"] = True

                # 4. 真实并发删除遇 404 即停：选中 r1 和 r2，外部先删 r1，前端批量删遇 404 停止，r2 存活
                root.locator(f'[data-rule="{r1["id"]}"] .n-checkbox').click()
                root.locator(f'[data-rule="{r2["id"]}"] .n-checkbox').click()
                st_del, _ = http_json(f"{api_base}/api/exec-policy/{r1['id']}", "DELETE")
                assert st_del == 200
                root.get_by_role("button", name="删除所选", exact=True).click()
                expect(page.locator(".n-dialog")).to_contain_text("无法阻止其他窗口")
                page.locator(".n-dialog").get_by_text("确认", exact=True).click()
                expect(root.get_by_role("alert")).to_contain_text("不存在")
                expect(root.get_by_role("status")).to_contain_text("已删 0 条")
                expect(root.get_by_role("status")).to_contain_text("未删 2 条")
                st, after_batch = http_json(f"{api_base}/api/exec-policy")
                assert any(x["id"] == r2["id"] for x in after_batch), after_batch
                assert not any(x["id"] == r1["id"] for x in after_batch), after_batch
                # 单删 r2 验证正常删除落库与 SQLite 一致
                row2.get_by_role("button", name="删除", exact=True).click()
                page.locator(".n-dialog").get_by_text("确认", exact=True).click()
                expect(root.get_by_role("status")).to_contain_text("已删除 1 / 1")
                with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as con:
                    remaining_ids = {row[0] for row in con.execute("SELECT id FROM exec_policy_rules").fetchall()}
                assert r1["id"] not in remaining_ids and r2["id"] not in remaining_ids
                assert created_cmd[0]["id"] in remaining_ids and tool_rows[0]["id"] in remaining_ids
                report["checks"]["delete_404_stop_and_sqlite_verified"] = True

                # 5. 权限模式模板与 KeepAlive 跨页签保留草稿 + 四宽无横向溢出（1360/640/390/320）
                root.get_by_role("button", name="权限模式", exact=True).click()
                root.locator(".wb-profile").wait_for()
                root.get_by_role("button", name="只读分析", exact=True).click()
                expect(root.get_by_label("模式名", exact=True)).to_have_value("readonly_analysis")
                root.get_by_role("button", name="审批解释", exact=True).click()
                root.locator(".wb-policy-picker").wait_for()
                root.get_by_role("button", name="权限模式", exact=True).click()
                expect(root.get_by_label("模式名", exact=True)).to_have_value("readonly_analysis")
                report["checks"]["modes_keepalive_draft"] = True

                root.get_by_role("button", name="执行规则", exact=True).click()
                widths = {}
                for w in (1360, 640, 390, 320):
                    page.set_viewport_size({"width": w, "height": 760})
                    page.wait_for_timeout(180)
                    ov_rules = root.evaluate("e => e.scrollWidth - e.clientWidth")
                    assert ov_rules <= 1, (w, "rules", ov_rules)
                    if w in (1360, 320):
                        page.screenshot(path=str(out / f"policy-rules-{w}.png"))
                    root.get_by_role("button", name="权限模式", exact=True).click()
                    root.locator(".wb-permissions").wait_for()
                    page.wait_for_timeout(150)
                    ov_modes = root.evaluate("e => e.scrollWidth - e.clientWidth")
                    assert ov_modes <= 1, (w, "modes", ov_modes)
                    root.get_by_role("button", name="审批解释", exact=True).click()
                    root.locator(".wb-policy-picker").wait_for()
                    page.wait_for_timeout(150)
                    ov_exp = root.evaluate("e => e.scrollWidth - e.clientWidth")
                    assert ov_exp <= 1, (w, "explain", ov_exp)
                    root.get_by_role("button", name="执行规则", exact=True).click()
                    widths[str(w)] = dict(rules=ov_rules, modes=ov_modes, explain=ov_exp)
                report["checks"]["four_widths"] = widths
            except Exception:
                page.screenshot(path=str(out / "failure.png"))
                raise
            finally:
                browser.close()
        assert not errors and not outside, (errors, outside)
        report["passed"] = True
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print("S14 REAL RUST B2Z CHECKS PASSED:", list(report["checks"].keys()), flush=True)


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("exe", type=Path)
    p.add_argument("out", type=Path)
    args = p.parse_args()
    run(args.dist.resolve(strict=True), args.exe.resolve(strict=True), args.out.resolve())
