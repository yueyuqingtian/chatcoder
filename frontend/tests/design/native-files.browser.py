"""纯 Vue 文件树与预览：使用隔离 HTTP 响应，禁止外网、业务写入和真实用户数据。"""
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
    def file(name,kind="file"):return {"path":base+"/"+name,"name":name.split("/")[-1],"type":kind}
    lines=[file("docs","dir"),*[file("file-%04d.md"%i) for i in range(5000)]]
    saved=[]
    wide="long_file_line_"*100
    def respond(method,path,q,data):
        if path=="/projects/1/files/create" and method=="POST":
            assert data==dict(path="新笔记.md",type="file",session_id=1),data
            saved.append(data);lines.append(file(data["path"]))
            return dict(ok=True,path=base+"/"+data["path"],relative_path=data["path"],type="file")
        if path in ("/preview/children","/preview/resource"):
            assert q.get("session_id")==["1"] and q.get("project_id")==["1"],q
            value=q.get("path",[""])[0].replace("\\","/")
            if path.endswith("/children"):
                if value.endswith("docs"):return dict(path=base+"/docs",children=[file("docs/inbox.md")])
                return dict(path=base,children=lines)
            content="读到："+value+("\n\t"+wide if value.endswith("file-4999.md") else "")
            return dict(path=base+"/"+value,name=value.split("/")[-1],content=content,kind="text",
                        size=len(content.encode("utf8")),truncated=False)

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
    p.route(re.compile("^http://127[.]0[.]0[.]1:19991/api/(?:preview/|projects/1/files/)"),handle)
    p.goto("http://local.ui/index.html",timeout=60000)
    p.locator('[data-session-id="1"] .desk-open').click()
    p.locator(".wc-slot-panel button").click()
    p.locator('.rp-launch [data-panel-key="files"]').press("Enter")
    root=p.locator(".ni-frame:not([hidden])")
    expect(root).to_have_count(1)
    p.set_viewport_size(dict(width=width,height=805 if width>720 else 680))
    p.wait_for_timeout(320)

    tree=root.get_by_role("tree",name="项目文件")
    rows=tree.get_by_role("treeitem")
    expect(tree).to_contain_text("file-0001.md")
    assert 5<rows.count()<=50
    tree.press("End")
    expect(tree).to_contain_text("file-4999.md")
    expect(tree).to_be_focused()
    assert tree.evaluate("""el=>{const t=document.getElementById(el.getAttribute("aria-activedescendant"));
        return t && t.textContent.includes('4999') && t.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom+1}""")
    steps.append({"dom":rows.count(),"entries":len(lines)})
    snap("end")
    tree.press("Enter")
    expect(root).to_contain_text("读到：file-4999.md")
    pre=root.locator(".ni-readable > pre")
    original=pre.text_content()
    assert original and original.endswith("\n\t"+wide)
    for state,expected in (("off","pre"),("on","pre-wrap"),("off","pre")):
        p.evaluate("v=>document.documentElement.dataset.codeWrap=v",state)
        assert pre.evaluate("e=>getComputedStyle(e).whiteSpace")==expected
        assert pre.evaluate("e=>e.scrollWidth>e.clientWidth+1")== (state=="off")
        assert pre.text_content()==original
    steps.append("wrap-geometry")
    snap("preview")
    p.keyboard.press("Escape")
    expect(tree).to_be_focused()
    tree.press("Home");tree.press("ArrowDown");tree.press("ArrowRight")
    expect(tree).to_contain_text("inbox.md")
    tree.press("ArrowDown");tree.press("Enter")
    expect(root).to_contain_text("读到：docs/inbox.md")
    p.keyboard.press("Escape");expect(tree).to_be_focused()
    tree.press("Home")
    root.get_by_role("button",name="新建文件",exact=True).click()
    name=p.get_by_role("textbox",name="名称",exact=True)
    name.fill("../out.md");name.press("Enter")
    expect(p.get_by_role("alert").filter(has_text="相对路径")).to_be_visible()
    assert not saved
    snap("guard")
    name.fill("新笔记.md");name.press("Enter")
    expect(tree).to_contain_text("新笔记.md")
    assert len(saved)==1
    snap("created")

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
