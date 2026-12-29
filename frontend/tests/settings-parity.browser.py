"""普通包设置页双入口。只汇报可见页面标题、控件与渲染区，不将页面可达当作功能全通过。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy
from playwright.sync_api import expect, sync_playwright

api = runpy.run_path(str(Path(__file__).resolve().with_name("workbench.browser.py")))["api"]
keys = set(("models general appearance extensions subagents workflows collaboration rules policy scheduled "
            "hooks memory usage diagnostics about index archive worktrees pets desktop playground").split())


def inspect(browser,dist,legacy,reference=None):
    page=browser.new_page(viewport={"width":1390,"height":850},service_workers="block",reduced_motion="reduce")
    page.set_default_timeout(16000)
    errors,other,calls=[],[],[]
    def serve(req):
        u=urlsplit(req.request.url)
        if u.hostname!="local.ui":
            errors.append("unexpected host "+u.hostname)
            return req.abort()
        if u.path.startswith("/api/"):
            if req.request.method!="GET":
                other.append([req.request.method,u.path])
                return req.fulfill(status=403,json={"detail":"离线矩阵不开放操作"})
            calls.append(u.path)
            return req.fulfill(json=api(u.path,False))
        item=(dist/unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        return req.fulfill(path=item)
    page.route(re.compile(r"^https?://"),serve)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:160]))
    page.goto("http://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    if legacy:
        page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        nav=page.locator(".settings-sidebar .sb-list button.sb-nav-item")
    else:
        page.get_by_role("button",name="连接模型",exact=True).click()
        nav=page.locator(".wb-settings button[data-page]")
    expect(nav).to_have_count(21)
    labels=nav.evaluate_all("els=>els.map(e=>[e.dataset.page, e.innerText.trim()])")
    if legacy:
        observed=[r[1] for r in labels]
        assert sorted(observed)==sorted(reference),observed
    else:
        reference={label:key for key,label in labels}
        assert len(reference)==21 and set(reference.values())==keys
    reports={}
    for i,(_,label) in enumerate(labels):
        current=reference[label]
        action=nav.nth(i)
        action.click()
        expect(action).to_have_attribute("aria-current","page")
        page.locator(".settings-loading").wait_for(state="hidden")
        page.wait_for_timeout(270)
        body=page.locator(".app-main .ui-page").last
        body.wait_for()
        page.wait_for_function("()=>document.querySelector('.app-main .ui-page-cards')?.children.length>0")
        stats=body.evaluate("""e=>{
          const content=e.querySelector('.ui-page-cards');
          const title=e.querySelector('.ui-page-title')?.innerText.trim();
          const rows=Array.from(content.querySelectorAll('*'));
          const marked=rows.map(row=>Array.from(row.classList).find(k=>k.startsWith('wb-'))).filter(Boolean);
          return {title, controls:content.querySelectorAll("button,input,textarea,select,[role=switch]").length,
            region:marked[0]||null, textLength:content.innerText.trim().length,
            boundary:content.innerText.includes("此面板出现异常"),width:e.clientWidth,overflow:e.scrollWidth-e.clientWidth};
        }""")
        assert stats["title"] and not stats["boundary"] and (stats["textLength"] or stats["controls"]), (current,stats)
        assert stats["overflow"]<=1,(current,stats)
        reports[current]={"label":label,**stats}
        print(("legacy" if legacy else "vue"),current,stats["title"],stats["controls"],stats["region"],flush=True)
    assert not errors and not other,(errors,other)
    page.close()
    return reference,reports


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    dist=args.dist.resolve()
    assert (dist/"index.html").is_file() and not (dist/"performance.html").exists()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True)
        labels,new=inspect(browser,dist,False)
        _,old=inspect(browser,dist,True,labels)
        assert new.keys()==old.keys()==keys
        for key in keys:assert old[key]["title"]==new[key]["title"],key
        result={key:{"vue":new[key],"legacy":old[key]} for key in sorted(keys)}
        (args.out/"result.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        browser.close()
