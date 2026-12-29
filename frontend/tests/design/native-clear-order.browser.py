"""Check reduced motion on first settings open and after opening the inspector. No network, user data, or real IPC."""
from argparse import ArgumentParser
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
import runpy, json

HERE = Path(__file__).resolve().parent
T = runpy.run_path(str(HERE / "native-tools.browser.py"))
N = T["B"]
P, M = N["P"], N["M"]

def exercise(browser, args, report, inspector):
    p = browser.new_page(viewport=dict(width=1390, height=870), color_scheme="dark", service_workers="block")
    p.set_default_timeout(6500)
    try:
        original = T["MOCK"]
        T["install"].__globals__["MOCK"] = original + ";\n" + P["data_script"]("pets")
        T["install"](p, args, report)
        T["install"].__globals__["MOCK"] = original
        p.add_init_script("""localStorage.setItem('chatcoder.ui-prefs', JSON.stringify({language:"zh",globalFontSize:18}));""")
        M["install"](p, "reduce")
        p.goto("http://local.ui/index.html", timeout=40000)
        p.locator('[data-session-id="1"] .desk-open').press("Enter")
        if inspector:
            toggle=p.locator(".wc-slot-panel button")
            toggle.press("Enter")
            expect(p.locator(".rp-launch")).to_be_visible()
            toggle.press("Enter")
            expect(toggle).to_have_attribute("aria-expanded","false")
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        p.locator('.wb-settings button[data-page="pets"]').press("Enter")
        field=p.get_by_label("搜索本机宠物",exact=True)
        expect(field).to_be_visible()
        field.scroll_into_view_if_needed()
        p.wait_for_timeout(400)
        M["reset"](p)
        field.fill("demo-1")
        expect(p.locator(".ui-page [data-installed]")).to_have_count(1)
        p.wait_for_timeout(500)
        field.fill("")
        expect(p.locator(".ui-page [data-installed]")).to_have_count(8)
        p.wait_for_timeout(500)
        motion=M["hit"](p,"pets",None,"reduce")
        style=field.evaluate("""input=>{
            const nodes=[...input.closest('.n-input').querySelectorAll('.n-base-clear__clear,.n-base-clear__placeholder')];
            return {clear:nodes.map(el=>[el.className,getComputedStyle(el).transitionDuration]),
              css:[...document.styleSheets].map(s=>s.href).filter(s=>s&&/inspector-[^/]+\\.css/.test(s)).map(s=>s.split('/').pop())}
        }""")
        row=dict(inspectorFirst=inspector,style=style,elapsed=motion["longestMs"],
           events=[e for e in motion["events"] if e["event"]=="transitionend" and "n-base-clear" in e["el"]])
        row["passed"]=row["elapsed"]<=1.1 and bool(style["clear"])
        report["cases"].append(row)
        print(row,flush=True)
    finally:
        p.close()

def run(args):
    assert __debug__
    args.dist=args.dist.resolve(strict=True)
    assert not args.out.resolve().is_relative_to(args.dist)
    def fingerprint():
        return dict(build=N["bind"](args.dist), driver=N["digest"](Path(__file__)),fixture=N["digest"](Path(T["__file__"])))
    report=dict(source=fingerprint(),cases=[],blocked=[],reads=[],errors=[],passed=False)
    args.out.mkdir(exist_ok=False,parents=True)
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for first in (False,True):
                exercise(b,args,report,first)
            b.close()
        assert fingerprint()==report["source"] and not report["blocked"] and not report["errors"]
        report["passed"]=all(r["passed"] for r in report["cases"])
        assert report["passed"],"Reduced motion must not depend on opening the inspector"
    finally:
        (args.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    run(cli.parse_args())
