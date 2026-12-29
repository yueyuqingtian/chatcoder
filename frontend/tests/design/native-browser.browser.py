"""纯 Vue 浏览器主窗口、书签与标签；模拟地址和服务，所有外部请求均拦截。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import expect,sync_playwright
import json,re,runpy

HERE=Path(__file__).resolve().parent
T=runpy.run_path(str(HERE/"native-tools.browser.py"))
bind,digest=T["bind"],T["digest"]
def exercise(p,a,result,width,guest):
    p.set_default_timeout(6000)
    if guest:T["install"].__globals__["MOCK"]=T["MOCK"]+";window.chatcoderAPI.browserAgentPrepare=async()=>({ok:true});"
    T["install"](p,a,result)
    entries=[dict(id=1,url="https://example.invalid/one",title="离线书签",folder="演练")]
    visited=[]
    def vault(r):
        u=urlsplit(r.request.url)
        method=r.request.method
        headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
            "access-control-allow-methods":"GET,POST,OPTIONS,DELETE"}
        if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        saved=u.path.startswith("/api/browser/bookmarks")
        data=entries if saved else visited
        def ok(value):return r.fulfill(json=value,headers=headers)
        if method=="GET":return ok(dict(items=data,total=len(data),folders=[]))
        if method=="POST":
            row={"id":len(data)+1,**r.request.post_data_json}
            data.append(row)
            return ok(dict(ok=True,item=row,created=True,ignored=False))
        if method=="DELETE":
            ident=int(u.path.split("/")[-1])
            data[:]=[item for item in data if item["id"]!=ident]
            return ok(dict(ok=True))
        result["blocked"].append(u.path)
        r.abort()
    p.route(re.compile("^http://127[.]0[.]0[.]1:19991/api/browser/"),vault)
    hits=[]
    def site(r):
        hits.append(r.request.url)
        r.fulfill(content_type="text/html",body="<html><title>station</title><p>fixture</p></html>")
    p.route(re.compile("^https://example[.]invalid/"),site)
    p.goto("http://local.ui/index.html",timeout=60000)
    p.locator('[data-session-id="1"] .desk-open').click()
    p.locator(".wc-slot-panel button").click()
    p.locator('.rp-launch [data-panel-key="browser"]').press("Enter")
    root=p.locator(".ni-browser")
    bar=root.get_by_role("textbox",name="网址或搜索")
    def btn(name):return root.get_by_role("button",name=name,exact=True)
    expect(btn("离线书签")).to_be_visible()
    p.set_viewport_size(dict(width=width,height=805 if width>720 else 680))
    p.wait_for_timeout(370)
    def snap(name):
        p.wait_for_timeout(150)
        p.screenshot(path=str(a.out/f"{width}-{name}.png"))
        delta=root.evaluate("e=>Math.max(...[e,e.querySelector('.bp-toolbar')].map(n=>n.scrollWidth-n.clientWidth))")
        assert delta<=1,delta
    snap("library")
    for value in ["file:///demo.txt","app://microapp/public", "https://a:b@example.invalid/"]:
        bar.fill(value)
        bar.press("Enter")
        expect(root.get_by_role("alert")).to_be_visible()
        expect(root.locator(".ni-web-page")).to_have_count(0)
    assert not hits
    btn("离线书签").click()
    panel=root.locator(".ni-web-page")
    expect(panel).to_have_count(1)
    if guest:
        expect(root.locator("webview")).to_have_attribute("partition","persist:native-browser")
        assert not panel.get_attribute("preload") and not panel.get_attribute("nodeintegration")
        assert not hits
        return
    expect(panel).to_have_attribute("sandbox","allow-scripts allow-forms")
    expect(bar).to_have_value("https://example.invalid/one")
    bar.fill("https://example.invalid/two")
    bar.press("Enter")
    expect(btn("后退")).to_be_enabled()
    btn("后退").click()
    expect(bar).to_have_value("https://example.invalid/one")
    btn("前进").click()
    expect(bar).to_have_value("https://example.invalid/two")
    btn("收藏网页").click()
    expect(btn("查看书签")).to_be_visible()
    assert len(entries)==2
    btn("新建标签页").click()
    expect(bar).to_be_focused()
    expect(root.locator("[role=tab]")).to_have_count(2)
    before=len(hits)
    root.locator('[role=tab][aria-selected=true]').press("ArrowLeft")
    expect(bar).to_have_value("https://example.invalid/two")
    snap("retained")
    assert before==len(hits)
    root.locator('[role=tab][aria-selected=true] button').click()
    expect(root.locator("[role=tab]")).to_have_count(1)
    btn("恢复最近关闭的标签页").click()
    expect(bar).to_have_value("https://example.invalid/two")
    bar.fill("https://example.invalid/resume?token=test")
    bar.press("Enter")
    expect(btn("收藏网页")).to_be_disabled()
    bar.press("Control+h")
    expect(root.get_by_role("textbox",name="筛选历史")).to_be_visible()
    snap("history")
    assert visited and not any("token" in row["url"] for row in visited),visited
    btn("书签").click()
    bar2=root.get_by_role("textbox",name="筛选书签")
    bar2.fill("two")
    expect(root.locator(".ni-rows li")).to_have_count(1)
    btn("删除书签").click()
    p.get_by_role("button",name="取消",exact=True).click()
    assert len(entries)==2
    btn("删除书签").click()
    p.get_by_role("button",name="删除",exact=True).last.click()
    expect(root.get_by_text("没有匹配项",exact=True)).to_be_visible()
    assert len(entries)==1
    result.setdefault("browser",{})[str(width)]=dict(history=len(visited),visits=len(hits),saved=len(entries))
if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(parents=True,exist_ok=False)
    def signature():
        return dict(build=bind(a.dist),driver=digest(Path(__file__)),fixture=digest(Path(T["__file__"])))
    result=dict(passed=False,errors=[],blocked=[],reads=[],source=signature())
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        try:
            for w in (1390,320,640):
                p=b.new_page(viewport=dict(width=1460,height=840),service_workers="block",
                    color_scheme="dark" if w==320 else "light",reduced_motion="reduce" if w==320 else "no-preference")
                exercise(p,a,result,w,w==640)
                assert not result["errors"] and not result["blocked"],(result["errors"],result["blocked"])
                print(w,"ok",flush=True)
                p.close()
            assert signature()==result["source"]
            result["passed"]=True
        except Exception:
            if not p.is_closed():p.screenshot(path=str(a.out/"failure.png"))
            raise
        finally:
            b.close()
            result["shots"]={p.name:digest(p) for p in a.out.glob("*.png")}
            (a.out/"result.json").write_text(json.dumps(result,indent=2,ensure_ascii=False)+"\n",encoding="utf8")
