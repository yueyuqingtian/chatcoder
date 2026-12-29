"""常规发行入口的资料读取交互。外部地址、网络写入和桌面调用均不可用。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
import json
import re
import runpy

from playwright.sync_api import expect, sync_playwright


tests=Path(__file__).parent
walk=runpy.run_path(str(tests/"preferences-walk.browser.py"))
shot,digest=walk["shot"],walk["digest"]
examples=[
    "项目文档统一使用简体中文，保留必要的英文技术名词。",
    "新增过渡效果需同时适配减弱动效和关闭动效。",
    "界面标签以业务名称为准，不显示内部字段名。",
    "清单按最后更新时间排序，筛选条件变更时回到第一页。",
    "日期选择器应保留键盘选择和清空操作。",
]
subjects=["检查首页排版","上周迭代总结","订单筛选修复","表格行高调整","翻译词条核对"]
tags=["global","project","session"]


def route(r,dist,calls,errors):
    url=urlsplit(r.request.url)
    params=parse_qs(url.query)
    if url.hostname=="local.ui" and r.request.method=="GET":
        if params.get("include_archived")==["true"] and url.path in ("/api/projects","/api/sessions"):
            calls.append([url.path,params])
            if url.path=="/api/projects":
                return r.fulfill(json=[{"id":i+41,"name":name,"archived":True,"path":"D:/sample/"+folder}
                                       for i,(name,folder) in enumerate([("资料整理","notes"),("新书预览","reading")])])
            return r.fulfill(json=[{"id":i+24,"title":label,"status":"archived","project_id":41}
                                   for i,label in enumerate(subjects)])
        if url.path in ("/api/memories/counts","/api/memories"):
            calls.append([url.path,params])
            if url.path.endswith("/counts"):
                return r.fulfill(json={"all":60,"global":20,"project":20,"session":20})
            rows=[dict(id=i+1,scope=tags[i//20],text=f"{i+1:02d}  "+examples[i%5]*(4 if i%2 else 1),
                       kind=["fact","decision","convention"][i%3],usage_count=22-i%21,candidate=i==1,
                       generated_at="2026-12-10T05:00:00Z",session_id=123) for i in range(60)]
            if "scope" in params:rows=[item for item in rows if item["scope"]==params["scope"][0]]
            return r.fulfill(json=rows)
        if url.path=="/api/desktop/status":
            calls.append([url.path,params])
            return r.fulfill(json={"core_found":False,"running":False})
    return walk["settings_route"](r,dist,calls,errors)


def anchor(rail):
    return rail.evaluate("""el=>{
      const y=el.getBoundingClientRect().top;
      const first=[...el.querySelectorAll(".mr-row")].find(e=>e.getBoundingClientRect().bottom>y+1);
      return {row:first.querySelector(".mr-text").innerText.slice(0,2),offset:Math.round(first.getBoundingClientRect().top-y),
              height:el.scrollHeight,visible:el.clientHeight};
    }""")


def memory(page,view,out,results):
    rail=view.locator(".mr-scroll")
    expect(view.locator(".mr-row")).to_have_count(30)
    shot(page,out,"memory-list")
    if results["before"]:return
    rail.evaluate("e=>e.scrollTop=e.querySelectorAll('.mr-row')[8].getBoundingClientRect().top-e.getBoundingClientRect().top+8")
    collapsed=anchor(rail)
    button=view.locator(".mr-expand")
    button.press("Enter")
    expect(button).to_have_attribute("aria-pressed","true")
    expanded=anchor(rail)
    shot(page,out,"memory-full")
    button.press("Space")
    expect(button).to_have_attribute("aria-pressed","false")
    restored=anchor(rail)
    results["positions"]=[collapsed,expanded,restored]
    assert expanded["height"]>collapsed["height"]>collapsed["visible"]
    for item in [expanded,restored]:
        assert item["row"]==collapsed["row"] and abs(item["offset"]-collapsed["offset"])<=1
    view.locator(".mr-row").first.locator(".n-checkbox").click()
    expect(view.get_by_role("button",name="删除所选",exact=True)).to_be_enabled()
    view.get_by_role("button",name="清空选择",exact=True).press("Enter")
    expect(button).to_be_focused()
    expect(view.locator(".mr-selected")).to_have_count(0)
    view.locator(".mr-scopes .n-button").nth(2).click()
    expect(view.locator(".mr-row")).to_have_count(20)
    expect(view.locator(".mr-text").first).to_contain_text("21")
    results["memoryFocus"]=True


def archive(page,view,out,results):
    rows=view.locator(".ar-row")
    expect(rows).to_have_count(7)
    shot(page,out,"archive-list")
    if results["before"]:return
    bar=view.locator(".ar-filter")
    expect(bar.get_by_role("button")).to_have_count(3)
    select=view.get_by_role("button",name="全选搜索结果",exact=True)
    restore=view.get_by_role("button",name="批量恢复",exact=True)
    remove=view.get_by_role("button",name="批量删除",exact=True)
    select.press("Enter")
    expect(view.get_by_text("共 7 项 · 已选 7 项",exact=True)).to_be_visible()
    expect(remove).to_be_enabled()
    bar.locator('[data-filter="projects"]').press("Enter")
    expect(rows).to_have_count(2)
    expect(restore).to_be_disabled()
    expect(remove).to_be_disabled()
    bar.locator('[data-filter="sessions"]').press("Space")
    expect(rows).to_have_count(5)
    view.get_by_role("textbox",name="搜索归档").fill("订单")
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text("订单筛选修复")
    bar.locator('[data-filter="projects"]').press("Enter")
    expect(view.get_by_text("没有匹配的归档项目。",exact=True)).to_be_visible()
    bar.locator('[data-filter="all"]').press("Enter")
    expect(rows).to_have_count(1)
    expect(remove).to_be_disabled()
    shot(page,out,"archive-filter")
    results["archiveCounts"]=[7,2,5,1,0,1]


def desktop(page,view,out,results):
    expect(view.get_by_text("未找到内核",exact=True)).to_be_visible()
    expect(view.get_by_role("button",name="立即检测",exact=True)).to_be_disabled()
    if not results["before"]:expect(view.locator(".dp-access .wb-setting-group")).to_have_count(2)
    shot(page,out,"desktop-status")
    results["unavailable"]=True


def main(args):
    dist=args.dist.resolve(strict=True)
    assert __debug__ and not (dist/"performance.html").exists()
    out=args.out.resolve()
    out.mkdir(parents=True,exist_ok=False)
    calls,errors=[],[]
    results=dict(before=args.before,index=digest(dist/"index.html"),script=digest(Path(__file__)),
                 base=digest(tests/"preferences-walk.browser.py"),errors=errors)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1390,"height":870},service_workers="block",reduced_motion="reduce",color_scheme="light")
        page.set_default_timeout(8500)
        page.route(re.compile(r"^https?://"),lambda r:route(r,dist,calls,errors))
        page.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
        page.on("pageerror",lambda err:errors.append(str(err)[:180]))
        try:
            page.goto("https://local.ui/index.html",timeout=90000)
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            for key,check in (("desktop",desktop),("memory",memory),("archive",archive)):
                page.locator('.wb-settings button[data-page="'+key+'"]').click()
                check(page,page.locator(".wb-"+key),out,results)
                print(key,"ok",flush=True)
            assert not errors and results["index"]==digest(dist/"index.html")
            if not args.before:
                assert sum(1 for name,params in calls if name=="/api/memories")==2
                assert sum(1 for name,params in calls if "include_archived" in params)==2
            results["passed"]=True
        except Exception:
            page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            results["shots"]={f.name:digest(f) for f in sorted(out.glob("*.png"))}
            (out/"collection.json").write_text(json.dumps(results,ensure_ascii=False),encoding="utf8")
            browser.close()


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--before",action="store_true")
    main(parser.parse_args())
