"""合成创建回执，验证输入不会送到错误的项目、会话、模型或子会话。无外部请求。"""
from pathlib import Path
from urllib.parse import unquote, urlsplit
from playwright.sync_api import sync_playwright
import hashlib
import json
import re
import runpy
import sys

if not __debug__:
    raise RuntimeError("需要开启断言")
dist=Path(sys.argv[1]).resolve(strict=True)
target=Path(sys.argv[2])
target.mkdir(parents=True,exist_ok=False)
manifest=json.loads((dist.parent/"native-graph.json").read_text(encoding="utf8"))
assert manifest["kind"]=="desktop-vue" and not manifest["react"]
for row in manifest["chunks"]:
    assert hashlib.sha256((dist/row["file"]).read_bytes()).hexdigest()==row["sha"]
base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
base["catalog"][30]=base["history"](30)

before="--before" in sys.argv
base["catalog"][31]=base["history"](31)
def check(browser,kind,wrong):
    errors=[];turns=[];sessions=[];delayed=[]
    record={**base["sessions"][-1],"id":31,"model_id":1,"title":"新任务",**wrong}
    page=browser.new_page(viewport={"width":1290,"height":770},service_workers="block",reduced_motion="reduce")
    def route(r):
        u=urlsplit(r.request.url)
        req=r.request
        if u.hostname=="local.ui":
            if req.method=="POST" and u.path=="/api/sessions":
                sessions.append(req.post_data_json)
                if kind.startswith('late-'):return delayed.append(r)
                return r.fulfill(json=record)
            if req.method=="POST" and u.path=="/api/turns":
                turns.append(req.post_data_json)
                return r.fulfill(json={"session_id":record["id"],"id":31051,"status":"running"})
            if req.method=="GET":
                if u.path=="/api/models":
                    return r.fulfill(json=[{"id":i,"name":f"local-{i}","provider":"test",
                        "provider_active":True,"is_active":True,"context_window":8192} for i in (1,2)])
                if u.path.startswith("/api/"):
                    return r.fulfill(json=base["fixture"](u.path))
                f=(dist/unquote(u.path.lstrip("/"))).resolve()
                if f.is_relative_to(dist) and f.is_file():return r.fulfill(path=f)
        errors.append([req.method,u.path])
        return r.abort()
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),lambda _:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:160]))
    page.set_default_timeout(7000)
    page.goto("https://local.ui/index.html")
    page.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.wait_for()
    draft=page.locator(".native-composer textarea").first
    message="不要发送至其他会话"
    draft.fill(message)
    with page.expect_request(re.compile("/api/sessions$")):
        page.locator(".native-composer .composer-send").first.click()
    if kind.startswith("late-"):
        page.wait_for_timeout(120)
        assert len(delayed)==1
        if kind=="late-switch":
            page.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.click()
            page.locator("[data-route=chat] .native-composer textarea").wait_for()
            page.keyboard.press("Control+n")
        else:
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            page.locator("[data-active-setting=general] .ui-page-title").wait_for()
            page.locator(".wb-nav-cluster [aria-label=退出设置]").first.click()
        page.locator("[data-route=home] .native-composer textarea").wait_for()
        assert draft.input_value()==message
        delayed[0].fulfill(json=record)
    page.wait_for_timeout(360)
    actual=draft.input_value()
    outcome=dict(kind=kind,creates=len(sessions),writes=len(turns),retained=actual==message,chat=page.locator(".message-flow").count(),errors=errors)
    assert len(sessions)==1 and sessions[0].get("model_id")==1 and sessions[0].get("project_id")==1 and not errors,(sessions,outcome)
    if kind=="allowed":
        assert len(turns)==1 and turns[0]["session_id"]==31 and turns[0]["model_id"]==1 and turns[0]["content"]==message and not actual,outcome
    elif not before:assert not turns and outcome["retained"] and not outcome["chat"],outcome
    page.close()
    return outcome

cases={"allowed":{},"cross-project":{"project_id":71},"missing-project":{"project_id":None},
       "different-model":{"model_id":2},"subtask":{"side_parent_id":1},
       "archived":{"status":"archived"},"reused-id":{"id":30},"fork":{"fork_parent_id":2},
       "side":{"side_kind":"side"},"running":{"has_running":True},"model-missing":{"model_id":None},
       "changed-mode":{"permission_mode":"plan"},"elevated":{"approval_mode":"full"},
       "late-switch":{},"late-settings":{}}
with sync_playwright() as pw:
    browser=pw.chromium.launch(headless=True)
    try:rows=[check(browser,k,v) for k,v in cases.items()]
    finally:browser.close()
(target/"result.json").write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding="utf8")
print("before" if before else "PASS",[(r["kind"],r["writes"],r["retained"]) for r in rows])
