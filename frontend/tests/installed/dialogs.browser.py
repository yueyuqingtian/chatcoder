"""已安装详情和仓库的隔离回归。仅模拟一个本地技能的 PATCH；禁用命令、外部资源、真实读写。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import re,runpy
from playwright.sync_api import sync_playwright,expect

api=runpy.run_path(str(Path(__file__).parents[1]/"workbench.browser.py"))["api"]

def btn(node,name):
    return node.get_by_role("button",name=name,exact=True)

def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    errors,blocked,reads,patches=[],[],[],[]
    repos,delayed=[],[]
    for i in range(29):
        repos.append(dict(id="repo-"+str(i),name="仓库 "+str(i),url=f"https://example.invalid/one?only-local={i}"))
    skills=[dict(id=i,name="writing"+str(i),display_name="排版"+str(i),description="排版检查",
                 source="custom",is_active=True,auto_load=True) for i in range(1,4)]
    services=[dict(id=7,name="demo",display_name="示例连接",description="离线测试",source="custom",transport="http",is_active=False),
              dict(id=8,name="database",display_name="内置数据库",source="builtin",transport="stdio",is_active=False)]
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui":
            blocked.append((u.hostname,u.path))
            return r.abort()
        if req.method=="PATCH" and u.path=="/api/skills/1":
            payload=req.post_data_json
            patches.append(payload)
            if len(patches)==1:
                return r.fulfill(status=400,json={"detail":"模拟未保存"})
            return r.fulfill(json=dict(skills[0],trigger=payload["trigger"]))
        if req.method!="GET":
            blocked.append((req.method,u.path))
            return r.abort()
        if u.path in ("/api/skills","/api/mcp-servers"):
            if u.query=="summary=true":
                return r.fulfill(json=skills if u.path.endswith("skills") else services)
            reads.append(u.query)
            if u.path.endswith("skills") and u.query=="id=1":
                return r.fulfill(json=[
                    dict(skills[0],name="x",trigger="不显示同ID"),
                    dict(skills[0],id=15,trigger="不显示同名"),
                    dict(skills[0],trigger="初始条件",path="D:/mock/docs",content="不显示正文")])
            if u.path.endswith("skills") and u.query=="id=2":
                if reads.count("id=2")==1:return r.fulfill(json=[dict(skills[1],name="x",trigger="不显示同ID")])
                return r.fulfill(json=[dict(skills[1],trigger="匹配当前项",content="")])
            if u.query=="id=3":
                delayed.append((r,[dict(skills[2],trigger="旧项不可见",content="")]))
                return
            if u.query=="id=7":
                tools=[dict(name="列举_"+str(i),description="只读合成工具 "+str(i),inputSchema={"x":"不显示结构"}) for i in range(309)]
                return r.fulfill(json=[dict(services[0],url="https://example.invalid/path?only-local=0",args=["不显示参数"],
                        tools=tools,env={"label":"不显示环境"})])
            if u.query=="id=8":return r.fulfill(json=[dict(services[1],tools=[])])
            blocked.append((u.path,u.query))
            return r.abort()
        if u.path=="/api/skills/repos":
            reads.append("repos")
            if reads.count("repos")==1:return r.fulfill(status=400,json={"detail":"模拟仓库错误"})
            if reads.count("repos")==3:
                delayed.append((r,[dict(repos[0],name="旧仓库不可见")]))
                return
            return r.fulfill(json=repos)
        if u.path.startswith("/api/"):return r.fulfill(json=api(u.path,False))
        asset=(dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=asset) if asset.is_relative_to(dist) and asset.is_file() else r.abort()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1280,"height":780},service_workers="block")
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:150]))
        page.on("console",lambda m:errors.append(m.text[:150]) if m.type=="error" and "400" not in m.text else None)
        page.set_default_timeout(8500)
        page.emulate_media(reduced_motion="reduce")
        try:
            page.goto("http://local.ui/index.html",timeout=90000)
            btn(page,"连接模型").click()
            page.locator(".wb-settings [data-page=extensions]").click()
            root=page.locator(".wb-installed")
            modal=page.locator(".wb-ins-modal")
            def detail(key):
                root.locator('[data-entry="'+key+'"] .wb-installed-item').click()
                expect(modal).to_be_visible()
            def check(name):
                text=page.locator("body").inner_text()
                assert "不显示" not in text and "only-local" not in text
                dims=modal.evaluate("""e=>[e.scrollWidth-e.clientWidth,
                      ...[...e.querySelectorAll('.wb-ins-line,.wb-ins-actions,.n-card-content,.n-card__content,.wb-ins-body')]
                      .filter(x=>x.clientWidth).map(x=>x.scrollWidth-x.clientWidth)]""")
                assert max(dims)<=2,(name,dims[:15])
                layout=modal.evaluate("""el=>{
                    const rect=el.getBoundingClientRect(),head=el.querySelector('.n-card-header').getBoundingClientRect();
                    const content=el.querySelector('.n-card-content,.n-card__content');
                    const foot=el.querySelector('.n-card__footer').getBoundingClientRect();
                    const hit=[...el.querySelectorAll('.n-card__footer button')].every(b=>{
                      const r=b.getBoundingClientRect();
                      return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
                    });
                    const b=content.getBoundingClientRect();
                    return [head.top>=0,foot.bottom<=innerHeight+1,b.bottom<=foot.top+1,b.top>=head.bottom-1,
                            rect.height>=el.scrollHeight-2,hit];
                }""")
                assert all(layout),(name,layout)
                page.screenshot(path=str(out/(name+".png")))
            btn(root,"技能 3").click()
            assert not reads
            detail("skill:1")
            field=modal.get_by_label("触发条件",exact=True)
            save=btn(modal,"保存触发条件")
            expect(field).to_have_value("初始条件")
            expect(save).to_be_disabled()
            field.fill("整理文档时使用")
            expect(modal.locator("pre")).to_contain_text("[触发条件: 整理文档时使用]")
            page.keyboard.press("Escape")
            btn(modal,"继续编辑").click()
            assert not patches
            check("skill")
            save.click()
            expect(modal).to_contain_text("未能保存")
            expect(field).to_have_value("整理文档时使用")
            save.click()
            expect(modal).to_contain_text("已保存触发条件")
            expect(save).to_be_disabled()
            assert patches==[{"trigger":"整理文档时使用"}]*2
            field.fill("不保存")
            btn(modal,"关闭").click()
            btn(modal,"放弃并关闭").click()
            expect(modal).to_have_count(0)
            detail("skill:3")
            expect(modal).to_contain_text("正在读取详情")
            assert len(delayed)==1
            btn(modal,"关闭").click()
            expect(modal).to_have_count(0)
            detail("skill:2")
            btn(modal,"重试").click()
            expect(field).to_have_value("匹配当前项")
            request,stale=delayed.pop()
            request.fulfill(json=stale)
            page.wait_for_timeout(250)
            expect(field).to_have_value("匹配当前项")
            expect(modal).not_to_contain_text("旧项不可见")
            page.keyboard.press("Escape")
            expect(modal).to_have_count(0)
            print("skill identity checks, trigger-only mock save/retry, discard and preview passed",flush=True)
            btn(root,"连接器 2").click()
            detail("connector:7")
            expect(modal).to_contain_text("https://example.invalid")
            expect(modal.locator("li")).to_have_count(12)
            expect(modal).to_contain_text("缓存工具 · 309")
            search=modal.get_by_label("筛选工具")
            search.fill("_308")
            expect(modal.locator("li")).to_have_count(1)
            expect(modal).to_contain_text("列举_308")
            page.set_viewport_size({"width":640,"height":660})
            page.emulate_media(color_scheme="dark",reduced_motion="reduce")
            page.evaluate("""()=>{document.documentElement.dataset.theme="dark";
                document.documentElement.style.setProperty("--ui-font-size","18px");}""")
            page.wait_for_timeout(520)
            check("connector")
            search.fill("")
            expect(modal.locator("li")).to_have_count(12)
            check("tools")
            btn(modal,"刷新工具").click()
            expect(btn(modal,"确认刷新")).to_be_visible()
            btn(modal,"取消").click()
            btn(modal,"启用").click()
            expect(btn(modal,"确认启用")).to_be_visible()
            btn(modal,"取消").click()
            btn(modal,"关闭").click()
            expect(modal).to_have_count(0)
            detail("connector:8")
            expect(modal).to_contain_text("尚未缓存工具清单")
            expect(btn(modal,"删除")).to_have_count(0)
            btn(modal,"关闭").click()
            print("tool window, safe endpoint, blank tools, builtin policy and cancelled activation/refresh passed",flush=True)
            btn(root,"添加").click()
            page.get_by_text("技能仓库（Git 同步导入）",exact=True).click()
            btn(modal,"重试").click()
            expect(modal.locator("li")).to_have_count(12)
            modal.get_by_label("技能仓库地址").fill("https://example.invalid/synthetic")
            expect(btn(modal,"添加")).to_be_enabled()
            btn(modal,"移除仓库").first.click()
            expect(btn(modal,"确认移除")).to_be_visible()
            btn(modal,"取消").click()
            check("repository")
            btn(modal,"关闭").click()
            btn(root,"添加").click()
            page.get_by_text("技能仓库（Git 同步导入）",exact=True).click()
            expect(modal).to_contain_text("正在读取仓库")
            btn(modal,"关闭").click()
            btn(root,"添加").click()
            page.get_by_text("技能仓库（Git 同步导入）",exact=True).click()
            expect(modal.locator("li")).to_have_count(12)
            request,stale=delayed.pop()
            request.fulfill(json=stale)
            page.wait_for_timeout(230)
            expect(modal.locator("li")).to_have_count(12)
            expect(modal).not_to_contain_text("旧仓库不可见")
            btn(modal,"关闭").click()
            btn(root,"添加").click()
            page.get_by_text("导入技能（本地目录 / md）",exact=True).click()
            market=page.locator(".wb-market-modal")
            expect(btn(market,"导入")).to_be_disabled()
            btn(market,"取消").click()
            assert reads==["id=1","id=3","id=2","id=2","id=7","id=8","repos","repos","repos","repos"],reads
            assert not errors and not blocked,(errors,blocked)
            print("repository read failure/retry, bounded rows, cancellation and import handoff passed",flush=True)
        except Exception:
            print("errors",errors[:4],"blocked",blocked[:4],"reads",reads,flush=True)
            page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            browser.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out.resolve())
