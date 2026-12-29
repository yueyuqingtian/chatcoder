"""同一组设置别名在 Vue 设置目录与全局命令间的往返。旧壳无目录检索，另由双壳命令回归覆盖。"""
from argparse import ArgumentParser
from pathlib import Path
import json,re,runpy
from urllib.parse import unquote,urlsplit
from playwright.sync_api import expect,sync_playwright

if not __debug__:raise SystemExit("不得关闭断言")
HERE=Path(__file__).resolve().parent
S=runpy.run_path(str(HERE/"settings-search.browser.py"))
G=S["COMMON"]


def inspect(a,b,en):
    p=b.new_page(viewport=dict(width=1390,height=820),reduced_motion="reduce",service_workers="block")
    p.set_default_timeout(7000)
    tag="en" if en else "zh"
    errors=[];missed=[];touched=0;visited=[]
    def serve(r):
        u=urlsplit(r.request.url)
        if u.netloc!="local.ui" or r.request.method!="GET":
            errors.append("nonlocal or write");return r.abort()
        if u.path.startswith("/api/"):return r.fulfill(json=S["BASE"]["api"](u.path,False))
        f=(a.dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=f) if f.is_relative_to(a.dist) and f.is_file() else r.abort()
    p.route(re.compile("^https?://"),serve)
    p.route_web_socket(re.compile("^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:135]))
    prefs=json.dumps(dict(language="en" if en else "zh",globalFontSize=18))
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(prefs)+");")
    p.goto("https://local.ui/index.html",timeout=90000)
    area=p.locator(".es-composer textarea").first
    search=p.locator(".wb-settings-search input")
    field=p.locator(".cmd-center input[role=combobox]")
    choices=p.locator(".wb-settings button[data-page]")
    try:
        area.wait_for()
        p.keyboard.press("Control+k")
        field.fill("版本")
        field.press("Enter")
        expect(choices).to_have_count(21)
        for key,old,zh,english,title,title_en,alias in S["ROWS"]:
            for text in dict.fromkeys((old,zh,english,title,title_en,alias)):
                search.fill(text)
                touched+=1
                item=p.locator(f'.wb-settings button[data-page="{key}"] .sb-nav-label')
                if item.all_text_contents()!=[english if en else zh]:missed.append([key,text])
                if text=="Model Management":
                    p.screenshot(path=str(a.out/(tag+"-models.png")))
        print(tag,touched,"mismatches",len(missed),missed[:5],flush=True)
        if not a.observe:
            assert not missed and touched==65
            for key,word in (("models","Model   Management"),("worktrees","git 分支"),("extensions","Git slot")):
                search.fill(word)
                expect(choices).to_have_count(1)
                expect(choices).to_have_attribute("data-page",key)
                search.press("ArrowDown");expect(choices).to_be_focused()
                choices.press("Enter")
                expect(choices).to_have_attribute("aria-current","page")
                title=next(r[5 if en else 4] for r in S["ROWS"] if r[0]==key)
                expect(p.locator(".app-main .ui-page-title").last).to_have_text(title)
                search.press("Escape");expect(choices).to_have_count(21)
                p.keyboard.press("Control+k")
                field.fill(word)
                options=p.locator(".cmd-center-list [role=option]").evaluate_all(S["OPTIONS"])
                wanted=next(r[3 if en else 2] for r in S["ROWS"] if r[0]==key)
                assert sum(o["label"]==wanted and o["hint"]==("Settings" if en else "设置") for o in options)==1
                field.press("Escape");expect(search).to_be_focused()
                visited.append(key)
        assert not errors,errors
        return dict(lang=tag,queries=touched,missed=missed,visited=visited)
    except Exception:
        p.screenshot(path=str(a.out/(tag+"-failure.png")))
        print(errors,visited,flush=True)
        raise
    finally:p.close()


def stamp(dist):
    paths=(HERE/"settings-search.browser.py",HERE/"ordinary-gate.py",HERE.parent/"workbench.browser.py",Path(__file__))
    return dict(build=G["manifest"](dist),inputs={f.name:G["digest"](f) for f in paths})


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--observe",action="store_true",help="只记录旧版失配，不作为通过依据")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(parents=True,exist_ok=False)
    initial=stamp(a.dist)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        results=[inspect(a,browser,en) for en in (False,True)]
        browser.close()
    assert initial==stamp(a.dist)
    shots={p.name:G["digest"](p) for p in sorted(a.out.glob("*.png"))}
    assert len(shots)==2
    (a.out/"routes.json").write_text(json.dumps(dict(**initial,observe=a.observe,results=results,shots=shots),
       ensure_ascii=False,indent=2),encoding="utf8")
