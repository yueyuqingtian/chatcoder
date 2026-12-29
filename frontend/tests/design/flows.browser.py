"""plan-20261216-letterpress：工作流阅读、选项及模板编辑器。只允许读取合成夹具。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json
import re
import runpy

from playwright.sync_api import sync_playwright

shared = runpy.run_path(str(Path(__file__).with_name("state.browser.py")))
api, audit, probe = (shared[k] for k in ("api","AUDIT","PROBE"))
viewports = [(1360,900),(860,780),(718,760),(640,710),(640,660)]
label = "采样和回归检查 · " + "ReviewWorkflow_" * 9 + "交付版.vue"
plan = {"title":"分步验收","flows":[
    {"key":"stage","title":"开发和审查","nodes":[
        {"key":"work","title":"完成代码","kind":"execute"},
        {"key":"review","title":"复核改动","kind":"review","inputs":["work"]},
    ]},
    {"key":"last","title":"整理交付材料","nodes":[{"key":"doc","title":"交接文档","kind":"execute"}]},
]}
templates = [
    {"key":"case","name":"周五复盘","source":"user","enabled":True,"description":"合并变更前进行人工复核。","plan":plan},
    {"key":"long","name":label,"source":"user","enabled":False,"description":"参考文件："+label,"plan":plan},
    {"key":"seed","name":"当前项目进展","source":"preset","enabled":True,"plan":plan},
]


def run(dist, out, baseline, dark):
    assert (dist/"index.html").is_file()
    out.mkdir(exist_ok=True,parents=True)
    errors, issues, rows = [], [], {}
    def route(req):
        u=urlsplit(req.request.url)
        if u.hostname!="local.ui" or req.request.method!="GET":
            errors.append(req.request.method+" "+u.path)
            return req.abort()
        if u.path.startswith("/api/"):
            if u.path=="/api/settings/global":
                return req.fulfill(json={"workflow_enabled":True,"workflow_max_concurrent_global":4,
                    "workflow_max_concurrent_per_session":2,"workflow_token_budget_per_run":120000,
                    "workflow_hot_files":"src/main.ts\nCHANGELOG.md"})
            if u.path=="/api/workflows/pool":
                return req.fulfill(json={"global":{"in_use":2,"limit":4},"queued":1,"programs":{"running":2,"paused":0}})
            if u.path=="/api/workflows/templates":
                return req.fulfill(json=templates)
            return req.fulfill(json=api(u.path,False))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1360,"height":900},service_workers="block",
                              color_scheme="dark" if dark else "light",reduced_motion="reduce" if dark else "no-preference")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:120]))
        if dark:
            page.add_init_script("""localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18}))""")
        page.goto("http://local.ui/index.html",wait_until="load",timeout=90000)
        page.get_by_role("button",name="连接模型",exact=True).click()
        page.locator('.wb-settings [data-page="workflows"]').click()
        root=page.locator(".wb-flow-settings")
        root.locator('[data-template="case"]').wait_for()
        root.get_by_text("2 / 4",exact=True).wait_for()
        modal=page.locator(".wb-flow-editor")
        submit=modal.get_by_role("button",name="保存",exact=True)

        def inspect(key, parent, target, width, height):
            name=f"{key}-{width}-{height}"
            page.set_viewport_size({"width":width,"height":height})
            page.wait_for_timeout(140)
            page.mouse.move(2,2)
            page.evaluate("document.activeElement?.blur()")
            target.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
            page.wait_for_timeout(180)
            row=parent.evaluate(audit)
            rows[name]=row
            row["idle"]=target.evaluate(probe)
            target.hover(timeout=5000)
            page.wait_for_timeout(220)
            row["over"]=target.evaluate(probe)
            page.mouse.move(2,2)
            page.keyboard.press("Tab")
            target.focus()
            page.wait_for_timeout(175)
            row["focused"]=target.evaluate(probe)
            if row["root"]>1 or row["clipped"]:
                issues.append((name,"overflow",row["root"],row["clipped"][:2]))
            if not row["over"]["hover"] or not row["focused"]["focus"] or not row["focused"]["hit"]:
                issues.append((name,"focus"))
            if any(row[k]["geometry"]!=row["idle"]["geometry"] for k in ("focused","over")):
                issues.append((name,"motion"))
            if min(row[state]["contrast"] for state in ("idle","over","focused"))<4.5:
                issues.append((name,"contrast"))
            if key.startswith("editor"):
                row["save"]=submit.evaluate(probe)
                row["box"]=parent.bounding_box()
                if not row["save"]["inWindow"] or not row["save"]["hit"] or row["box"]["y"]<0:
                    issues.append((name,"hidden-actions",row["box"]))
                if row["box"]["y"]+row["box"]["height"]>height+1:
                    issues.append((name,"outside",row["box"]))
            page.screenshot(path=str(out/(name+".png")))
            (out/"flows.json").write_text(json.dumps(dict(rows=rows,errors=errors,issues=issues),
                ensure_ascii=False,indent=2),encoding="utf8")

        for width,height in viewports:
            inspect("overview",root,root.locator('[aria-label="启用工作流"]').first,width,height)
            inspect("choice",root,root.locator('.flow-tabs button[aria-pressed="true"]').last,width,height)
            inspect("templates",root,root.locator('[data-template="case"] button').first,width,height)
        root.locator('[data-template="case"]').get_by_text("编辑",exact=True).click()
        field=modal.get_by_label("模板名称",exact=True)
        field.wait_for()
        field.fill(label)
        for width,height in viewports:
            inspect("editor",modal,modal.locator("nav .flow-select").first,width,height)
            inspect("editor-bottom",modal,modal.get_by_role("button",name="删除步骤",exact=True),width,height)
            assert field.input_value()==label
        submit.focus()
        page.keyboard.press("Shift+Tab")
        assert modal.get_by_role("button",name="取消",exact=True).evaluate("e=>document.activeElement===e")
        page.keyboard.press("Tab")
        assert submit.evaluate("e=>document.activeElement===e")
        browser.close()
    print("画面",len(rows),"受限",issues[:5],"脚本错误",errors[:4])
    assert not errors,errors
    if not baseline:
        assert not issues,issues[:6]


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--baseline",action="store_true")
    parser.add_argument("--dark",action="store_true")
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve(),args.baseline,args.dark)
