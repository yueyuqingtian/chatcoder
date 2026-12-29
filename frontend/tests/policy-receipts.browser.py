"""FE-S14-RECEIPT-001 与 FE-S14-SCOPE-READBACK-001 专项验收：正常保存、200 不完整回执、回读 503、非严格删除 ok:1，以及作用域回读错配四态（全局→会话、会话→全局、不同会话、六字段全同）。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json, re, runpy
from playwright.sync_api import sync_playwright, expect

api = runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]


def run(dist: Path, out: Path):
    out.mkdir(parents=True, exist_ok=True)
    errors, outside = [], []
    mode = {"post": "normal", "get_rules": "ok", "delete": "strict", "readback_scope_override": None}
    rules = [
        {"id": 1, "session_id": None, "command_pattern": "git status", "decision": "ask", "justification": "基线", "tool_name": None},
        {"id": 2, "session_id": None, "command_pattern": "npm test", "decision": "ask", "justification": "待删", "tool_name": None},
        {"id": 3, "session_id": 7, "command_pattern": "pytest -q", "decision": "ask", "justification": "会话基线", "tool_name": None},
    ]
    post_count = {"n": 0}
    patch_count = {"n": 0}
    del_calls = []

    def route(req):
        u = urlsplit(req.request.url)
        verb = req.request.method
        if u.hostname != "local.ui":
            outside.append(u.hostname)
            return req.abort()
        if u.path == "/api/exec-policy" and verb == "GET":
            if mode["get_rules"] == "503":
                return req.fulfill(status=503, json={"error": {"code": "service_unavailable", "message": "列表临时不可用"}})
            override = mode["readback_scope_override"]
            if override is not None:
                target_id, fake_sid = override
                payload = [{**r, "session_id": fake_sid} if r["id"] == target_id else r for r in rules]
                return req.fulfill(json=payload)
            return req.fulfill(json=rules)
        if u.path == "/api/exec-policy/tools":
            return req.fulfill(json=[{"name": "fs_read", "risk_level": "low", "group": "core", "description": "只读"}])
        if u.path == "/api/exec-policy" and verb == "POST":
            post_count["n"] += 1
            body = req.request.post_data_json
            if mode["post"] == "incomplete":
                return req.fulfill(status=200, json={"id": 99})
            row = {
                "id": 10 + post_count["n"],
                "session_id": None,
                "command_pattern": body["command_pattern"],
                "decision": body["decision"],
                "justification": body.get("justification", None),
                "tool_name": body.get("tool_name", None),
            }
            rules.append(row)
            return req.fulfill(status=200, json=row)
        if u.path.startswith("/api/exec-policy/") and verb == "PATCH":
            patch_count["n"] += 1
            rid = int(u.path.split("/")[-1])
            body = req.request.post_data_json
            row = next(r for r in rules if r["id"] == rid)
            updated = {
                "id": rid,
                "session_id": row["session_id"],
                "command_pattern": body["command_pattern"],
                "decision": body["decision"],
                "justification": body.get("justification", None),
                "tool_name": body.get("tool_name", None),
            }
            rules[:] = [updated if r["id"] == rid else r for r in rules]
            return req.fulfill(status=200, json=updated)
        if u.path.startswith("/api/exec-policy/") and verb == "DELETE":
            rid = int(u.path.split("/")[-1])
            del_calls.append(rid)
            if mode["delete"] == "truthy":
                return req.fulfill(status=200, json={"ok": 1})
            rules[:] = [r for r in rules if r["id"] != rid]
            return req.fulfill(status=200, json={"ok": True})
        if u.path.startswith("/api/") and verb == "GET":
            return req.fulfill(json=api(u.path, False))
        item = (dist / unquote(u.path.lstrip("/"))).resolve()
        if item.is_file() and item.is_relative_to(dist):
            return req.fulfill(path=item)
        outside.append((verb, u.path))
        return req.abort()

    report = dict(
        build=sha256((dist.parent / "native-graph.json").read_bytes()).hexdigest(),
        script=sha256(Path(__file__).read_bytes()).hexdigest(),
        passed=False,
        checks={},
    )
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 800}, service_workers="block")
        page.set_default_timeout(9000)
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda _: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:200]))
        try:
            page.goto("http://local.ui/index.html", timeout=45000)
            page.locator(".sb-user-settings").first.click()
            page.locator('.wb-settings [data-page="policy"]').click()
            root = page.locator(".wb-policy")
            root.locator('[data-rule="1"]').wait_for()
            dlg = page.locator(".wb-rule-dialog")
            edit = page.locator(".wb-rule-edit")

            # 态 1：正常 200 完整六字段 + GET 确有该行 -> 关闭弹窗并确认回读
            root.get_by_role("button", name="新建规则", exact=True).click()
            edit.get_by_label("命令前缀", exact=True).fill("cargo check")
            dlg.get_by_role("button", name="保存", exact=True).click()
            page.locator(".n-dialog").get_by_text("确认", exact=True).click()
            edit.wait_for(state="detached")
            expect(root.get_by_role("status")).to_contain_text("回读核对")
            expect(root.get_by_role("alert")).to_have_count(0)
            page.screenshot(path=str(out / "state1-normal.png"))
            report["checks"]["normal_full_receipt"] = True

            # 态 2：200 不完整回执 {id:99} + GET 无该行 -> 保留草稿、不重发
            mode["post"] = "incomplete"
            before_posts = post_count["n"]
            root.get_by_role("button", name="新建规则", exact=True).click()
            edit.get_by_label("命令前缀", exact=True).fill("docker ps")
            edit.get_by_label("理由说明", exact=True).fill("保留草稿不得丢失")
            dlg.get_by_role("button", name="保存", exact=True).click()
            page.locator(".n-dialog").get_by_text("确认", exact=True).click()
            expect(edit.get_by_role("alert")).to_contain_text("回执不完整")
            expect(edit).to_be_visible()
            expect(edit.get_by_label("命令前缀", exact=True)).to_have_value("docker ps")
            expect(edit.get_by_label("理由说明", exact=True)).to_have_value("保留草稿不得丢失")
            assert post_count["n"] == before_posts + 1, "不得自动重发"
            assert dlg.get_by_role("button", name="保存", exact=True).is_disabled()
            page.screenshot(path=str(out / "state2-incomplete-200.png"))
            dlg.get_by_role("button", name="取消", exact=True).click()
            edit.wait_for(state="detached")
            root.get_by_role("button", name="刷新", exact=True).click()
            expect(root.locator('[data-rule="99"]')).to_have_count(0)
            report["checks"]["incomplete_200_keeps_draft_no_retry"] = True

            # 态 3：完整 200 回执 + 后续列表 GET 503 -> 单提示不矛盾
            mode["post"] = "normal"
            mode["get_rules"] = "503"
            root.get_by_role("button", name="新建规则", exact=True).click()
            edit.get_by_label("命令前缀", exact=True).fill("pnpm build")
            dlg.get_by_role("button", name="保存", exact=True).click()
            page.locator(".n-dialog").get_by_text("确认", exact=True).click()
            edit.wait_for(state="detached")
            expect(root.get_by_role("alert")).to_contain_text("有效保存回执")
            expect(root.get_by_role("alert")).to_contain_text("列表刷新失败")
            expect(root.get_by_role("status")).to_have_count(0)
            page.screenshot(path=str(out / "state3-accepted-reread-503.png"))
            mode["get_rules"] = "ok"
            root.get_by_role("button", name="刷新", exact=True).click()
            expect(root).to_contain_text("pnpm build")
            expect(root.get_by_role("alert")).to_have_count(0)
            report["checks"]["accepted_then_503_reread_and_recover"] = True

            # 态 5 (FE-S14-SCOPE-READBACK-001 例 1)：全局→会话（回执 session_id=null，GET 回读 session_id=1）
            next_id = 10 + post_count["n"] + 1
            mode["readback_scope_override"] = (next_id, 1)
            before_posts = post_count["n"]
            root.get_by_role("button", name="新建规则", exact=True).click()
            edit.get_by_label("命令前缀", exact=True).fill("git fetch")
            dlg.get_by_role("button", name="保存", exact=True).click()
            page.locator(".n-dialog").get_by_text("确认", exact=True).click()
            edit.wait_for(state="detached")
            expect(root.get_by_role("alert")).to_contain_text("列表状态未核实")
            expect(root.get_by_role("status")).to_have_count(0)
            assert post_count["n"] == before_posts + 1, "不得自动重发"
            page.screenshot(path=str(out / "scope1-global-to-session.png"))
            mode["readback_scope_override"] = None
            root.get_by_role("button", name="刷新", exact=True).click()
            expect(root.get_by_role("alert")).to_have_count(0)
            report["checks"]["scope_global_to_session_rejected"] = True

            # 态 6 (FE-S14-SCOPE-READBACK-001 例 2)：会话→全局（规则 #3 session_id=7，GET 回读 session_id=null）
            mode["readback_scope_override"] = (3, None)
            before_patches = patch_count["n"]
            root.locator('[data-rule="3"]').get_by_role("button", name="编辑", exact=True).click()
            edit.get_by_label("理由说明", exact=True).fill("改为会话→全局错配")
            dlg.get_by_role("button", name="保存", exact=True).click()
            page.locator(".n-dialog").get_by_text("确认", exact=True).click()
            edit.wait_for(state="detached")
            expect(root.get_by_role("alert")).to_contain_text("列表状态未核实")
            expect(root.get_by_role("status")).to_have_count(0)
            assert patch_count["n"] == before_patches + 1, "不得自动重发"
            mode["readback_scope_override"] = None
            root.get_by_role("button", name="刷新", exact=True).click()
            expect(root.get_by_role("alert")).to_have_count(0)
            report["checks"]["scope_session_to_global_rejected"] = True

            # 态 7 (FE-S14-SCOPE-READBACK-001 例 3)：不同会话（规则 #3 session_id=7，GET 回读 session_id=8）
            mode["readback_scope_override"] = (3, 8)
            before_patches = patch_count["n"]
            root.locator('[data-rule="3"]').get_by_role("button", name="编辑", exact=True).click()
            edit.get_by_label("理由说明", exact=True).fill("改为不同会话错配")
            dlg.get_by_role("button", name="保存", exact=True).click()
            page.locator(".n-dialog").get_by_text("确认", exact=True).click()
            edit.wait_for(state="detached")
            expect(root.get_by_role("alert")).to_contain_text("列表状态未核实")
            expect(root.get_by_role("status")).to_have_count(0)
            assert patch_count["n"] == before_patches + 1, "不得自动重发"
            mode["readback_scope_override"] = None
            root.get_by_role("button", name="刷新", exact=True).click()
            expect(root.get_by_role("alert")).to_have_count(0)
            report["checks"]["scope_different_session_rejected"] = True

            # 态 8 (FE-S14-SCOPE-READBACK-001 例 4)：会话规则六字段全同（session_id=7 精确匹配）-> 正常确认核对
            root.locator('[data-rule="3"]').get_by_role("button", name="编辑", exact=True).click()
            edit.get_by_label("理由说明", exact=True).fill("六字段精确匹配")
            dlg.get_by_role("button", name="保存", exact=True).click()
            page.locator(".n-dialog").get_by_text("确认", exact=True).click()
            edit.wait_for(state="detached")
            expect(root.get_by_role("status")).to_contain_text("完成回读核对")
            expect(root.get_by_role("alert")).to_have_count(0)
            report["checks"]["scope_exact_six_fields_confirmed"] = True

            # 态 4：删除返回非严格布尔 {ok: 1} -> 拒绝认作成功、停止后续项
            mode["delete"] = "truthy"
            root.locator('[data-rule="1"] .n-checkbox').click()
            root.locator('[data-rule="2"] .n-checkbox').click()
            root.get_by_role("button", name="删除所选", exact=True).click()
            page.locator(".n-dialog").get_by_text("确认", exact=True).click()
            expect(root.get_by_role("alert")).to_contain_text("未获确认")
            expect(root.get_by_role("status")).to_contain_text("已删 0 条")
            assert del_calls == [1], del_calls
            report["checks"]["delete_strict_boolean_ok"] = True
        except Exception:
            page.screenshot(path=str(out / "failure.png"))
            raise
        finally:
            browser.close()
    assert not errors and not outside, (errors, outside)
    report["passed"] = True
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print("FE-S14-RECEIPT + SCOPE-READBACK ALL 8 STATES PASSED:", list(report["checks"].keys()), flush=True)


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    a = p.parse_args()
    run(a.dist.resolve(strict=True), a.out.resolve())
