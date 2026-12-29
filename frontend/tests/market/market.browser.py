"""合成市场：真实构建产物 + 内存分页、延期响应。安装、扫描、打开三方站点与写请求始终阻断。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs,unquote,urlsplit
import re
import runpy
from playwright.sync_api import sync_playwright,expect

base=runpy.run_path(str(Path(__file__).parents[1]/"workbench.browser.py"))["api"]
def item(kind,n):
    title=f"样本 {n:04}"
    return {"kind":kind,"id":kind+":"+str(n),"name":kind+"-"+str(n),"displayName":title,
            "descriptionZh":"用于核对分页、筛选和显示状态。","author":"离线样本","version":"1.2.3",
            "category":"写作","categoryCode":"writing","featured":n%3==0,
            "downloads":13244,"tags":["排版","核对"],"skills":["句读","缩进"],
            "installed":n<2,"enabled":n==1,"installKind":"installed" if n<2 else "remote",
            "localId":n if n<2 else None,"group":"builtin" if n==0 else "local" if n==1 else None,
            "source":"builtin" if n==0 else "local" if n==1 else "market"}

def result(q):
    kind=q["kind"]
    page=int(q.get("page",1))
    count=1200 if kind=="plugin" else 8
    cats=[dict(code="writing",label="写作",count=count)]+[dict(code=f"topic-{i}",label=f"分组 {i}",count=1) for i in range(26)]
    first=(page-1)*40
    if q.get("keyword"):
        page=1
        rows=[dict(item(kind,84),displayName="匹配："+q["keyword"])]
        count=1
    elif q.get("category","").startswith("topic-"):
        page=1
        rows=[dict(item(kind,45),displayName="筛选后")]
        count=1
    elif q.get("sort")=="new" and kind=="plugin":
        page=1
        rows=[item(kind,i) for i in range(count)]
        rows[3]["displayName"]="很长的名称和作者标签"*18
        rows[3]["author"]="很长的作者名称"*10
        rows[3]["descriptionZh"]="文案"*150
    else:
        rows=[item(kind,i) for i in range(first,min(count,first+40))]
        if page==2:rows.insert(0,item(kind,39))
    return {"items":rows,"categories":cats,"marketUrl":"","degraded":kind=="skill","total":count,
            "page":page,"lastPage":1 if q.get("sort")=="new" else (count+39)//40}

def button(root,name):
    return root.get_by_role("button",name=name,exact=True)

def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    errors,blocked,queries,delayed=[],[],[],[]
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui" or req.method!="GET":
            blocked.append((req.method,u.hostname,u.path))
            return r.abort()
        if u.path.startswith("/api/"):
            if u.path=="/api/market/browse":
                q={key:values[-1] for key,values in parse_qs(u.query).items()}
                queries.append(q)
                if q.get("keyword")=="旧查询":
                    delayed.append((r,result(q)))
                    return
                return r.fulfill(json=result(q))
            return r.fulfill(json=base(u.path,True))
        asset=(dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=asset) if asset.is_relative_to(dist) and asset.is_file() else r.abort()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1440,"height":900},service_workers="block")
        page.route(re.compile("^https?://"),route)
        page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
        page.on("pageerror",lambda e:errors.append(str(e)[:180]))
        page.on("console",lambda m:errors.append(m.text[:180]) if m.type=="error" else None)
        page.set_default_timeout(9000)
        try:
            page.goto("http://local.ui/index.html",timeout=90000)
            page.locator('.wb-primary [data-nav="skills"]').click()
            p=page.locator(".market-panel")
            toolbar=p.locator(".wb-market-topbar")
            kinds=toolbar.get_by_role("group",name="拓展类型")
            rows=p.locator(".wb-market-grid .mkt-card")
            cats=p.get_by_role("group",name="分类")
            query=toolbar.get_by_label("搜索市场",exact=True)
            modal=page.locator(".wb-market-modal")
            expect(rows).to_have_count(40,timeout=20000)
            expect(rows.first).to_contain_text("样本 0000")
            page.screenshot(path=str(out/"market.png"))
            button(rows.first,"查看详情 · 样本 0000").press("Enter")
            expect(modal).to_contain_text("句读、缩进")
            expect(button(modal,"卸载")).to_have_count(0)
            page.keyboard.press("Escape")
            expect(modal).to_have_count(0)
            button(rows.nth(1),"查看详情 · 样本 0001").click()
            expect(button(modal,"停用")).to_be_enabled()
            button(modal,"卸载").click()
            page.locator(".ui-dialog-footer").get_by_text("取消",exact=True).click()
            expect(modal).to_contain_text("样本 0001")
            page.keyboard.press("Escape")
            expect(modal).to_have_count(0)
            button(rows.nth(2),"查看详情 · 样本 0002").click()
            expect(button(modal,"安装到本机")).to_be_enabled()
            page.screenshot(path=str(out/"detail.png"))
            button(modal,"取消").click()
            print("installed, uninstalled and protected details, modal Escape + confirmation cancel passed",flush=True)
            scroll=p.locator(".market-scroll")
            scroll.evaluate("el=>el.scrollTop=el.scrollHeight")
            expect(rows.first).to_have_attribute("aria-setsize","80")
            assert len([q for q in queries if q.get("page")=="2"])==1
            scroll.evaluate("el=>el.scrollTop=0")
            button(cats,"全部").press("End")
            expect(button(cats,"分组 25")).to_be_focused()
            button(cats,"分组 25").press("Enter")
            expect(rows).to_have_count(1)
            expect(rows).to_contain_text("筛选后")
            button(cats,"分组 25").press("Home")
            button(cats,"全部").press("Enter")
            expect(rows).to_have_count(40)
            button(p,"最新").click()
            expect(rows.first).to_have_attribute("aria-setsize","1200")
            assert rows.count()<120
            rows.first.locator(".wb-market-detail").press("End")
            tail=button(p,"查看详情 · 样本 1199")
            expect(tail).to_be_focused()
            expect(tail).to_be_in_viewport()
            tail.press("Home")
            expect(button(p,"查看详情 · 样本 0000")).to_be_focused()
            print("page deduplication, category keyboard, sorting, bounded window and first/last focus passed",flush=True)
            query.fill("旧查询")
            for _ in range(20):
                if delayed:break
                page.wait_for_timeout(70)
            assert len(delayed)==1
            query.fill("项目文档")
            expect(rows).to_have_count(1)
            expect(rows).to_contain_text("匹配：项目文档")
            request,old=delayed.pop()
            request.fulfill(json=old)
            page.wait_for_timeout(160)
            expect(rows).to_contain_text("匹配：项目文档")
            query.press("Escape")
            expect(query).to_have_value("")
            button(toolbar,"安装插件").click()
            local=modal.get_by_label("本地目录（需包含 plugin.json）")
            remote=modal.get_by_label("或 Git 仓库地址")
            expect(button(modal,"安装")).to_be_disabled()
            local.fill("D:/sample/site")
            expect(button(modal,"安装")).to_be_enabled()
            remote.fill("https://example.invalid/nonexistent")
            expect(local).to_have_value("")
            button(modal,"取消").click()
            button(kinds,"插件").press("ArrowRight")
            expect(rows).to_have_count(8)
            expect(p.locator(".market-degraded")).to_be_visible()
            button(toolbar,"导入技能").click()
            button(modal,"复制到应用目录").click()
            expect(button(modal,"复制到应用目录")).to_have_attribute("aria-pressed","true")
            button(modal,"取消").click()
            button(kinds,"连接器").click()
            expect(p.locator(".market-group-title")).to_have_count(3)
            expect(p.locator(".market-group-title")).to_have_text(["内置","本机已安装","市场精选"])
            print("late response, Escape, typed import forms, degraded state and connector grouping passed",flush=True)
            button(kinds,"插件").click()
            expect(rows.first).to_have_attribute("aria-setsize","1200")
            for width,height in ((1000,820),(718,760),(640,680)):
                page.set_viewport_size({"width":width,"height":height})
                page.emulate_media(reduced_motion="reduce",color_scheme="dark")
                page.evaluate("""()=>{
                  document.documentElement.dataset.theme='dark';
                  document.documentElement.style.setProperty('--ui-font-size','18px');
                }""")
                page.wait_for_timeout(640)
                dims=p.evaluate("""el=>[el.scrollWidth-el.clientWidth,
                  ...[...el.querySelectorAll('.mkt-topbar,.market-scroll,.mkt-filters,.wb-market-grid,.mkt-card,.mkt-card-foot')]
                  .filter(x=>x.clientWidth).map(x=>x.scrollWidth-x.clientWidth)]""")
                assert max(dims)<=2,(width,dims[:18])
                assert 0<rows.count()<120
                page.screenshot(path=str(out/f"dark-{width}.png"))
            p.locator('.wb-market-detail[data-at="3"]').press("Enter")
            expect(modal).to_be_visible()
            page.wait_for_timeout(280)
            body=modal.locator(".n-card-content,.n-card__content")
            assert body.evaluate("e=>e.scrollHeight>e.clientHeight")
            body.evaluate("e=>e.scrollTop=e.scrollHeight")
            for target in (button(modal,"取消"),button(modal,"安装到本机")):
                assert target.evaluate("""e=>{
                  const r=e.getBoundingClientRect();
                  return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
                }""")
            page.screenshot(path=str(out/"long-detail-640.png"))
            button(modal,"取消").click()
            assert not errors and not blocked,(errors,blocked)
            print("three dark 18px geometries, zero page errors or writes",flush=True)
        except Exception:
            print("errors",errors[:3],"blocked",blocked[:4],"queries",queries[-4:],flush=True)
            page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            browser.close()

if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    run(args.dist.resolve(),args.out)
