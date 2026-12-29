"""已授权的本地前端验收：只在隔离内存返回合成条目。禁止外网、真实安装、真实命令或真实令牌。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit,parse_qs
import runpy,re,json
from playwright.sync_api import expect,sync_playwright

HERE=Path(__file__).resolve().parent
I=runpy.run_path(str(HERE/"native-inventory.browser.py"))
N=I["N"]
btn=I["btn"]
def market(p,record):
    def route(r):
        u=urlsplit(r.request.url)
        path=u.path
        if u.netloc!="127.0.0.1:19991" or not path.startswith("/api/"):return r.fallback()
        headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
          "access-control-allow-methods":"GET,POST,OPTIONS"}
        def ok(v):return r.fulfill(json=v,headers=headers)
        if r.request.method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        if r.request.method=="GET":
            if path=="/api/market/browse":
                q={k:v[0] for k,v in parse_qs(u.query).items()}
                record["pages"].append(q)
                page=int(q.get("page",1))
                kind=q["kind"]
                def row(i):
                    installed=i==1 and record["installed"]
                    return dict(id=kind+":example"+str(i),marketId="example"+str(i),kind=kind,name="example"+str(i),
                      displayName="项目记录 "+str(i),installed=installed,enabled=False,localName="example1" if installed else None,
                      description="合成示例。内容不从外部加载。" if i!=2 else "用于查看极长内容"*33,
                      tags=["测试"],author="测试工作室",featured=i%3==0,category="文档",categoryCode="docs",
                      installKind="market",version="1.0."+str(i))
                start=1 if page==1 else (page-1)*39+1
                items=[row(i) for i in range(start,start+40)]
                if "keyword" in q:items=[x for x in items if q["keyword"] in x["displayName"]]
                return ok(dict(ok=True,kind=kind,items=items,page=page,pageSize=40,lastPage=4,total=157,marketUrl="",
                    installedCount=int(record["installed"]),categories=[dict(code="docs",label="文档",count=157)]))
            if path=="/api/plugins/installed":
                return ok([dict(name="example1",installed=True,enabled=False)] if record["installed"] else [])
            if path=="/api/community/list":return ok(dict(enabled=False,stale=False,apps=[]))
            return r.fallback()
        if r.request.method=="POST" and path=="/api/market/install":
            data=r.request.post_data_json
            if data.get("kind")=="plugin" and data.get("ident")=="example1":
                record["installed"]=True
                record["writes"].append(path)
                return ok(dict(ok=True,name="example1",kind="plugin",enabled=False))
        if r.request.method=="POST" and path=="/api/mcp-servers":
            data=r.request.post_data_json
            if data.get("name")=="tiny" and data.get("is_active") is False:
                record["writes"].append(path)
                return ok(dict(id=73,name="tiny",is_active=False))
        return r.fallback()
    p.route(re.compile("^https?://"),route)

def probe(browser,a,width,rec):
    p=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",
      reduced_motion="reduce" if a.dark else "no-preference",color_scheme="dark" if a.dark else "light")
    def snap(tag):
        p.wait_for_timeout(250)
        p.screenshot(path=str(a.out/f"{width}-{tag}.png"))
        rec["steps"][tag]=p.evaluate("""()=>({outside:document.documentElement.scrollWidth-innerWidth,
          active:document.activeElement?.className,overflows:[...document.querySelectorAll('.market-panel,.market-scroll,.market-inner,.wb-market-topbar,.mkt-topbar-right,.wb-market-choice,.wb-market-modal,.wb-market-actions,.mkt-grid,.wb-mini-shelf,.mkt-card-ops')].filter(e=>e.offsetWidth&&e.scrollWidth-e.clientWidth>2).map(e=>[e.className,e.scrollWidth-e.clientWidth]),
          items:document.querySelectorAll('.mkt-card[role=listitem]').length})""")
        r=rec["steps"][tag]
        if r["outside"] or r["overflows"]:rec["errors"].append(["overflow",tag,r["overflows"]])
    def enter_market():
        p.keyboard.press("Control+k")
        field=p.locator(".cmd-center-input")
        expect(field).to_be_focused()
        field.fill("拓展市场")
        field.press("Enter")
        expect(p.locator(".market-panel")).to_be_visible()
    try:
        I["init"](p,a,rec)
        market(p,rec)
        p.keyboard.press("Escape")
        p.set_viewport_size(dict(width=width,height=730 if width<800 else 875))
        box=p.locator(".native-composer textarea:visible").first
        box.fill("保留我的草稿")
        enter_market()
        panel=p.locator(".market-panel")
        title=panel.locator(".wb-market-detail").first
        expect(title).to_contain_text("项目记录 1")
        snap("market")
        title.press("Enter")
        modal=p.locator(".wb-market-modal")
        expect(modal).to_contain_text("项目记录 1")
        snap("detail")
        p.once("dialog",lambda d:d.dismiss())
        btn(modal,"安装到本机").click()
        assert not rec["writes"]
        p.once("dialog",lambda d:d.accept())
        btn(modal,"安装到本机").click()
        expect(modal).to_have_count(0)
        expect(panel.locator(".mkt-card.is-installed")).to_have_count(1)
        assert rec["writes"]==["/api/market/install"]
        btn(panel,"文档").click()
        expect(title).to_be_visible()
        btn(panel,"最新").click()
        expect(title).to_be_visible()
        search=p.locator("input[aria-label=搜索市场]")
        search.fill("项目记录 3")
        expect(title).to_have_text("项目记录 3")
        assert any(row.get("sort")=="new" and row.get("category")=="docs" and row.get("keyword")=="项目记录 3" for row in rec["pages"])
        snap("filter")
        search.press("Escape")
        expect(search).to_have_value("")
        expect(title).to_have_text("项目记录 1")
        # 先等每次按需取回的唯一条目数；加载第 4 页不应把用户强行带到末项。
        for loaded in [79,118,157]:
            panel.locator(".market-scroll").evaluate("el=>el.scrollTop=el.scrollHeight")
            expect(panel.locator(".market-more")).to_contain_text(str(loaded))
            p.wait_for_timeout(150)
        panel.locator(".market-scroll").evaluate("el=>el.scrollTop=el.scrollHeight")
        assert max(int(row.get("page",1)) for row in rec["pages"])==4
        expect(panel.locator(".wb-market-detail").last).to_have_text("项目记录 157")
        snap("bottom")
        assert rec["steps"]["bottom"]["items"]<157
        btn(panel,"连接器").click()
        btn(panel,"添加连接器").click()
        area=p.locator("textarea[aria-label='MCP JSON 配置']")
        area.fill('{"tiny": {}, "broken": null}')
        btn(p,"确认导入").click()
        expect(p.locator(".market-form-error")).to_be_visible()
        assert len(rec["writes"])==1
        area.fill('{"mcpServers":{"tiny":{"url":"https://example.invalid","transport":"http"}}}')
        btn(p,"确认导入").click()
        expect(area).to_have_count(0)
        assert rec["writes"]==["/api/market/install","/api/mcp-servers"]
        btn(panel,"微应用").click()
        expect(panel.locator(".wb-mini-shelf")).to_contain_text("换算器")
        snap("micro")
        btn(panel,"注入到输入框").click()
        expect(box).to_have_value("保留我的草稿")
        expect(p.locator(".native-files .n-tag")).to_have_count(1)
        expect(p.locator(".native-files")).to_contain_text("@换算器")
        enter_market()
        btn(panel,"微应用").click()
        btn(panel,"注入到输入框").click()
        expect(p.locator(".native-files .n-tag")).to_have_count(1)
        expect(box).to_have_value("保留我的草稿")
        snap("chip")
        assert not p.evaluate("qaTerm.targets.length")
    except Exception as exc:
        rec["errors"].append(str(exc)[:480])
        snap("failure")
    finally:p.close()
    rec["passed"]=not rec["errors"] and not rec["blocked"]
    print(width,rec["passed"],rec["errors"][:3],rec["blocked"][:3],flush=True)

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--bound",action="store_true")
    cli.add_argument("--timeout",type=int,default=5500)
    cli.add_argument("--widths",type=int,nargs="+",default=[1390,320])
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    def inputs():
        return dict(graph=N["bind"](a.dist),scripts={Path(f).name:N["digest"](Path(f)) for f in [__file__,I["__file__"],I["T"]["__file__"]]})
    report=dict(source=inputs(),dark=a.dark,passed=False,rows={})
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for width in a.widths:
                rec=report["rows"][width]=dict(passed=False,errors=[],blocked=[],writes=[],pages=[],snapshots=[],installed=False,steps={})
                probe(b,a,width,rec)
            b.close()
        assert inputs()==report["source"] and all(r["passed"] for r in report["rows"].values())
        report["passed"]=True
    finally:
        report["shots"]={p.name:N["digest"](p) for p in a.out.glob("*.png")}
        (a.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
