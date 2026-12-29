"""真实本机 Rust + 临时 linked worktree；仅透传合成库的只读 Git 接口。"""
from argparse import ArgumentParser
from contextlib import contextmanager
import json
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import parse_qs, unquote, urlsplit

import httpx
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[2]
synthetic = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))


@contextmanager
def serving(exe):
    # 用隔离副本运行，Windows 不锁编译输出。
    with tempfile.TemporaryDirectory(prefix="chatcoder-workbench-linked-") as folder:
        copied = Path(folder) / exe.name
        shutil.copyfile(exe, copied)
        with subprocess.Popen([sys.executable, "-B", "-X", "utf8", "tools/bench-linked-worktrees.py",
                               "--serve", "--exe", str(copied)], cwd=root,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                              stdout=subprocess.PIPE, stdin=subprocess.PIPE) as server:
            try:
                client = json.loads(server.stdout.readline().decode("utf8"))
                assert re.fullmatch(r"http://127\.0\.0\.1:\d+", client["url"])
                yield client
            finally:
                server.stdin.close()
                server.wait(timeout=25)


def run(dist, out, data, http):
    out.mkdir(exist_ok=True, parents=True)
    proj = data["origin"]["project_id"]
    a, b = data["a"]["session_id"], data["b"]["session_id"]
    bucket = {a: "a", b: "b"}
    assert a != b
    temp = Path(tempfile.gettempdir()).resolve()
    qa = Path(data["origin"]["path"]).resolve().parent
    assert qa.parent == temp and qa.name.startswith("chatcoder-qa-linked-")
    wt = Path(data["b"]["path"]).resolve()
    assert wt == qa / "b" and wt.joinpath(".git").is_file()
    assert wt.joinpath("refresh.txt").read_text() == "v1\n"
    assert not wt.joinpath("notes/new-note.md").exists()
    original_note = wt.joinpath("notes/b-only.md").read_bytes()
    assert original_note.decode("utf8").strip() == "only b"
    assert all(not p.is_symlink() for p in [wt / "refresh.txt", wt / "notes"])
    assert all(0 < sid <= len(synthetic["sessions"]) for sid in bucket)
    records = [dict(synthetic["sessions"][sid - 1], title="示例 " + letter.upper(), project_id=proj,
                    worktree_path=data[letter]["path"]) for sid, letter in bucket.items()]

    session = synthetic["fixture"]
    pending, checks, errors, events = [], [], [], []
    seen_b = False

    def route(req):
        nonlocal seen_b
        url = urlsplit(req.request.url)
        if url.hostname != "local.ui":
            errors.append("意外站点")
            return req.abort()
        if url.path.startswith("/api/git/"):
            key = url.path.removeprefix("/api/git/")
            assert key in ("repos", "status", "status-all", "log", "stashes", "diff-stat", "branches")
            assert req.request.method == "GET"
            headers = req.request.headers
            mode = headers.get("x-chatcoder-snapshot", "")
            q = parse_qs(url.query)
            sid = int(q.get("session_id", ["0"])[0])
            assert int(q["project_id"][0]) == proj
            assert sid in bucket, (key, sid)
            reply = http.get(url.path + "?" + url.query, headers={"X-ChatCoder-Snapshot": mode})
            reply.raise_for_status()
            result = reply.json()
            letter = bucket[sid]
            events.append({"tree": letter, "api": key, "mode": mode})
            if key == "status":
                assert result["branch"] == "qa-" + letter
                assert Path(result["root"]).resolve() == qa / letter
                untracked = {item["path"] for item in result["untracked"]}
                assert "notes/" + letter + "-only.md" in untracked
                if sid == b:
                    seen_b = True
            if sid == a and key in ("status", "diff-stat") and not seen_b:
                pending.append((req, result, key))
                return
            return req.fulfill(json=result)
        if url.path.startswith("/api/"):
            reply = session(url.path)
            if url.path == "/api/projects":
                reply = [{"name": "临时仓库", "path": data["origin"]["path"], "id": proj, "archived": False}]
            if url.path == "/api/sessions":
                reply = records
            if url.path in (f"/api/sessions/{a}", f"/api/sessions/{b}"):
                reply = next(rec for rec in records if rec["id"] == int(url.path.split("/")[-1]))
            if re.fullmatch(r"/api/turns/sessions/\d+", url.path):
                reply = [dict(row, has_write_records=False) for row in reply]
            return req.fulfill(json=reply)
        file = (dist / unquote(url.path.lstrip("/"))).resolve()
        if not file.is_relative_to(dist) or not file.is_file():
            return req.abort()
        return req.fulfill(path=file)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1560, "height": 920}, service_workers="block")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda err: errors.append(str(err)[:180]))
        page.set_default_timeout(10000)
        pane = page.locator(".app-pane-right:not(.collapsed)")
        visible = pane.locator('.rp-content > [role=tabpanel][data-panel-key=git]:not([aria-hidden=true])')
        names = visible.locator(".gp-name")

        def switch(letter):
            page.locator(".sb-session-title").filter(has_text="示例 " + letter).click()
            sid = a if letter == "A" else b
            page.locator(".chat-panel .message-flow:not(.is-positioning)").get_by_text(
                f"摘要 {sid:02} 轮次 50", exact=False).first.wait_for()
            toggle = page.locator(".wc-slot-panel button").first
            if toggle.get_attribute("aria-expanded") != "true":
                toggle.click()
            pane.wait_for()
            if not visible.count():
                pane.locator(".rp-head .rp-anchor > button.rp-hbtn").last.click()
                page.locator('.rp-menu-add [data-panel-key="git"]').click()
            visible.wait_for()

        def check(title, fresh=False):
            expected = ["b.txt", "b-only.md"] + (["refresh.txt", "new-note.md"] if fresh else [])
            for item in expected:
                names.filter(has_text=item).first.wait_for()
            listed = sorted(set(names.all_inner_texts()))
            assert sorted(expected) == listed, (title, listed)
            assert "qa-b" in visible.inner_text()
            assert "qa-a" not in visible.inner_text()
            card = page.locator(".chat-panel")
            card.get_by_text("qa-b", exact=True).first.wait_for()
            if fresh:
                card.get_by_text("+4", exact=True).first.wait_for()
                card.get_by_text("-2", exact=True).first.wait_for()
            assert not re.search(r"\bqa-a\b", card.inner_text())
            checks.append({"step": title, "files": listed})
            print(checks[-1], flush=True)

        try:
            page.goto("https://local.ui/index.html", timeout=90000)
            page.locator(".wb-shell").wait_for(timeout=30000)
            switch("A")
            for _ in range(40):
                if len({p[-1] for p in pending}) == 2:
                    break
                page.wait_for_timeout(100)
            assert {p[-1] for p in pending} == {"status", "diff-stat"}, events
            switch("B")
            check("B 独立读取")
            for request, result, _ in pending:
                request.fulfill(json=result)
            delayed = len(pending)
            pending.clear()
            page.wait_for_timeout(350)
            check("A 迟到后 B 内容不变")
            (wt / "refresh.txt").write_text("outside editor changed B\n", encoding="utf8")
            with (wt / "notes/new-note.md").open("x", encoding="utf8") as f:
                f.write("meaningful draft\n")
            visible.get_by_role("button", name="刷新状态").click()
            check("显式刷新外部变更", True)
            for _ in range(20):
                forced = {r["api"] for r in events if r["tree"] == "b" and r["mode"] == "refresh"}
                if {"status", "diff-stat", "repos", "stashes"} <= forced:
                    break
                page.wait_for_timeout(100)
            assert {"status", "diff-stat", "repos", "stashes"} <= forced, events
            assert (wt / "notes/new-note.md").read_text(encoding="utf8") == "meaningful draft\n"
            assert (wt / "notes/b-only.md").read_bytes() == original_note
            assert not errors, errors
            report = {"endpoint": "isolated Rust sidecar", "delayed": delayed, "checks": checks,
                      "requests": events, "errors": errors}
            (out / "linked.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf8")
            print("两工作树联调通过，刷新接口", sorted(forced))
        except BaseException:
            print("联调失败", events, errors, flush=True)
            print("面板", pane.first.inner_text(timeout=800)[:320] if pane.count() else "未展开", flush=True)
            page.screenshot(path=str(out / "linked-failure.png"))
            raise
        finally:
            browser.close()


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--exe", type=Path, required=True)
    args = parser.parse_args()
    with serving(args.exe.resolve(strict=True)) as fixture:
        with httpx.Client(base_url=fixture["url"], timeout=18, trust_env=False) as client:
            run(args.dist.resolve(), args.out.resolve(), fixture, client)
