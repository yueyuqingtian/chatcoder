"""设置微应用社区的两端回环验收；所有路由、字段和请求均限定为临时库的离线样例。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import os
import re
import runpy
import sys

HERE = Path(__file__).resolve().parent
pair = runpy.run_path(str(HERE.parent / "settings_live_pair.py"))
emit = pair["emit"]
CFG = "/api/settings/global"
LIST = "/api/community/blocklist"
seed = {"users":["usr_012345678900","usr_012345678901"], "apps":["demo.learn"]}
target = "sample/book-shelf"


def worker(side, exe):
    assert os.environ.get("CHATCODER_COMMUNITY_REPO") == ""
    with pair["database"](side, exe) as (start, _):
        with start() as api:
            emit({"ready": side})
            steps = ["set", "user", "app", "clear"] * 2
            for line in sys.stdin:
                name = json.loads(line)
                if name == "seed":
                    ack = api.put(LIST,json=seed).raise_for_status().json()
                    assert ack == seed
                    data = True
                elif name == "read":
                    cfg = api.get(CFG).raise_for_status().json()
                    data = {"community_repo": cfg["community_repo"]}
                elif name == "list":
                    data = api.get(LIST).raise_for_status().json()
                elif name in ("set","clear"):
                    assert steps.pop(0) == name
                    value = target if name=="set" else ""
                    body = {"community_repo":value}
                    cfg = api.put(CFG,json=body).raise_for_status().json()
                    assert cfg["community_repo"] == api.get(CFG).raise_for_status().json()["community_repo"] == value
                    data = body
                elif name in ("user","app"):
                    assert steps.pop(0) == name
                    kind = name + "s"
                    body = {kind:seed[kind][1:]}
                    data = api.put(LIST,json=body).raise_for_status().json()
                    assert data == api.get(LIST).raise_for_status().json()
                    assert data["users"] == seed["users"][1:] and data["apps"] == (seed["apps"] if name=="user" else [])
                else:
                    raise AssertionError("未约定的动作")
                emit([name,data])
            assert not steps
        with start() as reopened:
            assert reopened.get(LIST).raise_for_status().json() == {"users":seed["users"][1:], "apps":[]}
            assert reopened.get(CFG).raise_for_status().json()["community_repo"] == ""


def trial(browser, dist, side, classic, invoke):
    from playwright.sync_api import expect
    fixture=runpy.run_path(str(HERE / "community.browser.py"))
    assert invoke("seed") is True
    writes, reads, errors = [], [], []
    active=False
    page=browser.new_page(viewport={"width":1280,"height":760},service_workers="block")
    page.set_default_timeout(10000)

    def serve(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui":
            errors.append("external")
            return r.abort()
        if active and u.path in (CFG,LIST):
            if req.method=="GET":
                op = "read" if u.path==CFG else "list"
                reads.append(op)
            else:
                assert req.method=="PUT"
                actions=[("set",CFG,{"community_repo":target}),("user",LIST,{"users":seed["users"][1:]}),
                         ("app",LIST,{"apps":[]}),("clear",CFG,{"community_repo":""})]
                op,path,payload=actions[len(writes)]
                assert u.path==path and req.post_data_json==payload
                writes.append(op)
            return r.fulfill(json=invoke(op))
        if req.method!="GET":
            errors.append([req.method,u.path])
            return r.abort()
        if u.path=="/api/microapps":
            return r.fulfill(json={"root":"C:/synthetic","apps":[]})
        if u.path.startswith("/api/"):
            return r.fulfill(json=fixture["API"](u.path,False))
        path=(dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=path) if path.is_file() and path.is_relative_to(dist) else r.abort()

    page.route(re.compile(r"^https?://"),serve)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:140]))
    try:
        tabs=fixture["go"](page,classic)
        page.wait_for_timeout(310)
        active=True
        fixture["pick"](tabs,"微应用")
        area=page.locator(".mas").first
        repo=area.get_by_label("社区仓库地址",exact=True)
        expect(repo).to_be_enabled()
        expect(repo).to_have_value("")
        repo.fill(target)
        expect(area).to_contain_text("已保存")
        fixture["button"](area,"查看与解除").click()
        rows=area.locator(".mas-blocklist-row")
        expect(rows).to_have_count(3)
        rows.first.get_by_role("button").click()
        expect(rows).to_have_count(2)
        expect(rows.first).to_contain_text(seed["users"][1])
        rows.last.get_by_role("button").click()
        expect(rows).to_have_count(1)
        repo.fill("")
        fixture["until"](page,lambda:len(writes)==4)
        expect(area).to_contain_text("已保存")
        assert not errors and writes==["set","user","app","clear"]
        assert reads.count("list")==3 and reads.count("read")==1
        return dict(side=side,classic=classic,writes=writes,reads=reads,verifiedReadbacks=4,errors=errors)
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
                with pair["isolated"]("community", side, exe, args.sha256) as call:
                    for classic in (False, True):
                        report = trial(browser, dist, side, classic, call)
                        print(report, flush=True)
                        result["trials"].append(report)
                result.setdefault("serviceReopen", []).append(side)
            browser.close()
        (args.out / "result.json").write_text(json.dumps(result, indent=2), encoding="utf8")
