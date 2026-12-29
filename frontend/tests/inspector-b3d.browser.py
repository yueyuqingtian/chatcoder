"""W09 右栏文件、终端、子代理面板实测：对接正式冻结 B3d-symbol-index.exe + 隔离临时目录与 SQLite。"""
from argparse import ArgumentParser
import hashlib
import json
from pathlib import Path
import re
import runpy
import sqlite3
from urllib.parse import unquote, urlsplit
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
bench = runpy.run_path(str(ROOT / "tools" / "bench-kernel.py"))


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def check_overflow(page) -> dict:
    return page.evaluate(
        """() => {
        const rp = document.querySelector('.right-panel');
        const doc = document.documentElement;
        return {
            panelOverflow: rp ? Math.max(0, Math.round(rp.scrollWidth - rp.clientWidth)) : 0,
            docOverflow: Math.max(0, Math.round(doc.scrollWidth - doc.clientWidth)),
        };
    }"""
    )


def seed_workspace_and_subagent(db_path: Path, sample_dir: Path) -> dict:
    """在隔离临时目录创建合成示例文件，并在隔离 SQLite 写入子代理与邻会话记录。"""
    (sample_dir / "docs").mkdir(parents=True, exist_ok=True)
    (sample_dir / "README.md").write_text("# 合成工作区\n\n仅供 B3d 联调测试。\n", encoding="utf8")
    (sample_dir / "docs" / "guide.md").write_text("真实 B3d 预览内容：指南正文 42。\n", encoding="utf8")

    con = sqlite3.connect(db_path)
    try:
        proj_id = con.execute("SELECT id FROM projects ORDER BY id LIMIT 1").fetchone()[0]
        sess_rows = con.execute("SELECT id, title FROM sessions WHERE id IN (1, 16) ORDER BY id ASC").fetchall()
        sid1, title1 = sess_rows[0]
        sid2, title2 = sess_rows[1]
        # 显式置顶两个对照会话的创建时间与更新时间，保证在主页与左侧栏中稳定排在前两位。
        con.execute("UPDATE sessions SET created_at = '2026-12-17T23:59:59Z', updated_at = '2026-12-17T23:59:59Z' WHERE id = ?", (sid1,))
        con.execute("UPDATE sessions SET created_at = '2026-12-17T23:59:58Z', updated_at = '2026-12-17T23:59:58Z' WHERE id = ?", (sid2,))

        cur_turn = con.execute(
            "INSERT INTO turns (session_id, inherited, status, summary, token_usage) VALUES (?, 0, 'completed', '核查轮次', 120)",
            (sid1,),
        )
        turn_id = cur_turn.lastrowid

        con.execute(
            """INSERT INTO agents (id, kind, name, session_id, turn_id, subagent_role, status)
               VALUES (501, 'sub', '审查员 Alpha', ?, ?, 'reviewer', 'completed')""",
            (sid1, turn_id),
        )
        con.execute(
            """INSERT INTO messages (session_id, turn_id, thread_id, sender_type, sender_id, msg_type, content, token_usage, deleted)
               VALUES (?, ?, 501, 'agent', 501, 'text', ?, 88, 0)""",
            (sid1, turn_id, json.dumps({"text": "B3d 子代理真实审查记录：已核对 README.md"}, ensure_ascii=False)),
        )
        con.execute(
            """INSERT INTO messages (session_id, turn_id, thread_id, sender_type, sender_id, msg_type, content, token_usage, deleted)
               VALUES (?, ?, NULL, 'agent', NULL, 'text', ?, 32, 0)""",
            (sid1, turn_id, json.dumps({"text": "主会话隔离见证文本不可泄露给子代理"}, ensure_ascii=False)),
        )
        con.commit()
        return {"project_id": proj_id, "sid1": sid1, "title1": title1, "sid2": sid2, "title2": title2, "agent_id": 501}
    finally:
        con.close()


def mount_dist_on_same_origin(page, dist: Path, port: int, errors: list):
    origin = f"http://127.0.0.1:{port}"

    def route(r):
        u = urlsplit(r.request.url)
        if f"{u.scheme}://{u.netloc}" != origin:
            return r.abort()
        if u.path.startswith("/api/"):
            return r.continue_()
        rel = unquote(u.path.lstrip("/")) or "index.html"
        target = (dist / rel).resolve()
        if target.is_file() and target.is_relative_to(dist):
            return r.fulfill(path=target)
        return r.abort()

    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda _: None)
    page.on("pageerror", lambda e: errors.append(str(e)[:220]))


def open_first_session(page, sid: int, title: str):
    row = page.locator(f'[data-session-id="{sid}"] .desk-open').first
    row.wait_for()
    row.click()
    expect(page.locator(".wb-shell")).to_have_attribute("data-route", "chat")
    expect(page.locator(".wb-chat-head, .chat-header, .wb-shell")).to_contain_text(title)


def open_right_tool(page, key: str):
    opener = page.locator(".wc-slot-panel button").first
    if opener.get_attribute("aria-expanded") != "true":
        opener.click()
    launch_tile = page.locator(f'.rp-launch [data-panel-key="{key}"]')
    if launch_tile.count() > 0 and launch_tile.first.is_visible():
        launch_tile.first.click()
        return
    # 若已有打开的右栏标签，使用新增标签菜单切换或打开目标面板
    tab_btn = page.locator(f'.rp-tabs [data-panel-key="{key}"]')
    if tab_btn.count() > 0:
        tab_btn.first.click()
        return
    page.locator(".right-panel .rp-anchor button").first.click()
    item_label = {"files": "文件", "terminal": "终端", "subagent": "子代理"}[key]
    page.locator(".n-dropdown-option").filter(has_text=item_label).first.click()


MOCK_PTY_INIT = r"""() => {
  const data = new Set(), exits = new Set(), pending = [];
  const rec = { spawns: [], kills: [], resizes: [], writes: 0 };
  const sub = set => cb => { set.add(cb); return () => set.delete(cb); };
  window.chatcoderAPI = {
    ptySpawn: ({ cwd, cols, rows }) => {
      rec.spawns.push({ cwd, cols, rows });
      if (rec.spawns.length === 1) return Promise.resolve({ id: 0, error: "模拟目录暂不可绑定" });
      return new Promise(resolve => pending.push(resolve));
    },
    ptyWrite: () => { rec.writes++; },
    ptyKill: id => { rec.kills.push(id); },
    ptyResize: (id, cols, rows) => { rec.resizes.push([id, cols, rows]); },
    onPtyData: sub(data),
    onPtyExit: sub(exits),
  };
  window.termProbe = {
    state: () => ({ ...rec, subs: [data.size, exits.size], pending: pending.length }),
    give: id => pending.shift()({ id }),
    print: (id, text) => data.forEach(fn => fn(id, text)),
    exit: (id, code) => exits.forEach(fn => fn(id, code)),
  };
}"""


def main():
    cli = ArgumentParser()
    cli.add_argument("dist", type=Path)
    cli.add_argument("exe", type=Path)
    cli.add_argument("out", type=Path)
    args = cli.parse_args()

    dist = args.dist.resolve(strict=True)
    exe = args.exe.resolve(strict=True)
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)

    db_path = bench["seed"](out)
    sample_dir = out / "sample"
    seeded = seed_workspace_and_subagent(db_path, sample_dir)

    report = {
        "exe": str(exe),
        "exeSha256": sha256_file(exe),
        "buildGraphSha256": sha256_file(dist.parent / "native-graph.json"),
        "seeded": seeded,
        "checks": {},
        "errors": [],
    }

    with bench["service"](exe, out, db_path) as port:
        report["port"] = port
        origin = f"http://127.0.0.1:{port}"
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            try:
                # 1) 真实 B3d：文件面板（加载、预览、Esc、右键菜单 Esc、新建、搜索、重命名、删除、宽/窄屏）+ 终端无桥降级 + 子代理实读与跨会话隔离
                page = browser.new_page(viewport={"width": 1360, "height": 820}, service_workers="block")
                page.set_default_timeout(15000)
                mount_dist_on_same_origin(page, dist, port, report["errors"])
                page.goto(f"{origin}/index.html", timeout=45000)
                page.locator(".desk-folder").first.wait_for()
                open_first_session(page, seeded["sid1"], seeded["title1"])

                # --- W09-Files (real B3d) ---
                open_right_tool(page, "files")
                root = page.locator(".ni-frame:not([hidden])")
                tree = root.get_by_role("tree", name="项目文件")
                expect(tree).to_contain_text("README.md")
                expect(tree).to_contain_text("docs")
                page.screenshot(path=str(out / "files-b3d-1360.png"))

                # 展开 docs 并预览 docs/guide.md
                tree.locator('[role="treeitem"]').filter(has_text="docs").first.click()
                expect(tree).to_contain_text("guide.md")
                tree.locator('[role="treeitem"]').filter(has_text="guide.md").first.click()
                expect(root).to_contain_text("真实 B3d 预览内容：指南正文 42")
                page.screenshot(path=str(out / "files-preview-b3d-1360.png"))

                # Esc 关闭预览并还焦给树
                page.keyboard.press("Escape")
                expect(tree).to_be_focused()

                # 右键/Shift+F10 打开菜单后 Esc 关闭并还焦给树
                tree.press("Shift+F10")
                ctx_menu = page.locator(".n-dropdown-menu").last
                expect(ctx_menu).to_be_visible()
                page.keyboard.press("Escape")
                expect(ctx_menu).to_have_count(0)
                expect(tree).to_be_focused()

                # 回到根目录节点后新建文件 todo-live.md（真实写入隔离临时工作区）
                tree.press("Home")
                root.get_by_role("button", name="新建文件", exact=True).click()
                modal = page.locator(".wb-file-modal")
                name_input = modal.get_by_role("textbox", name="名称", exact=True)
                name_input.fill("../escape.md")
                name_input.press("Enter")
                expect(modal.get_by_role("alert")).to_contain_text("相对路径")
                name_input.fill("todo-live.md")
                name_input.press("Enter")
                expect(modal).to_have_count(0)
                expect(tree).to_contain_text("todo-live.md")
                assert (sample_dir / "todo-live.md").is_file()

                # 远程路径搜索（真实 B3d /files/search）
                root.get_by_role("button", name="搜索范围", exact=True).click()
                page.get_by_text("全库按路径搜索", exact=True).click()
                search_input = root.get_by_role("textbox", name="搜索文件", exact=True)
                search_input.fill("todo-live")
                expect(tree).to_contain_text("todo-live.md")
                search_input.press("Escape")
                root.get_by_role("button", name="搜索范围", exact=True).click()
                page.get_by_text("过滤目录树", exact=True).click()

                # 重命名与移到回收站（真实 B3d 文件写接口）
                tree.locator('[role="treeitem"]').filter(has_text="todo-live.md").first.click(button="right")
                page.locator(".n-dropdown-option").filter(has_text="重命名").first.click()
                rename_modal = page.locator(".wb-file-modal")
                rename_input = rename_modal.get_by_role("textbox", name="名称", exact=True)
                rename_input.fill("todo-renamed.md")
                rename_input.press("Enter")
                expect(rename_modal).to_have_count(0)
                expect(tree).to_contain_text("todo-renamed.md")
                assert (sample_dir / "todo-renamed.md").is_file() and not (sample_dir / "todo-live.md").exists()

                tree.locator('[role="treeitem"]').filter(has_text="todo-renamed.md").first.click(button="right")
                page.locator(".n-dropdown-option").filter(has_text="移到回收站").first.click()
                del_dialog = page.locator(".n-dialog")
                expect(del_dialog).to_contain_text("确认移到回收站")
                del_dialog.get_by_role("button", name="移到回收站", exact=True).click()
                expect(del_dialog).to_have_count(0)
                expect(tree).not_to_contain_text("todo-renamed.md")
                assert not (sample_dir / "todo-renamed.md").exists()

                report["checks"]["files_b3d_live"] = "PASS"

                # 四宽无溢出（文件面板）
                files_widths = {}
                for w in (1360, 640, 390, 320):
                    page.set_viewport_size({"width": w, "height": 820 if w > 640 else 680})
                    page.wait_for_timeout(240)
                    ov = check_overflow(page)
                    files_widths[str(w)] = ov
                    assert ov["docOverflow"] <= 1, (w, ov)
                    if w == 320:
                        page.screenshot(path=str(out / "files-b3d-320.png"))
                report["checks"]["files_four_widths"] = files_widths
                page.set_viewport_size({"width": 1360, "height": 820})
                page.wait_for_timeout(220)

                # --- W09-Terminal (degraded web fallback on real B3d page) ---
                open_right_tool(page, "terminal")
                term_empty = page.locator(".ni-frame:not([hidden]) .wb-native-empty")
                expect(term_empty).to_contain_text("终端需要桌面版环境")
                assert term_empty.bounding_box()["height"] > 150
                page.screenshot(path=str(out / "terminal-fallback-1360.png"))
                report["checks"]["terminal_web_fallback"] = "PASS"

                # --- W09-Subagent (real B3d list + thread detail + main-session isolation + switch-session isolation) ---
                open_right_tool(page, "subagent")
                agents_root = page.locator(".ni-frame:not([hidden])")
                expect(agents_root.locator(".ni-agents")).to_contain_text("审查员 Alpha")
                page.screenshot(path=str(out / "subagent-list-b3d-1360.png"))
                agents_root.locator(".ni-agent-open").filter(has_text="审查员 Alpha").first.click()
                detail = agents_root.locator(".ni-agent-detail")
                expect(detail).to_contain_text("B3d 子代理真实审查记录：已核对 README.md")
                expect(detail).not_to_contain_text("主会话隔离见证文本不可泄露给子代理")
                detail.get_by_role("button", name="详情", exact=True).click()
                expect(detail).to_contain_text("条消息")
                page.screenshot(path=str(out / "subagent-detail-b3d-1360.png"))

                # 先在宽屏下切换至侧栏可见的另一会话（sid2，无子代理），验证不会残留会话 1 的子代理或消息
                page.get_by_text(seeded["title2"], exact=True).first.click()
                page.wait_for_timeout(300)
                agents_root2 = page.locator(".ni-frame:not([hidden])")
                expect(agents_root2).to_contain_text("没有子代理任务")
                expect(agents_root2).not_to_contain_text("审查员 Alpha")
                expect(agents_root2).not_to_contain_text("B3d 子代理真实审查记录")

                # 切回 sid1 后检查 320px 窄屏子代理抽屉无溢出
                page.get_by_text(seeded["title1"], exact=True).first.click()
                page.wait_for_timeout(250)
                agents_root3 = page.locator(".ni-frame:not([hidden])")
                expect(agents_root3).to_contain_text("审查员 Alpha")
                agents_root3.locator(".ni-agent-open").filter(has_text="审查员 Alpha").first.click()
                expect(agents_root3.locator(".ni-agent-detail")).to_contain_text("B3d 子代理真实审查记录：已核对 README.md")
                page.set_viewport_size({"width": 320, "height": 680})
                page.wait_for_timeout(240)
                ov_sub = check_overflow(page)
                assert ov_sub["docOverflow"] <= 1, ov_sub
                page.screenshot(path=str(out / "subagent-detail-b3d-320.png"))
                report["checks"]["subagent_b3d_live_and_isolation"] = "PASS"
                page.close()

                # 2) W09-Terminal (显式标注合成桥模拟 PTY 生命周期：拒绝→重试→输出隔离→缩放→自然退出禁陈旧写→关页回收)
                page2 = browser.new_page(viewport={"width": 1360, "height": 820}, service_workers="block")
                page2.set_default_timeout(15000)
                mount_dist_on_same_origin(page2, dist, port, report["errors"])
                page2.goto(f"{origin}/index.html", timeout=45000)
                page2.locator(".desk-folder").first.wait_for()
                open_first_session(page2, seeded["sid1"], seeded["title1"])
                page2.evaluate(MOCK_PTY_INIT)
                open_right_tool(page2, "terminal")

                err_overlay = page2.locator('.ni-frame:not([hidden]) .terminal-error-overlay[role="alert"]')
                expect(err_overlay).to_contain_text("模拟目录暂不可绑定")
                page2.screenshot(path=str(out / "terminal-mock-error-1360.png"))

                err_overlay.get_by_role("button", name="重试").click()
                page2.wait_for_function("() => window.termProbe.state().pending === 1")
                page2.evaluate("() => window.termProbe.give(9001)")
                expect(err_overlay).to_have_count(0)
                xterm = page2.locator(".ni-frame:not([hidden]) .terminal-wrap .xterm-rows")
                expect(xterm).to_have_count(1)
                page2.evaluate("() => { window.termProbe.print(8888, 'WRONG_PTY'); window.termProbe.print(9001, 'HELLO_B7'); }")
                expect(xterm).to_contain_text("HELLO_B7")
                expect(xterm).not_to_contain_text("WRONG_PTY")
                page2.set_viewport_size({"width": 1200, "height": 700})
                page2.wait_for_timeout(300)
                page2.screenshot(path=str(out / "terminal-mock-live-1200.png"))
                st_live = page2.evaluate("() => window.termProbe.state()")
                assert st_live["subs"] == [1, 1] and len(st_live["resizes"]) >= 1, st_live

                page2.evaluate("() => { window.termProbe.exit(9001, 0); window.termProbe.print(9001, 'STALE_AFTER_EXIT'); }")
                expect(err_overlay).to_contain_text("进程已退出 (0)")
                st_after_exit = page2.evaluate("() => window.termProbe.state()")
                assert st_after_exit["subs"] == [0, 0], st_after_exit
                report["checks"]["terminal_synthetic_bridge_lifecycle"] = st_after_exit
                page2.close()
            finally:
                browser.close()

    assert not report["errors"], report["errors"]
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)


if __name__ == "__main__":
    main()
