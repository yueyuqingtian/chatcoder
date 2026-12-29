"""模型入口：纯本地隔离模拟，不使用真实账户、授权网址、登录态与外网。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit
from playwright.sync_api import expect,sync_playwright
import json,re,runpy
HERE=Path(__file__).resolve().parent
I=runpy.run_path(str(HERE/"native-inventory.browser.py"))
N=I["N"]
btn=I["btn"]

def case(browser,a,width,row):
    p=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",
      color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    # 仅在当前脚本进程内复制夹具。真实宿主、网络、用户目录均不接触。
    before=a.before
    protocol=[] if a.policy=="closed" else ["openai"]
    cap=dict(isolated=True,protocols=protocol,git=False,checkModels=True,textUploads=False)
    mock=I["T"]["MOCK"]
    I["T"]["MOCK"]=mock+";window.chatcoderAPI.getNativeCapabilities=async()=>("+json.dumps(cap)+");"
    model=dict(id=1,name="离线模型",provider="openai",provider_id=10,is_active=True,provider_active=True,
      desktop_compatible=a.policy=="allowed")
    N["OPS"]["BASE"]["/api/models"]=N["REG"]["CATALOG"]["/api/models"]=[model]
    room=dict(id=61,title="本地协作测试",project=1,updated=100,running=False,waiting=False,archived=False,pinned=False,
      members=[dict(agent="chatcoder",name="本地模型",model="1",effort="normal")])
    saved=dict(id=62,title="外部协作记录",project=1,updated=11,running=False,waiting=False,archived=False,pinned=False,
      members=[dict(agent=n,name=n,model="1",effort="normal") for n in ("chatcoder","codex")])
    row["probes"]=[]
    def route(r):
        u=urlsplit(r.request.url)
        k=u.path[4:] if u.netloc=="127.0.0.1:19991" and u.path.startswith("/api/") else ""
        if r.request.method!="GET":return r.fallback()
        def ok(v):return r.fulfill(json=v,headers={"access-control-allow-origin":"http://local.ui"})
        if k=="/models":return ok([model])
        if k=="/providers":return ok([dict(id=10,name="演练0",api_format="ta3",is_active=True,base_url="",
            auth_status="logged_in",has_api_key=False,credential_count=1,active_credential_count=1)])
        if k in ("/providers/10/credentials","/providers/10/models"):return ok([])
        if k.startswith("/collaboration/agents/"):
            row["probes"].append(k.split("/")[-1])
            return ok(dict(agent=k.split("/")[-1],installed=True,path="",error="",models=[dict(id="1",name="离线模型")]))
        if k=="/collaboration/rooms":return ok([room,saved])
        if k in ("/collaboration/rooms/61","/collaboration/rooms/62"):
            return ok(dict(more=False,rounds=[],queue=[]))
        return r.fallback()
    def size(w):
        p.set_viewport_size(dict(width=w,height=720 if w<1000 else 870))
    def snap(key):
        p.wait_for_timeout(180)
        p.screenshot(path=str(a.out/f"{width}-{key}.png"))
        sample=p.evaluate("""()=>[...document.querySelectorAll('.desk-form,.desk-quota,.desk-log,.wb-quota-list,.desk-tools,.wb-steps,.desk-page,.native-composer')].filter(e=>e.offsetWidth&&e.scrollWidth-e.clientWidth>2).map(e=>[e.className,e.scrollWidth-e.clientWidth])""")
        row["layout"][key]=sample
        if sample:row["errors"].append(["overflow",key,sample])
    try:
        I["init"](p,a,row)
        I["T"]["MOCK"]=mock
        p.route(re.compile("^https?://"),route)
        def navigate(tab):
            size(1390)
            nav=p.locator(f'.wb-settings button[data-page="{tab}"]')
            nav.press("Enter")
            expect(nav).to_have_attribute("aria-current","page")
        navigate("models")
        p.locator(".wb-suppliers button[aria-label^='演练0，']").first.click()
        panel=p.locator(".desk-login[data-provider-format=ta3]")
        expect(panel).to_have_count(1)
        size(width)
        mode=p.locator(".wb-model-detail .wb-model-mode")
        expect(mode).to_be_visible()
        if mode.get_attribute("aria-expanded")=="false":mode.click()
        expect(mode).to_have_attribute("aria-expanded","true")
        expect(panel).to_be_visible()
        expect(p.locator(".n-modal")).to_have_count(0)
        for label in ("重新登录","同步模型","退出登录"):
            b=btn(panel,label)
            if before:expect(b).to_be_enabled()
            else:
                expect(b).to_be_disabled()
                expect(b).to_have_attribute("aria-describedby","provider-local-note")
        snap("provider")
        navigate("collaboration")
        p.locator(".wb-collaboration").get_by_text("账号额度",exact=True).first.click()
        target=p.locator(".desk-quota")
        second=target.locator(".co-acct-card").nth(1)
        expect(second).to_be_visible()
        size(width)
        for label in ["添加账号","切换使用","移除账号"]:
            b=btn(target,label)
            if before:expect(b).to_be_enabled()
            else:
                expect(b).to_be_disabled()
                expect(b).to_have_attribute("aria-describedby","desk-accounts-note")
        if not before:
            btn(target,"重读快照").press("Enter")
            expect(btn(target,"重读快照")).to_be_enabled()
            btn(second,"重命名备注").click()
            name=second.locator("[aria-label='账号备注']")
            name.fill("备用")
            name.press("Enter")
            expect(second).to_have_attribute("aria-label","备用")
            assert row["snapshots"]==["snapshot=1","snapshot=1"]
        snap("account")
        size(1390)
        p.keyboard.press("Escape")
        p.keyboard.press("Control+n")
        if not p.locator(".wb-steps").count() and p.locator(".wb-actions .wb-resume button").count():
            p.locator(".wb-actions .wb-resume button").click()
        expect(p.locator(".native-profile-notice")).to_be_visible()
        step=p.locator(".wb-steps > button").first
        size(width)
        ready=a.policy=="allowed" or before
        if before:
            expect(step).to_have_attribute("data-ready",str(ready).lower())
        else:
            # plan-20261217-kernel：常驻引导已退役，直接核对当前模型可用性与下方实际发送限制。
            expect(step).to_have_count(0)
            summary=p.locator(".native-profile-notice summary")
            if ready:expect(summary).not_to_contain_text("模型不可用")
            else:expect(summary).to_contain_text("模型不可用")
        snap("guide")
        size(1390)
        if before:btn(p.locator(".desk-sidebar"),"协作").click()
        else:
            btn(p,"切换工作模式").click()
            p.get_by_role("menuitemradio",name=re.compile("^协作")).click()
        size(width)
        root=p.locator('[data-plugin="rooms"]')
        for i in [1,0]:
            btn(root,"打开").nth(i).click()
            box=root.get_by_role("textbox",name="协作任务")
            box.fill("禁止自动发出")
            send=btn(root,"发送")
            if before or (i==0 and ready):expect(send).to_be_enabled()
            else:
                expect(send).to_be_disabled()
                box.press("Control+Enter")
                expect(box).to_have_value("禁止自动发出")
            snap("room"+str(i))
            btn(root,"全部协作").click()
        btn(root,"新建协作").click()
        expect(root.locator(".n-checkbox")).to_have_count(3)
        if before:assert "codex" in row["probes"] and "antigravity" in row["probes"]
        else:
            assert set(row["probes"])=={"chatcoder"},row["probes"]
            expect(root.get_by_text("当前本机服务不连接外部成员",exact=True)).to_have_count(2)
            expect(root.locator(".n-checkbox--disabled")).to_have_count(2)
        snap("new")
        assert row["writes"]==([] if before else [["PATCH","/collaboration/accounts/2"]]),row["writes"]
        assert len(p.context.pages)==1
    except Exception as e:
        I["T"]["MOCK"]=mock
        row["errors"].append(str(e)[:580])
        p.screenshot(path=str(a.out/f"{width}-failed.png"))
    finally:p.close()
    row["passed"]=not row["errors"] and not row["blocked"]
    print(width,row["passed"],row["errors"][:1],row["blocked"][:1],flush=True)

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--bound",action="store_true")
    cli.add_argument("--widths",type=int,nargs="+",default=[1390,320])
    cli.add_argument("--timeout",type=int,default=5000)
    cli.add_argument("--before",action="store_true")
    cli.add_argument("--policy",choices=["closed","mismatch","allowed"],default="closed")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    def source():
        return dict(graph=N["bind"](a.dist),scripts={Path(f).name:N["digest"](Path(f)) for f in [__file__,I["__file__"],I["T"]["__file__"]]})
    report=dict(source=source(),policy=a.policy,before=a.before,dark=a.dark,passed=False,rows={})
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for width in a.widths:
                row=report["rows"][width]=dict(passed=False,errors=[],blocked=[],writes=[],snapshots=[],layout={})
                case(b,a,width,row)
            b.close()
        assert source()==report["source"] and all(x["passed"] for x in report["rows"].values())
        report["passed"]=True
    finally:
        report["shots"]={f.name:N["digest"](f) for f in a.out.glob("*.png")}
        (a.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")


