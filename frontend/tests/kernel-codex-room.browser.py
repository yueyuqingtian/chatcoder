"""plan-20261217-kernel。合成 CLI + 独立桌面 Rust + 当前工作台，拒绝外部连接。"""
from argparse import ArgumentParser
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from urllib.parse import urlsplit,unquote
import json,re,runpy,secrets,sqlite3
from playwright.sync_api import sync_playwright,expect

root=Path(__file__).resolve().parents[2]
shared=runpy.run_path(str(root/"tools"/"bench-desktop-accounts.py"))
service=shared["service"]


def exercise(dist,exe,out):
    cli=shared["fixture"](out)
    profile=out/"profile"
    project=out/"project"
    project.mkdir()
    profile.mkdir()
    key="synthetic-"+secrets.token_hex(24)
    endpoint={}
    checks=[]
    audit=dict(checks=checks,secrets_to_check=(key,"synthetic-hidden-value"),endpoint=endpoint,
        extra_env=dict(CHATCODER_CODEX_EXE=str(cli),CHATCODER_CODEX_SHA256=sha256(cli.read_bytes()).hexdigest()))
    with service(profile,exe,True,**audit) as req:
        shared["result"](req,req("POST",shared["start"],dict(provider="codex",method="device",label="备用")))
    db=profile/"chatcoder.sqlite3"
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'离线项目',?,0,0,0,0)",[str(project)])
    report=dict(source=json.loads((dist.parent/"native-graph.json").read_text(encoding="utf8"))["sourceSha256"],
                server=sha256(exe.read_bytes()).hexdigest(),writes=[],blocked=[],errors=[],widths=[],passed=False)
    with service(profile,exe,False,**audit) as req,sync_playwright() as pw:
        cap=req("GET","health")["desktop_capabilities"]
        assert cap["codex_accounts"] and cap["key_storage"]
        port=endpoint["port"]
        host=f"127.0.0.1:{port}"
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block")
        page.set_default_timeout(12000)
        def route(r):
            u=urlsplit(r.request.url)
            method=r.request.method
            if u.netloc==host and u.path.startswith("/api/"):
                if method=="GET" or method=="POST" and re.fullmatch(r"/api/collaboration/(accounts/login/start|rooms(/1/(send|switch-resume))?)",u.path):
                    if method!="GET":report["writes"].append(u.path)
                    headers={**r.request.headers,"origin":"chatcoder-ui://workspace","x-chatcoder-desktop":endpoint["token"]}
                    # 浏览器会按页面地址重写 POST 的 Origin，改用测试桥原样转送本机 HTTP 回执。
                    return r.fulfill(response=r.fetch(headers=headers,max_redirects=0))
            elif u.netloc==host and method=="GET":
                file=(dist/unquote(u.path[1:])).resolve()
                if file.is_relative_to(dist) and file.is_file():
                    return r.fulfill(path=file)
            report["blocked"].append([method,u.path])
            r.abort()
        page.route(re.compile("^https?://"),route)
        page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:report["errors"].append(str(e)[:150]))
        page.on("response",lambda r:report["errors"].append([urlsplit(r.url).path,r.status]) if r.status>=400 else None)
        page.add_init_script("""window.chatcoderAPI={
          getBackendPort:async()=>%d,
          getNativeCapabilities:async()=>({isolated:true,checkModels:true,keyStorage:true,codexAccounts:true,protocols:[],git:false,textUploads:false}),
          onMicroAppRequest:()=>()=>{},microappHostReply:()=>{},microappHostPush:()=>{}
        }"""%port)
        def button(el,name):
            return el.get_by_role("button",name=name,exact=True)
        try:
            page.goto(f"http://{host}/index.html",timeout=45000)
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            page.locator('.wb-settings button[data-page="collaboration"]').click()
            panel=page.locator(".wb-collaboration")
            button(panel,"账号额度").click()
            button(panel,"添加账号").click()
            dialog=page.locator(".n-modal")
            dialog.get_by_text("API Key",exact=True).first.click()
            dialog.locator('input[type="password"][aria-label="API Key"]').fill(key)
            dialog.get_by_label("账号备注",exact=True).fill("主账号")
            dialog.get_by_text("添加后切换到此账号",exact=True).click()
            button(dialog,"开始登录").click()
            expect(panel.get_by_role("article",name="主账号")).to_contain_text("当前使用",timeout=15000)
            assert key not in page.locator("body").inner_text()
            page.keyboard.press("Escape")
            button(page,"切换工作模式").click()
            page.get_by_role("menuitemradio",name=re.compile("^协作")).click()
            view=page.locator('[data-plugin="rooms"]')
            button(view,"新建协作").click()
            button(view,"重新扫描").click()
            label=view.get_by_text("Codex",exact=True)
            expect(label.locator("..")).to_be_visible()
            expect(view.locator(".n-checkbox").filter(has_text="Codex")).not_to_have_class(re.compile("disabled"))
            label.click()
            if view.get_by_text("项目",exact=True).count()>1:
                view.locator(".n-select").first.click()
                page.locator(".n-base-select-option").filter(has_text="离线项目").first.click()
            button(view,"创建协作").click()
            draft=view.get_by_label("协作任务")
            draft.fill("第一条任务")
            button(view,"发送").click()
            expect(view.locator(".desk-answer").first).to_have_text("新建key",timeout=16000)
            draft.fill("尚未发送的草稿")
            for width in [1390,640,390,320]:
                page.set_viewport_size(dict(width=width,height=760))
                button(view,"切换账号并续接").click()
                expect(dialog.get_by_label("续接内容")).to_have_value(re.compile("第一条任务"))
                page.wait_for_timeout(260)
                assert dialog.evaluate("e=>e.scrollWidth<=e.clientWidth+1 && e.getBoundingClientRect().right<=innerWidth+1")
                page.screenshot(path=str(out/f"resume-{width}.png"))
                page.keyboard.press("Escape")
                expect(dialog).to_have_count(0)
                expect(draft).to_have_value("尚未发送的草稿")
                report["widths"].append(width)
            assert not any(p.endswith("switch-resume") for p in report["writes"])
            page.set_viewport_size(dict(width=1390,height=870))
            button(view,"切换账号并续接").click()
            dialog.locator(".n-select").click()
            page.locator(".n-base-select-option").filter(has_text="备用").click()
            dialog.get_by_text("恢复原线程",exact=True).click()
            dialog.get_by_label("续接内容").fill("按原线程继续")
            button(dialog,"切换并发送").click()
            expect(view.locator(".desk-answer").last).to_have_text("续接device",timeout=16000)
            expect(draft).to_have_value("尚未发送的草稿")
            saved=req("GET","collaboration/rooms/1")["rounds"]
            assert len(saved)==2 and saved[-1]["jobs"][0]["continued"] and saved[-1]["prompt"]=="按原线程继续"
            assert req("GET",shared["base"]+"?snapshot=1")[0]["label"]=="备用"
            assert len(report["writes"])==4 and not report["errors"] and not report["blocked"],report
            report["passed"]=True
        except Exception:
            page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            browser.close()
            (out/"report.json").write_text(json.dumps(report,indent=2,ensure_ascii=False),encoding="utf8")
            print(report)


if __name__=="__main__":
    parser=ArgumentParser()
    for name in ("dist","exe","out"):
        parser.add_argument(name,type=Path)
    args=parser.parse_args()
    if not __debug__:
        parser.error("必须启用断言")
    exercise(args.dist.resolve(strict=True),args.exe.resolve(strict=True),args.out.resolve())
