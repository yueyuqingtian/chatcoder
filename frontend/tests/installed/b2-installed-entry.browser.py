"""plan-20261217-kernel：离线验证扩展设置。禁止真实安装、扫描、启动程序和连接外部服务。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import expect, sync_playwright

here=Path(__file__).resolve().parents[1]
bind=runpy.run_path(str(here/"design/native-pages.browser.py"))["bind"]
fixture=runpy.run_path(str(here/"workbench.browser.py"))["api"]


def scenario(p,a,result):
    writes,blocked,errors=result["writes"],result["blocked"],result["errors"]
    skills=[
        dict(id=1,name="review",display_name="排版检查",is_active=True,source=" Codex ",description="说明",auto_load=True,meta=None),
        dict(id=2,name="scan",display_name="文档查阅",is_active=True,source="claude",description="说明",auto_load=True,meta=None),
    ]
    servers=[dict(id=4,name="database",display_name="数据库连接",is_active=False,source="builtin",transport="http",meta=None),
             dict(id=7,name="existing",display_name="本机连接",is_active=False,source="custom",transport="http",meta=None)]
    failed=True
    skills_snapshot="healthy"
    reads=[]

    def route(r):
        nonlocal failed
        request=r.request
        u=urlsplit(request.url)
        api_call=u.netloc=="127.0.0.1:19991" and u.path.startswith("/api/")
        cors={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
              "access-control-allow-methods":"GET,POST,OPTIONS","access-control-allow-private-network":"true"}
        def ok(**kwargs):
            return r.fulfill(headers=cors if api_call else {},**kwargs)
        if api_call and request.method=="OPTIONS":
            return ok(status=204)
        if u.hostname!="local.ui" and not api_call:
            blocked.append((request.method,u.hostname,u.path));return r.abort()
        if request.method!="GET":
            writes.append([request.method,u.path])
            if request.method=="POST" and u.path=="/api/mcp-servers/scan":
                entries=[dict(name=x,transport="http",command=None,args=[],env=None,
                              url="https://example.invalid/",source_path="D:/sample/local") for x in ("EXISTING","imported","later")]
                return ok(json=entries)
            if request.method=="POST" and u.path=="/api/mcp-servers":
                data=request.post_data_json
                name=data["name"]
                assert data["is_active"] is False and name in ("imported","later")
                if failed:
                    failed=False
                    return ok(json=dict(id=14,name="wrong-owner",is_active=True))
                row=dict(id=15 if name=="imported" else 16,name=name,display_name=name,is_active=False,
                         source="custom",transport="http",meta=None)
                servers.append(row)
                return ok(json=row)
            blocked.append((request.method,u.path));return r.abort()
        if u.path in ("/api/plugins/installed","/api/skills","/api/mcp-servers","/api/microapps"):
            reads.append((u.path,u.query))
        if u.path=="/api/plugins/installed":
            return ok(json=[dict(name="local",displayName="本机插件",marketplaceName="local",enabled=True,installed=True),
                                  dict(name="alias",displayName="已装别名",marketplaceName=" INSTALLED ",enabled=True,installed=True)])
        if u.path=="/api/skills":
            wanted=parse_qs(u.query).get("id",[])
            if not wanted and skills_snapshot=="failed":
                return ok(status=503,json={"detail":"合成目录读取失败"})
            if not wanted and skills_snapshot=="missing":
                return ok(json=[])
            return ok(json=[dict(x,path="D:/sample/skills/review",content="不得进界面的正文",trigger="核验排版") for x in skills
                                   if not wanted or str(x["id"]) in wanted])
        if u.path=="/api/mcp-servers":
            wanted=parse_qs(u.query).get("id",[])
            return ok(json=[dict(x,url="https://example.invalid/?token=not-for-ui",env={"hidden":"不得进界面的正文"},tools=[])
                                   for x in servers if not wanted or str(x["id"]) in wanted])
        if u.path=="/api/microapps":
            return ok(json=dict(root="D:/sample/microapps",apps=[dict(appId="calc",name="换算器",version="1.0.0",origin={"source":"community"})]))
        if u.path=="/api/settings/global":
            return ok(json=dict(community_repo="demo/apps"))
        if u.path=="/api/community/blocklist":
            return ok(json=dict(users=["synthetic-owner"],apps=["synthetic-app"]))
        if u.path=="/api/skills/repos":
            return ok(json=[dict(id="demo",name="技能样本",url="https://example.invalid/demo",skill_count=3)])
        if u.path.startswith("/api/"):
            return ok(json=fixture(u.path,True))
        asset=(a.dist/unquote(u.path.lstrip("/"))).resolve()
        if asset.is_relative_to(a.dist) and asset.is_file():
            return r.fulfill(path=asset)
        blocked.append((request.method,u.path));return r.abort()

    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),lambda _:None)
    p.on("pageerror",lambda error:errors.append(str(error)[:200]))
    p.add_init_script("""window.chatcoderAPI={getBackendPort:async()=>19991,listUserPluginMetadata:async()=>
      Array.from({length:20},(_,i)=>({id:'sample-'+i,name:'合成清单 '+i,description:'只读取声明',slot:'home.start'}))};""")
    p.set_default_timeout(8000)
    p.goto("http://local.ui/index.html")
    expect(p.locator(".wb-shell[data-native-shell=vue]")).to_be_visible()
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    p.locator("button[data-page=extensions]").click()
    panel=p.locator(".wb-installed")
    switcher=panel.locator('[aria-label="按类型筛选"]')
    add=panel.get_by_role("button",name="添加",exact=True)
    dialog=p.locator(".wb-ins-modal")

    def tab(label):
        switcher.get_by_role("button",name=re.compile("^"+label+r" \d+$")).click()

    expect(panel.get_by_text("仅桌面版支持安装第三方插件。")).to_be_visible()
    for label,n in [("本机安装",2),("本机扫描",2),("手动添加",1),("社区",1),("内置",1)]:
        group=panel.locator(".wb-installed-group").filter(has=p.get_by_role("heading",name=label,exact=True))
        expect(group.locator("[data-entry]")).to_have_count(n)
    result["sourceNormalization"]=True

    source=panel.get_by_role("combobox",name="按来源筛选")
    options=p.get_by_role("listbox",name="按来源筛选")
    inventory_search=panel.get_by_label("搜索已安装项",exact=True)
    warning=panel.get_by_role("alert").filter(has_text="列表可能不完整")
    clear=panel.get_by_role("button",name="清除筛选",exact=True)
    before=list(reads)
    inventory_search.fill("排版检查")
    expect(panel.locator("[data-entry]")).to_have_count(1)
    source.click()
    for label in ("本机安装","本机扫描","手动添加","社区","内置"):
        expect(options.get_by_role("option",name=label,exact=True)).to_have_count(1)
    options.get_by_role("option",name="本机扫描",exact=True).click()
    tab("插件")
    expect(panel.locator("[data-entry]")).to_have_count(0)
    expect(inventory_search).to_have_value("排版检查")
    expect(source).to_have_attribute("aria-description","本机扫描")
    expect(clear).to_be_visible()
    tab("技能")
    expect(panel.locator('[data-entry="skill:1"]')).to_be_visible()
    assert reads==before and not writes

    # Refresh uses the existing explicit action; neither a partial failure nor a source
    # disappearing from a complete snapshot should silently clear the chosen facet.
    def refresh_inventory():
        add.click()
        p.get_by_text("刷新列表",exact=True).click()

    for state in ("failed","missing"):
        skills_snapshot=state
        refresh_inventory()
        expect(source).to_have_attribute("aria-description","本机扫描（本次目录未列出）")
        expect(inventory_search).to_have_value("排版检查")
        expect(panel.locator("[data-entry]")).to_have_count(0)
        if state=="failed":
            expect(warning).to_be_visible()
            expect(warning.get_by_role("button",name="清除筛选",exact=True)).to_be_visible()
        else:
            expect(warning).to_have_count(0)
            expect(panel.get_by_text("已安装目录没有匹配项。")).to_be_visible()
        skills_snapshot="healthy"
        if state=="failed":
            warning.get_by_role("button",name="重试",exact=True).click()
        else:
            refresh_inventory()
        expect(panel.locator('[data-entry="skill:1"]')).to_be_visible()
        expect(source).to_have_attribute("aria-description","本机扫描")

    # Clear is an explicit UI action and must not fetch or modify the installed inventory.
    before=list(reads)
    clear.click()
    expect(source).to_have_attribute("aria-description","全部来源")
    expect(inventory_search).to_have_value("")
    expect(panel.locator("[data-entry]")).to_have_count(2)
    assert reads==before and not writes
    tab("全部")
    result["stackedSourceFilters"]=True

    panel.get_by_role("button",name="查看本地清单").click()
    search=panel.get_by_label("筛选本地清单")
    expect(search).to_be_visible()
    local_list=panel.get_by_role("list",name="本地插件清单")
    expect(local_list.get_by_role("listitem")).to_have_count(16)
    panel.get_by_role("button",name="本地清单下一页").click()
    expect(local_list).to_be_focused()
    expect(local_list.get_by_role("listitem")).to_have_count(4)
    search.fill("sample-19")
    search.press("Enter")
    expect(local_list).to_be_focused()
    expect(local_list.get_by_role("listitem")).to_have_count(1)
    result["manifestPager"]=True

    tab("技能")
    panel.locator('[data-entry="skill:1"] .wb-installed-item').press("Enter")
    expect(dialog.get_by_label("触发条件")).to_have_value("核验排版")
    expect(dialog).not_to_contain_text("不得进界面的正文")
    dialog.get_by_label("触发条件").fill("取消这个草稿")
    p.keyboard.press("Escape")
    expect(dialog.get_by_text("放弃尚未保存的触发条件？")).to_be_visible()
    dialog.get_by_role("button",name="继续编辑").click()
    expect(dialog.get_by_label("触发条件")).to_have_value("取消这个草稿")
    p.keyboard.press("Escape")
    dialog.get_by_role("button",name="放弃并关闭").click()
    expect(dialog).to_have_count(0)
    assert not writes
    tab("连接器")
    protected=panel.locator('[data-entry="connector:4"]')
    expect(protected.get_by_role("button",name="配置")).to_be_visible()
    expect(protected.get_by_role("button",name="移除")).to_have_count(0)
    panel.locator('[data-entry="connector:7"] .wb-installed-item').click()
    expect(dialog.get_by_text("https://example.invalid",exact=True)).to_be_visible()
    expect(dialog).not_to_contain_text("token=")
    p.keyboard.press("Escape")
    expect(dialog).to_have_count(0)

    tab("微应用")
    community=panel.get_by_label("微应用设置")
    expect(community.get_by_text("D:/sample/microapps",exact=True)).to_be_visible()
    expect(community.get_by_label("社区仓库地址")).to_have_value("demo/apps")
    community.get_by_role("button",name="查看与解除").click()
    expect(community.get_by_text("synthetic-owner",exact=True)).to_be_visible()
    p.screenshot(path=a.out/"community.png")
    tab("全部")
    for w in (1360,640,390,320):
        p.set_viewport_size(dict(width=w,height=730))
        p.wait_for_timeout(210)
        header=panel.locator(".wb-installed-toolbar")
        assert header.evaluate("e=>e.scrollWidth-e.clientWidth")<=1
        expect(add).to_be_in_viewport(ratio=.95)
        p.screenshot(path=a.out/f"extensions-{w}.png")
    p.set_viewport_size(dict(width=1360,height=820))
    add.click()
    p.get_by_text("技能仓库（Git 同步导入）",exact=True).click()
    expect(dialog.get_by_text("技能样本",exact=True)).to_be_visible()
    dialog.get_by_role("button",name="关闭",exact=True).click()
    expect(dialog).to_have_count(0)
    assert not writes

    for test in range(2):
        add.click()
        p.once("dialog",lambda d:d.accept())
        p.get_by_text("扫描本机 MCP 配置",exact=True).click()
        if test==0:
            expect(p.get_by_text("变更未确认",exact=False).first).to_be_visible()
            assert writes==[["POST","/api/mcp-servers/scan"],["POST","/api/mcp-servers"]]
            expect(panel.get_by_text("wrong-owner")).to_have_count(0)
        else:
            expect(panel.get_by_text("imported",exact=True)).to_be_visible()
            expect(panel.get_by_text("later",exact=True)).to_be_visible()
            assert all(row["name"]!="wrong-owner" and row["is_active"] is False for row in servers)
    assert len(writes)==5 and not blocked and not errors,result
    result["scanFailureAndRecovery"]=True


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    a=parser.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out.mkdir(parents=True,exist_ok=False)
    result=dict(passed=False,build=bind(a.dist),writes=[],blocked=[],errors=[])
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        p=browser.new_page(viewport=dict(width=1360,height=820),service_workers="block")
        result["chromium"]=browser.version
        try:
            scenario(p,a,result)
            assert bind(a.dist)==result["build"]
            result["passed"]=True
        except Exception:
            p.screenshot(path=a.out/"failure.png")
            raise
        finally:
            browser.close()
            (a.out/"report.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
