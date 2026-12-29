"""成员/解释模型：两种真实本机 API、普通前端。仅临时库，绝不发起推理、登录或真实账号查询。"""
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
model_name = "书库排版样例"
globals_url = "/api/settings/global"
setting = "approval_explain_model_id"
depth = "approval_explain_reasoning_effort"


def worker(side, exe):
    with pair["database"](side, exe) as (start, _):
        with start() as api:
            model = api.post("/api/models", json={
                "name": model_name, "reasoning_efforts": ["low", "medium"], "api_format": "ta3",
            }).raise_for_status().json()
            member = api.post("/api/subagents", json={
                "name": "内页编校样例", "execution_mode": "readonly", "is_active": True,
            }).raise_for_status().json()
            mid, uid, revision = model["id"], member["id"], member["revision"]
            assert mid > 0 and uid > 0 and model["is_active"] and member["model_id"] is None
            url = "/api/subagents/" + str(uid)
            emit({"ready": side})
            writes = []
            for line in sys.stdin:
                task = json.loads(line)
                if task == "meta":
                    data = {"model": mid, "member": uid, "revision": revision}
                elif task == "models":
                    data = [r for r in api.get("/api/models").raise_for_status().json() if r["id"] == mid]
                    assert len(data) == 1 and data[0]["name"] == model_name
                elif task == "members":
                    data = [r for r in api.get("/api/subagents").raise_for_status().json() if r["id"] == uid]
                    assert len(data) == 1
                elif task == "member":
                    data = api.get(url).raise_for_status().json()
                    assert data["id"] == uid
                elif task in ("member-set", "member-clear"):
                    value = mid if task == "member-set" else None
                    data = api.patch(url, json={"model_id": value, "reasoning_effort": None,
                                               "revision": revision}).raise_for_status().json()
                    assert data["id"] == uid and data["revision"] == revision + 1
                    revision = data["revision"]
                    fresh = api.get(url).raise_for_status().json()
                    for row in (data, fresh):
                        assert row["model_id"] == value and row["reasoning_effort"] is None
                    writes.append(task)
                elif task == "global":
                    cfg = api.get(globals_url).raise_for_status().json()
                    data = {k: cfg[k] for k in (setting, depth, "max_concurrent_subagents")}
                elif task in ("policy-set", "policy-clear"):
                    value = mid if task == "policy-set" else None
                    cfg = api.put(globals_url, json={setting: value, depth: None}).raise_for_status().json()
                    after = api.get(globals_url).raise_for_status().json()
                    for state in (cfg, after):
                        assert state[setting] in ((mid,) if value else (0, None))
                        assert state[depth] in ("", None)
                    data = {k: cfg[k] for k in (setting, depth)}
                    writes.append(task)
                else:
                    raise AssertionError("测试分支未列入白名单")
                emit([task, data])
            assert writes == ["member-set", "member-clear", "policy-set", "policy-clear"], writes


def trial(browser, dist, side, tab, invoke):
    from playwright.sync_api import expect
    helper = runpy.run_path(str(HERE / "role-directory-guard.browser.py"))
    btn = helper["btn"]
    crew = tab == "subagents"
    page, errors, other = helper["fixture"]["open_room"](browser, dist, [], sync_mode=False, workspace=False)
    ids = invoke("meta")
    uid = ids["member"]
    detail = "/api/subagents/" + str(uid)
    reads, writes = [], []

    def serve(route):
        req = route.request
        path = urlsplit(req.url).path
        if req.method == "GET":
            if path in ("/api/exec-policy", "/api/exec-policy/tools", "/api/permission-profiles"):
                return route.fulfill(json=[])
            op = {globals_url: "global", "/api/subagents": "members", detail: "member", "/api/models": "models"}[path]
            reads.append(op)
        else:
            assert len(writes) in (0, 1)
            value = None if writes else ids["model"]
            if crew:
                assert (req.method, path) == ("PATCH", detail)
                assert req.post_data_json == {"model_id": value, "reasoning_effort": None,
                                              "revision": ids["revision"] + len(writes)}
                op = "member-clear" if writes else "member-set"
            else:
                assert (req.method, path) == ("PUT", globals_url)
                assert req.post_data_json == {setting: value, depth: None}
                op = "policy-clear" if writes else "policy-set"
            writes.append(op)
        return route.fulfill(json=invoke(op))

    try:
        btn(page, "连接模型").click()
        nav = page.locator(".wb-settings")
        nav.wait_for()
        page.wait_for_timeout(280)
        page.route(re.compile(r"^http://local\.ui/api/(?:models|settings/global|subagents(?:/\d+)?|exec-policy(?:/tools)?|permission-profiles)(?:\?.*)?$"), serve)
        nav.locator('button[data-page="' + tab + '"]').click()
        if not crew:
            btn(page.locator(".wb-policy"), "审批解释").click()
        root = page.locator(".wb-team" if crew else ".wb-policy")
        trigger = root.locator(".wb-team-picker button" if crew else ".wb-policy-picker button").first
        inherit = "跟随主代理" if crew else "跟随会话模型（默认）"
        expect(trigger).to_have_attribute("aria-label", inherit)
        trigger.click()
        modal = page.locator(".wb-settings-model-dialog")
        entry = modal.locator(".wb-mp-options [role=option]").filter(has_text=model_name)
        entry.click()
        expect(modal).to_have_count(0)
        helper["until"](page, lambda: len(writes) == 1)
        expect(trigger).to_have_attribute("aria-label", re.compile(model_name))
        page.wait_for_timeout(260)
        expect(root.get_by_role("alert")).to_have_count(0)
        trigger.click()
        btn(modal, inherit).click()
        expect(modal).to_have_count(0)
        helper["until"](page, lambda: len(writes) == 2)
        page.wait_for_timeout(300)
        expect(root.get_by_role("alert")).to_have_count(0)
        expect(trigger).to_have_attribute("aria-label", inherit)
        assert reads.count("models") == 1 and not errors and all(c["method"] == "GET" for c in other)
        return dict(side=side, tab=tab, reads=reads, writes=writes, verifiedReadbacks=2, errors=errors)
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
                with pair["isolated"]("models", side, exe, args.sha256) as call:
                    for tab in ("subagents", "policy"):
                        report = trial(browser, dist, side, tab, call)
                        result["trials"].append(report)
                        print(report, flush=True)
            browser.close()
        (args.out / "result.json").write_text(json.dumps(result, indent=2), encoding="utf8")
