"""逐页改版对照：普通包真实设置入口，完全合成数据。只读，不启用操作系统能力。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import sync_playwright, expect


TESTS = Path(__file__).resolve().parents[1]
EDGES = runpy.run_path(str(TESTS/"design-support"/"settings-edges.browser.py"))
USAGE = runpy.run_path(str(TESTS/"usage.browser.py"))
ROUTES = "general appearance usage pets desktop memory diagnostics archive playground about".split()
SELECTORS = {"general": ".gen-groups", "appearance": ".ap-worlds", "usage": ".ua-trend",
             "playground": ".pg-start"}
WIDTHS = [(1390,870), (960,760), (640,680), (390,720), (320,650)]


def digest(file):
    return sha256(file.read_bytes()).hexdigest()


def settings_route(r, dist, calls, errors):
    url = urlsplit(r.request.url)
    if url.hostname!="local.ui" or r.request.method!="GET":
        errors.append(["not local read", r.request.method, url.path])
        return r.abort()
    if url.path.startswith("/api/"):
        args = parse_qs(url.query)
        calls.append([url.path,args])
        if url.path=="/api/usage/records":
            return r.fulfill(json=USAGE["records"](int(args["page"][0])))
        if url.path.startswith("/api/usage/"):
            return r.fulfill(json=USAGE["stats"](int(args.get("days",["7"])[0])))
        return r.fulfill(json=EDGES["source"]["api"](url.path,False))
    item = (dist/unquote(url.path.lstrip("/"))).resolve()
    return r.fulfill(path=item) if item.is_relative_to(dist) and item.is_file() else r.abort()


def shot(page,out,name):
    page.mouse.move(1,1)
    page.wait_for_timeout(130)
    page.screenshot(path=str(out/(name+".png")))


def guides(p,root,name,out):
    links = root.locator(".pref-guide [data-jump]")
    keys = links.evaluate_all("els=>els.map(e=>e.dataset.jump)")
    assert keys == (["appearance","index","skills"] if name=="appearance"
                    else ["desktop","chat","models","policy"]) or name=="general" and keys==["desktop","chat","models","policy","project"]
    for i,key in enumerate(keys):
        links.nth(i).press("Enter")
        target = root.locator('[data-chapter="'+key+'"]')
        expect(target).to_be_focused()
        expect(target).to_be_in_viewport(ratio=.9)
        up = target.locator("..").locator(".pref-top")
        expect(up).to_be_visible()
        if key in ("models","index"):shot(p,out,name+"-detail")
        up.press("Enter")
        expect(links.first).to_be_focused()
        expect(links.first).to_be_in_viewport(ratio=.9)
    if name=="appearance":
        cards = root.get_by_role("radio")
        expect(cards).to_have_count(6)
        expect(root.locator(".ap-mascot svg")).to_have_count(6)
        expect(root.locator(".ap-preview")).to_be_visible()
        expect(root.locator(".ap-preview figcaption")).to_contain_text("石墨")
    return keys


def reset_filter(p, root, out, calls):
    count = lambda: sum(1 for name,_ in calls if name.startswith("/api/usage/"))
    start = count()
    root.locator(".ua-provider").click()
    p.locator(".n-base-select-option").get_by_text("第二工坊",exact=True).last.click()
    expect(root.locator(".ua-metric")).to_have_count(6)
    assert count() == start+1 and [q for path,q in calls if path.startswith("/api/usage/")][-1]["provider"]==["第二工坊"]
    shot(p,out,"usage-filter")
    root.locator(".ua-reset").press("Enter")
    expect(root.locator(".ua-actions [aria-pressed=true]")).to_be_focused()
    expect(root.locator(".ua-reset")).to_have_count(0)
    expect(root.locator(".ua-metric")).to_have_count(6)
    assert count() == start+2 and not [q for path,q in calls if path.startswith("/api/usage/")][-1].get("provider")
    assert root.locator(".ua-ratio").count() == 2
    root.locator(".ua-actions [aria-pressed=false]").first.press("Enter")
    root.get_by_text("合成调用 0",exact=True).wait_for()
    expect(root.locator(".ua-record-summary")).to_be_visible()
    shot(p,out,"usage-records")
    assert count()==start+3
    return {"providerAndResetReads":2,"recordReads":1,"focusRestored":True}


def run(args):
    dist, out = args.dist.resolve(), args.out.resolve()
    assert __debug__ and (dist/"index.html").is_file()
    assert not (dist/"performance.html").exists()
    out.mkdir(parents=True,exist_ok=False)
    calls,errors = [],[]
    check = {"before":args.before,"index":digest(dist/"index.html"),"font":args.font,"dark":args.dark,
             "lang":args.lang,"reduced":True,"views":{},"actions":{},"errors":errors}
    scripts = [Path(__file__),TESTS/"design-support"/"settings-edges.browser.py",TESTS/"settings-parity.browser.py",
               TESTS/"usage.browser.py",TESTS/"workbench.browser.py"]
    check["sources"] = {f.name:digest(f) for f in scripts}
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        p=browser.new_page(viewport=dict(width=1390,height=870), service_workers="block",
                           color_scheme="dark" if args.dark else "light", reduced_motion="reduce")
        p.set_default_timeout(12000)
        p.route(re.compile(r"^https?://"),lambda r:settings_route(r,dist,calls,errors))
        p.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
        p.on("pageerror",lambda err:errors.append(str(err)[:140]))
        prefs=json.dumps(dict(globalFontSize=args.font,language=args.lang))
        p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(prefs)+");")
        try:
            p.goto("https://local.ui/index.html",timeout=90000)
            p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            nav = p.locator(".wb-settings button[data-page]")
            expect(nav).to_have_count(21)
            for tab in args.pages:
                p.set_viewport_size(dict(width=1390,height=870))
                link = p.locator('.wb-settings button[data-page="'+tab+'"]')
                link.click()
                expect(link).to_have_attribute("aria-current","page")
                root = p.locator(".app-main .ui-page").last
                root.locator(SELECTORS.get(tab,".wb-"+tab)).first.wait_for()
                p.wait_for_function("document.fonts.status==='loaded'")
                p.mouse.move(1,1)
                for w,h in WIDTHS:
                    p.set_viewport_size(dict(width=w,height=h))
                    p.wait_for_timeout(330)
                    key = tab+"-"+str(w)
                    measure = root.evaluate(EDGES["SCAN"])
                    check["views"][key] = measure
                    assert measure["font"].strip()==str(args.font)+"px"
                    assert p.evaluate("document.documentElement.dataset.theme")==("dark" if args.dark else "light")
                    assert p.evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches")
                    if w in (1390,320) or not measure["ok"]:shot(p,out,key)
                    if not args.before:assert measure["ok"],(key,measure)
                if not args.before:
                    p.set_viewport_size(dict(width=1390,height=870))
                    p.wait_for_timeout(350)
                    if tab in ("general","appearance"):
                        n=len(calls)
                        check["actions"][tab] = guides(p,root,tab,out)
                        assert len(calls)==n
                    elif tab=="usage":
                        check["actions"][tab] = reset_filter(p,root,out,calls)
                print(tab,"5 widths",check["actions"].get(tab,""),flush=True)
            assert not errors, errors
            assert digest(dist/"index.html")==check["index"] and all(digest(f)==check["sources"][f.name] for f in scripts)
            check["passed"] = True
        except Exception:
            p.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            check["shots"] = {f.name:digest(f) for f in sorted(out.glob("*.png"))}
            (out/"walk.json").write_text(json.dumps(check,ensure_ascii=False), encoding="utf8")
            browser.close()


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--pages",nargs="+",choices=ROUTES,default=ROUTES)
    parser.add_argument("--before",action="store_true")
    parser.add_argument("--font",type=int,choices=(14,18),default=14)
    parser.add_argument("--lang",choices=("en","zh"),default="zh")
    parser.add_argument("--dark",action="store_true")
    run(parser.parse_args())
