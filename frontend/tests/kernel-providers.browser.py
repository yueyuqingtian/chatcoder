"""plan-20261217-kernel。浏览器与独立 Rust 真实读写。仅准许本机登记和授权，禁止访问外站。"""
from argparse import ArgumentParser
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from urllib.parse import urlsplit, unquote
import json, re, runpy, secrets
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[2]
service = runpy.run_path(str(root/"tools"/"bench-key-vault.py"))["service"]


def exercise(dist, exe, out):
    profile = out/"profile"
    profile.mkdir(parents=True)
    key = "synthetic-"+secrets.token_hex(20)
    endpoint = {}
    checks = []
    report = dict(source=json.loads((dist.parent/"native-graph.json").read_text(encoding="utf8"))["sourceSha256"],
                  server=sha256(exe.read_bytes()).hexdigest(), writes=[], blocked=[], errors=[], widths=[], passed=False)
    env=dict(CHATCODER_ANTIGRAVITY_CLIENT_ID="test.apps.googleusercontent.com",CHATCODER_ANTIGRAVITY_CLIENT_SECRET="synthetic-client")
    env.update(CHATCODER_TRAE_CLIENT_ID="test-client",CHATCODER_TRAE_APP_ID="test-app")
    with service(profile, exe, True, checks=checks, secrets_to_check=(key,), endpoint=endpoint,extra_env=env) as req, sync_playwright() as pw:
        assert req("GET","health")["desktop_capabilities"]["key_storage"]
        assert req("GET","health")["desktop_capabilities"]["antigravity_accounts"]
        assert req("GET","health")["desktop_capabilities"]["trae_accounts"]
        provider = req("POST","providers",dict(name="合成供应商",api_format="openai",base_url="https://byok.invalid/v1"))
        pid = provider["id"]
        model = req("POST","models",dict(provider_id=pid,api_format="openai",name="example",is_active=True))
        def authorized():
            row = next(m for m in req("GET","models?desktop=1") if m["id"] == model["id"])
            return row["desktop_compatible"] and row["provider_authorized"]
        host = f"127.0.0.1:{endpoint['port']}"
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport=dict(width=1360,height=870), service_workers="block")
        page.set_default_timeout(8000)
        def route(r):
            u = urlsplit(r.request.url)
            method = r.request.method
            if u.netloc == host and u.path.startswith("/api/"):
                if (method == "GET" or method == "POST" and (u.path in ("/api/providers",f"/api/providers/{pid}/credentials")
                    or re.fullmatch(r"/api/providers/\d+/(ta3|antigravity|trae)/login/(start|cancel)",u.path))
                        or method == "PATCH" and re.fullmatch(r"/api/credentials/\d+",u.path)):
                    if method != "GET":
                        report["writes"].append(u.path)
                    headers = {**r.request.headers,"origin":"chatcoder-ui://workspace","x-chatcoder-desktop":endpoint["token"]}
                    result = r.fetch(headers=headers,max_redirects=0)
                    assert key.encode() not in result.body()
                    return r.fulfill(response=result)
            elif u.netloc == host and method == "GET":
                file = (dist/unquote(u.path[1:])).resolve()
                if file.is_relative_to(dist) and file.is_file():
                    return r.fulfill(path=file)
            report["blocked"].append([method,u.path])
            r.abort()
        page.route(re.compile("^https?://"),route)
        page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:report["errors"].append(str(e).replace(key,"***")[:120]))
        page.on("response",lambda r:report["errors"].append([urlsplit(r.url).path,r.status]) if r.status>=400 else None)
        page.add_init_script("""window.chatcoderAPI={
          getBackendPort:async()=>%d,
          getNativeCapabilities:async()=>({isolated:true,checkModels:true,keyStorage:true,traeAccounts:true,antigravityAccounts:true,protocols:[],git:false,textUploads:false}),
          onMicroAppRequest:()=>()=>{},microappHostReply:()=>{},microappHostPush:()=>{}
        }"""%endpoint["port"])
        def button(el,name):
            return el.get_by_role("button",name=name,exact=True)
        dialog = page.locator(".n-modal")
        def cancel(width, scene):
            page.set_viewport_size(dict(width=width,height=780))
            expect(dialog).to_be_visible()
            page.wait_for_timeout(320)
            assert dialog.evaluate("e=>e.scrollWidth<=e.clientWidth+1 && e.getBoundingClientRect().right<=innerWidth+1 && e.getBoundingClientRect().left>=-1"),width
            page.screenshot(path=str(out/f"{scene}-{width}.png"))
            page.keyboard.press("Escape")
            expect(dialog).to_have_count(0)
        try:
            page.goto(f"http://{host}/index.html",timeout=45000)
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            page.locator('.wb-settings button[data-page="models"]').click()
            box = page.locator(".credentials")
            button(box,"添加 Key").click()
            dialog.get_by_label("API Key",exact=True).fill(key)
            button(dialog,"保存").click()
            expect(box).to_contain_text("未授权发送")
            assert not authorized()
            for width in (1360,640,390,320):
                button(box,"授权发送").click()
                expect(dialog).to_contain_text("https://byok.invalid/v1")
                cancel(width,"byok")
            assert len(report["writes"]) == 1 and not authorized()
            button(box,"授权发送").click()
            button(dialog,"确认授权").click()
            expect(box).to_contain_text("已授权主对话")
            assert authorized()
            button(box,"撤销发送").click()
            expect(box).to_contain_text("未授权发送")
            assert not authorized() and key not in page.locator("body").inner_text()
            page.set_viewport_size(dict(width=1360,height=850))
            button(page,"添加供应商").first.click()
            dialog.get_by_label("供应商名称",exact=True).fill("合成 Kiro")
            dialog.locator(".n-select").first.click()
            page.locator(".n-base-select-option").filter(has_text="AWS Kiro").click()
            dialog.get_by_label("服务区域",exact=True).fill("bad.example")
            button(dialog,"保存").click()
            expect(dialog).to_contain_text("有效的 Kiro 区域")
            dialog.get_by_label("服务区域",exact=True).fill("us-east-1")
            button(dialog,"保存").click()
            expect(dialog).to_have_count(0)
            login = page.locator('[data-provider-format="kiro"]')
            expect(login).to_contain_text("待导入登录资料")
            def choose(region="us-east-1", expires="2099-03-01T00:00:00Z"):
                data = dict(region=region,accessToken=key,expiresAt=expires,refreshToken="never-send")
                login.locator('input[type="file"]').set_input_files(dict(name="test.json",mimeType="application/json",buffer=json.dumps(data).encode()))
            choose("eu-west-1")
            expect(login.get_by_role("alert")).to_contain_text("无法导入")
            choose(expires="2000-01-01T00:00:00Z")
            expect(login.get_by_role("alert")).to_contain_text("无法导入")
            for width in (1360,640,390,320):
                choose()
                expect(dialog).to_contain_text("us-east-1")
                assert key not in page.locator("body").inner_text()
                cancel(width,"kiro")
                report["widths"].append(width)
            record = next(p for p in req("GET","providers") if p["api_format"]=="kiro")
            path = f'providers/{record["id"]}/kiro'
            assert req("GET",path+"/login/status")["status"]=="pending"
            req("POST",path+"/login/start",{},422)
            req("POST",path+"/login/cancel",{},409)
            req("POST",path+"/sync",{},401)
            req("GET",path+"/quota",expected=401)
            req("POST",path+"/logout",{},401)
            assert len(report["writes"])==4 and not report["blocked"] and not report["errors"],report
            page.set_viewport_size(dict(width=1360,height=850))
            button(page,"添加供应商").first.click()
            dialog.get_by_label("供应商名称",exact=True).fill("合成 WorkBuddy")
            dialog.locator(".n-select").first.click()
            page.locator(".n-base-select-option").filter(has_text="腾讯 CodeBuddy").click()
            expect(dialog).to_contain_text("https://copilot.tencent.com")
            button(dialog,"保存").click()
            expect(dialog).to_have_count(0)
            box=page.locator('[data-provider-format="workbuddy"]')
            expect(button(box,"登录并同步")).to_be_enabled()
            record=next(p for p in req("GET","providers") if p["api_format"]=="workbuddy")
            assert record["base_url"]=="https://copilot.tencent.com" and record["proxy_mode"]=="direct"
            path=f'providers/{record["id"]}/workbuddy'
            assert req("GET",path+"/login/status")["status"]=="idle"
            req("POST",path+"/login/start",{"auth_url":"https://example.invalid"},422)
            req("POST",path+"/login/start",{},403,identity="0"*64)
            req("POST",path+"/login/cancel",{},409)
            req("POST",path+"/sync",{},401)
            req("GET",path+"/credits",expected=401)
            req("POST",path+"/logout",{},401)
            req("POST",path+"/checkin?credential_id=1",{},401)
            assert len(report["writes"])==5 and not report["blocked"] and not report["errors"],report
            button(page,"添加供应商").first.click()
            dialog.get_by_label("供应商名称",exact=True).fill("合成 Ta3")
            dialog.locator(".n-select").first.click()
            page.locator(".n-base-select-option").filter(has_text="牛码").click()
            dialog.locator(".n-select").last.click()
            page.locator(".n-base-select-option").filter(has_text="外网").click()
            button(dialog,"保存").click()
            expect(dialog).to_have_count(0)
            ta=page.locator('[data-provider-format="ta3"]')
            expect(button(ta,"登录并同步")).to_be_enabled()
            record=next(p for p in req("GET","providers") if p["api_format"]=="ta3")
            assert record["base_url"]=="https://newcoder.yinhaiyun.com/ta3api"
            path=f'providers/{record["id"]}/ta3'
            page.set_viewport_size(dict(width=320,height=780))
            button(ta,"登录并同步").click()
            expect(button(ta,"打开登录页")).to_be_enabled()
            assert req("GET",path+"/login/status")["status"]=="pending"
            assert ta.evaluate("e=>e.clientWidth>0 && e.scrollWidth<=e.clientWidth+1")
            page.screenshot(path=str(out/"ta3-pending.png"))
            button(ta,"取消登录").click()
            expect(ta).to_contain_text("登录已取消")
            assert req("GET",path+"/login/status")["status"]=="idle"
            for tail in ["quota","model-status","quota/trend"]:
                req("GET",path+"/"+tail,expected=401)
            for tail in ["admin-web","sync","logout","quota/overdraft","quota/reset"]:
                req("POST",path+"/"+tail,{"window_type":"WEEKLY"} if tail.endswith("/reset") else {},401)
            assert len(report["writes"])==8 and not report["blocked"] and not report["errors"],report
            page.set_viewport_size(dict(width=1360,height=850))
            button(page,"添加供应商").first.click()
            dialog.get_by_label("供应商名称",exact=True).fill("合成 Antigravity")
            dialog.locator(".n-select").first.click()
            page.locator(".n-base-select-option").filter(has_text="Google Antigravity").click()
            button(dialog,"保存").click()
            expect(dialog).to_have_count(0)
            ag=page.locator('[data-provider-format="antigravity"]')
            expect(button(ag,"导入登录")).to_be_enabled()
            record=next(p for p in req("GET","providers") if p["api_format"]=="antigravity")
            path=f'providers/{record["id"]}/antigravity'
            for width in (1360,640,390,320):
                data=dict(access_token=key,expires_at=(datetime.now(timezone.utc)+timedelta(minutes=20)).isoformat())
                ag.locator('input[type="file"]').set_input_files(dict(name="test.json",mimeType="application/json",buffer=json.dumps(data).encode()))
                expect(dialog).to_contain_text("验证并导入")
                assert key not in page.locator("body").inner_text()
                cancel(width,"antigravity")
            assert req("GET",path+"/login/status")["status"]=="idle"
            button(ag,"登录并同步").click()
            expect(button(ag,"打开登录页")).to_be_enabled()
            pending=req("GET",path+"/login/status")
            assert pending["status"]=="pending" and pending["provider_id"]==record["id"]
            assert ag.evaluate("e=>e.clientWidth>0 && e.scrollWidth<=e.clientWidth+1")
            collab="collaboration/accounts/login/"
            manual=req("POST",collab+"start",dict(provider="antigravity",method="no_browser"))
            assert manual["needs_code"] and manual["login_id"]!=pending["login_id"]
            req("POST",collab+pending["login_id"]+"/complete",dict(code="invalid"),404)
            assert req("GET",collab+manual["login_id"]+"?inspect=true")["provider_id"] is None
            assert req("POST",collab+manual["login_id"]+"/cancel",{}) is True
            req("POST",collab+manual["login_id"]+"/complete",dict(code="expired"),404)
            button(ag,"取消登录").click()
            expect(ag).to_contain_text("登录已取消")
            assert req("GET",path+"/login/status")["status"]=="idle"
            req("POST",path+"/login/import",{},422)
            req("GET",path+"/quota",expected=401)
            assert len(report["writes"])==11 and not report["blocked"] and not report["errors"],report
            page.set_viewport_size(dict(width=1360,height=850))
            button(page,"添加供应商").first.click()
            dialog.get_by_label("供应商名称",exact=True).fill("合成 TRAE")
            dialog.locator(".n-select").first.click()
            page.locator(".n-base-select-option").filter(has_text="TRAE SOLO").click()
            button(dialog,"保存").click()
            expect(dialog).to_have_count(0)
            area=page.locator('[data-provider-format="trae"]')
            expect(button(area,"登录并同步")).to_be_enabled()
            record=next(p for p in req("GET","providers") if p["api_format"]=="trae")
            path=f'providers/{record["id"]}/trae'
            page.set_viewport_size(dict(width=320,height=780))
            button(area,"登录并同步").click()
            expect(button(area,"打开登录页")).to_be_enabled()
            pending=req("GET",path+"/login/status")
            inspect=req("GET",path+"/login/status?inspect=true&login_id="+pending["login_id"])
            assert inspect["status"]=="pending" and inspect["provider_id"]==record["id"]
            assert urlsplit(inspect["authorize_url"]).netloc=="www.trae.cn"
            assert area.evaluate("e=>e.clientWidth>0 && e.scrollWidth<=e.clientWidth+1")
            page.screenshot(path=str(out/"trae-pending.png"))
            button(area,"取消登录").click()
            expect(area).to_contain_text("登录已取消")
            assert req("GET",path+"/login/status")["status"]=="idle"
            req("GET",path+"/login/status?inspect=true&login_id="+pending["login_id"],expected=409)
            req("POST",path+"/sync",{},401)
            req("POST",path+"/logout",{},401)
            assert len(report["writes"])==14 and not report["blocked"] and not report["errors"],report
            report["passed"] = True
        except Exception:
            if not page.locator("input[type=password]").count():
                page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            browser.close()
            (out/"report.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
            print(report)


if __name__=="__main__":
    parser=ArgumentParser()
    for name in ("dist","exe","out"):
        parser.add_argument(name,type=Path)
    args=parser.parse_args()
    if not __debug__:
        parser.error("必须启用断言")
    exercise(args.dist.resolve(strict=True),args.exe.resolve(strict=True),args.out.resolve())
