"""协作角色：普通包新旧两壳 × 独立 Python/Rust API。只有临时空库的合成角色可写。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import urlsplit
import json
import re
import runpy
import sys

HERE = Path(__file__).resolve().parent
pair = runpy.run_path(str(HERE / "settings_live_pair.py"))
emit = pair["emit"]
ROLES = "/api/collaboration/roles"
created = dict(name="文稿质检示例", description="书名核对", responsibilities="核对章节编号",
               system_prompt="只标记错位章节", color="purple", can_plan=True)
edited = dict(created, name="文稿终校示例", responsibilities="复核全书", system_prompt="核对版本与页码", can_plan=False)


def checked(data, expected):
    assert all(type(data[k]) is type(v) and data[k] == v for k, v in expected.items())
    assert type(data["id"]) is int and data["id"] > 0 and data["is_builtin"] is False
    assert re.fullmatch("[a-z][a-z0-9_-]+", data["key"])


def worker(side, exe):
    """入口、端口、数据库及写入体固定在临时工作区和代码内；浏览器不能指定后端目标。"""
    with pair["database"](side, exe) as (start, anchor):
        with start() as api:
            emit({"ready": side})
            steps = ["GET", "POST", "GET", "PATCH", "GET", "DELETE", "GET"] * 2
            live = None
            for line in sys.stdin:
                method = json.loads(line)
                assert method == steps.pop(0)
                if method == "GET":
                    data = api.get(ROLES).raise_for_status().json()
                    builtins = [x for x in data if x["is_builtin"]]
                    other = [x for x in data if not x["is_builtin"]]
                    assert builtins and (other == [] if live is None else other == [live])
                elif method == "POST":
                    assert live is None
                    data = api.post(ROLES, json=created).raise_for_status().json()
                    checked(data, created)
                    live = data
                elif method == "PATCH":
                    data = api.patch(ROLES + "/" + live["key"], json=edited).raise_for_status().json()
                    checked(data, edited)
                    assert (live["id"], live["key"]) == (data["id"], data["key"])
                    live = data
                else:
                    assert method == "DELETE" and live and not live["is_builtin"]
                    data = api.delete(ROLES + "/" + live["key"]).raise_for_status().json()
                    assert data is True
                    live = None
                emit([method, data])
        assert not steps
        assert anchor.execute("SELECT count(*) FROM collaboration_roles WHERE is_builtin=0").fetchone() == (0,)
        assert anchor.execute("SELECT count(*) FROM collaboration_roles WHERE is_builtin=1").fetchone() == (len(builtins),)
        with start() as reopened:
            rows = reopened.get(ROLES).raise_for_status().json()
            assert all(row["is_builtin"] for row in rows)
            assert [(r["id"], r["key"]) for r in rows] == [(r["id"], r["key"]) for r in builtins]


def trial(browser, dist, side, legacy, invoke):
    from playwright.sync_api import expect
    fixture = runpy.run_path(str(HERE / "role-directory-guard.browser.py"))
    btn = fixture["btn"]
    page, errors, other = fixture["fixture"]["open_room"](browser, dist, [], sync_mode=False,
                                                         workspace=False, legacy=legacy)
    calls, initial_keys = [], set()
    row = None

    def serve(route):
        nonlocal row
        path, method = urlsplit(route.request.url).path, route.request.method
        if method in ("GET", "POST"):
            assert path == ROLES
        else:
            assert row and path == ROLES + "/" + row["key"] and method in ("PATCH", "DELETE")
        if method in ("POST", "PATCH"):
            body = route.request.post_data_json
            assert body == (created if method == "POST" else edited)
            assert type(body["can_plan"]) is bool
        else:
            assert not route.request.post_data
        data = invoke(method)
        if method in ("PATCH", "POST"):
            row = data
        if method == "GET":
            keys = {r["key"] for r in data if r["is_builtin"]}
            if not initial_keys:
                initial_keys.update(keys)
            assert keys == initial_keys
        calls.append(method)
        return route.fulfill(json=data)

    page.route(fixture["roles_url"], serve)
    try:
        fixture["open_settings"](page, legacy)
        page.get_by_text("角色分工", exact=True).first.click()
        grid = page.locator(".co-roles-grid")
        grid.wait_for()
        assert grid.locator('[aria-label^="删除角色"]').count() == 0
        btn(page, "新增自定义角色").click()
        form = page.locator(".co-login-form")
        form.wait_for()
        fields = [form.locator("input").nth(i) for i in range(2)] + [form.locator("textarea").nth(i) for i in range(2)]
        for item, key in zip(fields, ["name", "description", "responsibilities", "system_prompt"]):
            item.fill(created[key])
        btn(form, "丁香紫").click()
        form.get_by_role("switch").click()
        fixture["several"](btn(page, "创建角色"))
        expect(form).to_have_count(0)
        fixture["until"](page, lambda: len(calls) >= 3)
        btn(grid, "编辑角色 " + created["name"]).click()
        for item, key in zip(fields, ["name", "description", "responsibilities", "system_prompt"]):
            expect(item).to_have_value(created[key])
            item.fill(edited[key])
        form.get_by_role("switch").click()
        fixture["several"](btn(page, "保存修改"))
        expect(form).to_have_count(0)
        fixture["until"](page, lambda: len(calls) >= 5)
        remove = btn(grid, "删除角色 " + edited["name"])
        remove.click()
        fixture["several"](btn(page, "确认删除"))
        expect(remove).to_have_count(0)
        fixture["until"](page, lambda: len(calls) >= 7)
        assert calls == ["GET", "POST", "GET", "PATCH", "GET", "DELETE", "GET"], calls
        assert not errors and all(r["method"] == "GET" for r in other), errors
        return dict(side=side, classic=legacy, calls=calls, builtinCount=len(initial_keys),
                    sortedBuiltinHash=sha256(json.dumps(sorted(initial_keys)).encode()).hexdigest(),
                    checkedFields=sorted(created), errors=errors)
    finally:
        page.close()


if __name__ == "__main__":
    p = ArgumentParser()
    p.add_argument("dist", type=Path, nargs="?")
    p.add_argument("out", type=Path, nargs="?")
    p.add_argument("--worker", choices=("python", "rust"))
    p.add_argument("--exe", type=Path, required=True)
    p.add_argument("--sha256", required=True)
    args = p.parse_args()
    exe = args.exe.resolve(strict=True)
    assert exe.name == "chatcoder-server-rs.exe" and sha256(exe.read_bytes()).hexdigest() == args.sha256.lower()
    if args.worker:
        worker(args.worker, exe)
    else:
        from playwright.sync_api import sync_playwright
        dist = args.dist.resolve(strict=True)
        assert not (dist / "performance.html").exists()
        args.out.mkdir(parents=True)
        result = dict(ordinary=sha256((dist / "index.html").read_bytes()).hexdigest(), rust=args.sha256, trials=[])
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            for side in ("python", "rust"):
                with pair["isolated"]("roles", side, exe, args.sha256) as call:
                    for classic in (False, True):
                        report = trial(browser, dist, side, classic, call)
                        print(report, flush=True)
                        result["trials"].append(report)
                result.setdefault("serviceReopen", []).append(side)
            browser.close()
        assert len({r["sortedBuiltinHash"] for r in result["trials"]}) == 1
        (args.out / "result.json").write_text(json.dumps(result, indent=2), encoding="utf8")
