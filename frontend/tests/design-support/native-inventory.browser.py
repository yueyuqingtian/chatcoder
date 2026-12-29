"""真实 Vue 操作，所有接口/宿主窗口使用隔离夹具。禁止真实登录、账号写入、网络、工具启动。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import expect,sync_playwright
import runpy,re,json,copy

HERE=Path(__file__).resolve().parent
T=runpy.run_path(str(HERE.parent/"design/native-tools.browser.py"))
N=T["B"]
base="/collaboration/accounts"
def account(i):
    return dict(id=i,provider="codex",label="测试"+str(i),plan_type="",email="",is_active=i==1,status="ok",error="",
      buckets=[dict(id="five",label="5 小时",remaining_pct=73,window="five",reset_at="")])
def init(p,a,rec):
    db=copy.deepcopy({**N["OPS"]["BASE"],**N["REG"]["CATALOG"]})
    db["/api/skills"]=db["/api/skills"][:2]
    db["/api/skills"][0]["trigger"]="初次触发"
    db["/api/skills"][0]["content"]="synthetic-skill-body"
    db["/api/mcp-servers"][0].update(tools=[],env={"MOCK":"not_for_display"})
    db["/api/microapps"]["apps"][0]["entry"]="app/calc.html"
    acct=[account(i) for i in range(1,3)]
    def route(r):
        u=urlsplit(r.request.url)
        method=r.request.method
        if u.netloc=="local.ui" and method=="GET" and (u.path=="/index.html" or u.path.startswith("/assets/")):
            f=(a.dist/u.path[1:]).resolve()
            if f.is_relative_to(a.dist) and f.is_file():
                return r.fulfill(path=f)
        def reject():
            rec["blocked"].append([method,u.path])
            r.abort()
        if u.netloc!="127.0.0.1:19991" or not u.path.startswith("/api/"):return reject()
        headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
            "access-control-allow-methods":"GET,POST,PATCH,DELETE,OPTIONS"}
        def ok(value):return r.fulfill(json=value,headers=headers)
        if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        k=u.path[4:]
        q=parse_qs(u.query)
        if method=="GET":
            if k==base:
                rec["snapshots"].append(u.query)
                return ok(acct)
            if u.path in db:return ok(db[u.path])
            return ok(T["content"](k,q))
        if k=="/debug/web/status":return ok({})
        data={} if not r.request.post_data else r.request.post_data_json
        rec["writes"].append([method,k])
        if k=="/skills/1" and method=="PATCH" and data=={"trigger":"只在建立索引时"}:
            db["/api/skills"][0].update(data)
            return ok(db["/api/skills"][0])
        if k=="/mcp-servers/17/refresh-tools" and method=="POST":
            db["/api/mcp-servers"][0]["tools"]=[dict(name="local-view",description="仅显示")]
            return ok(dict(ok=True,count=1,server=db["/api/mcp-servers"][0]))
        if k==base+"/2" and method=="PATCH" and data=={"label":"备用"}:
            acct[1].update(data)
            return ok(acct[1])
        if k==base+"/2/refresh" and method=="POST":
            acct[1]["buckets"][0]["remaining_pct"]=16
            return ok(acct[1])
        if k==base+"/2/activate" and method=="POST":
            acct[0]["is_active"]=False
            acct[1]["is_active"]=True
            return ok(acct[1])
        if k==base+"/1" and method=="DELETE" and not acct[0]["is_active"]:
            acct.pop(0)
            return ok(True)
        if k==base+"/login/start" and method=="POST" and data=={"method":"chatgpt","provider":"codex","activate":False,"label":""}:
            return ok(dict(login_id="fixture-test",provider="codex",method="chatgpt",status="pending",needs_code=True))
        if k==base+"/login/fixture-test/cancel" and method=="POST":return ok(True)
        return reject()
    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),lambda _:None)
    p.on("pageerror",lambda e:rec["errors"].append(str(e)[:160]))
    p.on("console",lambda e:rec["errors"].append(e.text[:160]) if e.type=="error" else None)
    p.add_init_script(T["MOCK"])
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(json.dumps(
        dict(language="zh",globalFontSize=18 if a.dark else 14)))+")")
    p.set_default_timeout(a.timeout)
    p.goto("http://local.ui/index.html",timeout=45000)
    expect(p.locator('.wb-shell[data-native-shell=vue]')).to_have_count(1)
    if a.bound:
        p.locator('.wb-shell[data-native-shell=vue] [data-session-id="1"] .desk-open').click()
        expect(p.locator('.desk-task.is-current[data-session-id="1"]')).to_have_count(1)
    p.locator('.sb-user-settings:not(.sb-archived-toggle)').first.click()
    expect(p.locator('.wb-settings button[data-page]')).to_have_count(21)

def btn(view,label):
    return view.get_by_role("button",name=label,exact=True)
def installed(p,rec,snap):
    modal=p.locator(".wb-ins-modal")
    def open_row(name):
        p.locator(f'li[data-entry="{name}"] .wb-installed-item').press("Enter")
        expect(modal).to_be_visible()
    def close():
        btn(modal,"关闭").click()
        expect(modal).to_have_count(0)
    open_row("skill:1")
    prompt=modal.locator("textarea[aria-label='触发条件']")
    expect(prompt).to_have_value("初次触发")
    prompt.fill("只在建立索引时")
    btn(modal,"保存触发条件").click()
    expect(modal).to_contain_text("已保存触发条件")
    snap("skill")
    close()
    open_row("skill:1")
    expect(prompt).to_have_value("只在建立索引时")
    close()
    open_row("connector:17")
    btn(modal,"刷新工具").press("Enter")
    assert rec["writes"]==[["PATCH","/skills/1"]]
    btn(modal,"确认刷新").click()
    expect(modal).to_contain_text("工具清单已更新")
    expect(modal).to_contain_text("local-view")
    snap("tools")
    close()
    open_row("microapp:calc")
    btn(modal,"打开应用").press("Enter")
    p.wait_for_function("qaTerm.targets.length>0")
    target=p.evaluate("qaTerm.targets")
    assert len(target)==1
    d=target[0]
    assert (d["kind"],d["appId"],d["version"],d["entry"])==("builtin","calc","1.0.0","app/calc.html")
    rec["bridge"]={k:d.get(k) for k in ("kind","appId","version","entry","sessionId")}
    assert d.get("sessionId")==rec["session"],rec["bridge"]
    snap("microapp")
    close()
    assert rec["writes"]==[["PATCH","/skills/1"],["POST","/mcp-servers/17/refresh-tools"]]

def collaboration(p,rec,snap):
    p.locator(".wb-collaboration").get_by_text("账号额度",exact=True).first.click()
    panel=p.locator("[data-widget=accounts]")
    target=panel.locator(".co-acct-card").nth(1)
    btn(target,"重命名备注").press("Enter")
    name=target.locator("[aria-label='账号备注']")
    name.fill("取消更改")
    name.press("Escape")
    expect(target).to_have_attribute("aria-label","测试2")
    assert rec["snapshots"]==["snapshot=1"] and not rec["writes"]
    btn(target,"重命名备注").click()
    name.fill("备用")
    name.press("Enter")
    expect(target).to_have_attribute("aria-label","备用")
    btn(target,"刷新 备用 额度").click()
    expect(target).to_contain_text("16%")
    snap("refresh")
    btn(target,"切换使用").click()
    btn(p.locator(".n-dialog"),"取消").click()
    expect(p.locator(".n-dialog")).to_have_count(0)
    assert len(rec["writes"])==2
    btn(target,"切换使用").click()
    btn(p.locator(".n-dialog"),"确认切换").click()
    expect(target).to_contain_text("当前使用")
    expect(btn(target,"移除账号")).to_have_count(0)
    btn(panel.locator(".co-acct-card").first,"移除账号").click()
    btn(p.locator(".n-dialog"),"确认移除").click()
    expect(panel.locator(".co-acct-card")).to_have_count(1)
    snap("switch")
    btn(panel,"添加账号").press("Enter")
    btn(p,"开始登录").click()
    expect(p.locator("input[aria-label='授权码']")).to_have_count(1)
    snap("login")
    btn(p,"取消").last.click()
    expect(btn(panel,"添加账号")).to_be_focused()
    assert rec["writes"]==[[m,base+k] for m,k in [("PATCH","/2"),("POST","/2/refresh"),("POST","/2/activate"),
        ("DELETE","/1"),("POST","/login/start"),("POST","/login/fixture-test/cancel")]]

def run(browser,a,key,width,rec):
    p=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",
        color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    def snap(k):
        p.wait_for_timeout(210)
        p.screenshot(path=str(a.out/f"{width}-{key}-{k}.png"))
        record=p.evaluate("""()=>({
          overflow:[...document.querySelectorAll('.ui-page,.co-acct-card,.co-acct-card-head,.co-acct-ops,.desk-tools,.wb-ins-modal,.desk-form,.wb-ins-actions,.n-radio-group,.n-modal')].filter(e=>e.offsetWidth&&e.scrollWidth-e.clientWidth>2).map(e=>[e.className,e.scrollWidth-e.clientWidth]),
          page:document.documentElement.scrollWidth-innerWidth,
          exposed:["not_for_display","synthetic-skill-body"].some(v=>document.body.innerText.includes(v)),
          focus:document.activeElement?.className})""")
        rec["steps"][k]=record
        if k!="failure" and (record["overflow"] or record["page"]>1 or record["exposed"]):rec["errors"].append(["layout",k])
    try:
        init(p,a,rec)
        nav=p.locator(f'.wb-settings button[data-page="{key}"]')
        nav.press("Enter")
        expect(nav).to_have_attribute("aria-current","page")
        p.set_viewport_size(dict(width=width,height=720 if width<900 else 870))
        (installed if key=="extensions" else collaboration)(p,rec,snap)
    except Exception as e:
        rec["errors"].append(str(e)[:550])
        snap("failure")
    finally:p.close()
    rec["passed"]=not rec["blocked"] and not rec["errors"]
    print(key,width,rec["passed"],rec["errors"][:2],rec["blocked"][:2],flush=True)

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--bound",action="store_true")
    cli.add_argument("--pages",nargs="+",choices=("extensions","collaboration"),default=["extensions","collaboration"])
    cli.add_argument("--widths",nargs="+",type=int,default=[1390,320])
    cli.add_argument("--timeout",type=int,default=5000)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    def inputs():
        return dict(graph=N["bind"](a.dist),script=N["digest"](Path(__file__)),mock=N["digest"](Path(T["__file__"])))
    report=dict(source=inputs(),dark=a.dark,passed=False,rows={})
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for width in a.widths:
                for key in a.pages:
                    rec=report["rows"][f"{key}-{width}"]=dict(passed=False,errors=[],blocked=[],writes=[],snapshots=[],steps={},session=1 if a.bound else None)
                    run(b,a,key,width,rec)
            b.close()
        assert inputs()==report["source"] and all(x["passed"] for x in report["rows"].values())
        report["passed"]=True
    finally:
        report["shots"]={f.name:N["digest"](f) for f in a.out.glob("*.png")}
        (a.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
