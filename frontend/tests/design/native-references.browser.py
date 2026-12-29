"""纯 Vue 引用传递：使用隔离 HTTP 响应，禁止外网、业务写入和真实用户数据。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import expect,sync_playwright
import json,re,runpy

HERE=Path(__file__).resolve().parent
T=runpy.run_path(str(HERE/"native-tools.browser.py"))
bind,digest=T["bind"],T["digest"]
def exercise(p,a,result,width,guest):
    p.set_default_timeout(7500)
    T["install"](p,a,result)
    steps=result.setdefault("events",{}).setdefault(str(width),[])
    def snap(key):
        p.wait_for_timeout(220)
        p.screenshot(path=str(a.out/(str(width)+"-"+key+".png")))
        steps.append(key)
        print(width,key,flush=True)
    base="D:/isolated-demo/1"
    files=[dict(path=base+"/"+n,name=n,type=k) for n,k in (("docs","dir"),("翻译.md","file"))]
    loaded=[]
    def respond(method,path,q,data):
        if method!="GET" or q.get("session_id")!=["1"] or q.get("project_id")!=["1"]:return
        if path=="/preview/children":return dict(path=base,children=files)
        if path=="/preview/resource":
            loaded.append(q.get("path"))
            return dict(path=base+"/翻译.md",name="翻译.md",kind="text",size=6,content="内容")

    def handle(r):
        u=urlsplit(r.request.url)
        headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
            "access-control-allow-methods":"GET,POST,OPTIONS,DELETE"}
        method=r.request.method
        if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        try:
            payload=respond(method,u.path[4:],parse_qs(u.query),r.request.post_data_json)
            if payload is not None:return r.fulfill(json=payload,headers=headers)
        except Exception as ex:result["errors"].append(repr(ex))
        result["blocked"].append([method,u.path])
        r.abort()
    p.route(re.compile("^http://127[.]0[.]0[.]1:19991/api/preview/"),handle)
    p.goto("http://local.ui/index.html",timeout=60000)
    p.locator('[data-session-id="1"] .desk-open').click()
    p.locator(".wc-slot-panel button").click()
    p.locator('.rp-launch [data-panel-key="files"]').press("Enter")
    root=p.locator(".ni-frame:not([hidden])")
    expect(root).to_have_count(1)
    p.set_viewport_size(dict(width=width,height=805 if width>720 else 680))
    p.wait_for_timeout(320)

    tree=root.get_by_role("tree",name="项目文件")
    box=p.locator(".native-composer .composer-input")
    expect(tree).to_contain_text("翻译.md")
    def attach(label):
        p.locator(".n-dropdown-option").filter(has_text="引用到对话").click()
        expect(p.locator(".native-composer .n-tag").filter(has_text=label)).to_have_count(1)
        expect(box).to_be_focused()
        if width==320:expect(root).not_to_be_visible()
        snap("ref-"+str(len(steps)))
    def reopen():
        if not root.is_visible():p.locator(".wc-slot-panel button").click()
        expect(tree).to_be_visible()
    tree.get_by_text("docs",exact=True).click(button="right")
    attach("@docs/")
    assert not loaded
    reopen()
    tree.press("End");tree.press("Shift+F10")
    attach("@翻译.md")
    assert not loaded
    reopen()
    tree.get_by_text("翻译.md",exact=True).click()
    expect(root.locator(".ft-preview")).to_contain_text("内容")
    root.get_by_role("button",name="预览文件操作").click()
    attach("@翻译.md")
    assert loaded==[["翻译.md"]],loaded
    expect(p.locator(".native-composer .n-tag")).to_have_count(2)
    expect(box).to_have_value("")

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
            for w in (1390,320):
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
