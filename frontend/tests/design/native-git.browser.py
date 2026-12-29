"""纯 Vue Git 视图、长补丁和暂存块：使用隔离 HTTP 响应，禁止外网、业务写入和真实用户数据。"""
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
    header="diff --git a/notes.md b/notes.md\n--- a/notes.md\n+++ b/notes.md\n"
    part="@@ -1 +1 @@\n-小结\n+执行记录\n"
    long="@@ -8,1 +8,400 @@\n-清单\n"+"".join("+任务 %03d\n"%n for n in range(400))
    writes=[]
    def respond(method,path,q,data):
        if method=="POST" and path in ("/git/stage-hunk","/git/unstage-hunk"):
            assert data.get("project_id")==data.get("session_id")==1,data
            assert data["patch"]==header+part
            writes.append(path);return dict(ok=True)
        if method!="GET":return
        assert q.get("session_id")==q.get("project_id")==["1"],q
        if path=="/git/status":
            out=T["content"](path,q)
            if len(writes)==1:out["staged"]=out.pop("unstaged");out["unstaged"]=[]
            return out
        if path=="/git/diff":
            return dict(path="notes.md",text=header+part+long,binary=False,new=False,truncated=False)
        day="2026-12-16T12:33:32Z"
        if path=="/git/log":return [dict(subject="合并记录",message="合并记录",sha="1"*40,short="1"*7,refs=[],author="李",date=day)]
        if path=="/git/branches":return dict(local=[dict(name="topic/qa",date=day,current=False)],remote=[])
        if path=="/git/stashes":return [dict(index=0,ref="stash@{0}",sha="1"*40,branch="main",message="待核意见",date=day)]
        return T["content"](path,q)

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
    p.route(re.compile("^http://127[.]0[.]0[.]1:19991/api/git/"),handle)
    p.goto("http://local.ui/index.html",timeout=60000)
    p.locator('[data-session-id="1"] .desk-open').click()
    p.locator(".wc-slot-panel button").click()
    p.locator('.rp-launch [data-panel-key="git"]').press("Enter")
    root=p.locator(".ni-frame:not([hidden])")
    expect(root).to_have_count(1)
    p.set_viewport_size(dict(width=width,height=805 if width>720 else 680))
    p.wait_for_timeout(320)

    def btn(name):return root.get_by_role("button",name=name,exact=True)
    def show():
        root.get_by_text("notes.md",exact=True).first.click()
        expect(root.locator(".ni-compare")).to_contain_text("执行记录")
    show()
    expect(btn("暂存块")).to_have_count(2)
    expect(btn("暂存块").last).to_be_disabled()
    assert root.locator(".ni-diff-line").count()<=240
    snap("short")
    root.get_by_role("button",name=re.compile("^再显示 ")).press("Enter")
    expect(root.locator(".ni-diff-line").last).to_contain_text("任务 399")
    expect(btn("暂存块").last).to_be_enabled()
    btn("暂存块").first.press("Enter")
    expect(root).to_contain_text("已暂存块")
    expect(root.locator(".ni-compare")).to_have_count(0)
    show()
    expect(btn("取消暂存块").first).to_be_enabled()
    snap("unstage")
    btn("取消暂存块").first.click()
    expect(root).to_contain_text("已取消暂存块")
    assert writes==["/git/stage-hunk","/git/unstage-hunk"]
    steps.append(writes)
    tabs=root.get_by_role("tablist",name="Git 视图")
    tabs.get_by_role("tab",name="更改").focus()
    for i,(key,text) in enumerate([("历史","合并记录"),("分支","topic/qa"),("贮藏","待核意见")]):
        p.keyboard.press("ArrowRight")
        sel=tabs.get_by_role("tab",name=key)
        expect(sel).to_be_focused()
        expect(sel).to_have_attribute("aria-selected","true")
        expect(root).to_contain_text(text)
        snap("tab-"+str(i))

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
