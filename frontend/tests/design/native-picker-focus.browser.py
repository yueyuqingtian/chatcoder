"""Verify focus returns to the actual opener, independent of the project CRUD test.
Only synthetic UI, no real IPC, workspace, network or model.
"""
from argparse import ArgumentParser
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
import json, runpy

HERE = Path(__file__).resolve().parent
I = runpy.run_path(str(HERE.parent / "design-support/native-inventory.browser.py"))
N, T = I["N"], I["T"]

def case(b, args, width, row):
    dark = width in (640, 320)
    p = b.new_page(viewport=dict(width=1390, height=870), service_workers="block",
                   color_scheme="dark" if dark else "light",
                   reduced_motion="reduce" if dark else "no-preference")
    args.dark = dark
    N["REG"]["CATALOG"]["/api/sessions"] = []
    N["REG"]["CATALOG"]["/api/projects"] = [dict(id=1,name="主项目",path="D:/synthetic/main",archived=False)]
    original = T["MOCK"]
    T["MOCK"] += ";window.chatcoderAPI.selectDirectory=async()=>null;"
    try:
        I["init"](p, args, row)
        p.keyboard.press("Escape")
        p.keyboard.press("Control+n")
        p.set_viewport_size(dict(width=width, height=730))
        modal = p.locator(".desk-pick-modal")
        opener = p.locator(".wb-steps > button").nth(1)
        if not opener.count():
            p.locator(".wb-actions .wb-resume button").click()
        for key in ("cancel", "escape"):
            opener.press("Enter")
            path = modal.get_by_role("textbox",name="项目路径",exact=True)
            expect(path).to_be_focused()
            path.fill("D:/synthetic/draft")
            if key == "cancel":
                cancel = I["btn"](modal,"取消")
                for _ in range(7):
                    p.keyboard.press("Tab")
                    if cancel.evaluate("n=>n===document.activeElement"): break
                expect(cancel).to_be_focused()
                p.keyboard.press("Enter")
            else:
                p.keyboard.press("Escape")
            expect(modal).to_have_count(0)
            p.wait_for_timeout(250)
            state = opener.evaluate("""n=>{
              const a=document.activeElement, b=a.getBoundingClientRect();
              return {returned:n===a, tag:a.tagName, inert:!!a.closest('[hidden],[inert]'),
                visible:a.matches(':focus-visible'), clipped:Math.max(0,-b.left,b.right-innerWidth,-b.top,b.bottom-innerHeight)};
            }""")
            row[key] = state
            print(width,key,state,flush=True)
            p.screenshot(path=str(args.out / f"{width}-{key}.png"))
            if not state["returned"] or state["inert"] or state["clipped"]>1:
                row["errors"].append("opener not usable after "+key)
            assert not row["writes"],row["writes"]
    except Exception as exc:
        row["errors"].append(str(exc)[:400])
        p.screenshot(path=str(args.out / f"{width}-error.png"))
    finally:
        T["MOCK"] = original
        p.close()
    row["passed"] = not row["errors"] and not row["blocked"] and not row["writes"]

def run(args):
    args.dist = args.dist.resolve(strict=True)
    assert __debug__ and not args.out.resolve().is_relative_to(args.dist)
    args.out.mkdir(exist_ok=False, parents=True)
    def signature():
        return dict(build=N["bind"](args.dist),scripts={Path(f).name:N["digest"](Path(f))
           for f in [__file__,I["__file__"],T["__file__"],N["__file__"]]})
    report = dict(source=signature(),passed=False,rows={})
    try:
        with sync_playwright() as pw:
            b = pw.chromium.launch(headless=True)
            for w in (1390, 640, 390, 320):
                row = report["rows"][w] = dict(passed=False,errors=[],writes=[],blocked=[],snapshots=[])
                case(b, args, w, row)
            b.close()
        assert signature()==report["source"] and all(r["passed"] for r in report["rows"].values())
        report["passed"] = True
    finally:
        report["shots"]={f.name:N["digest"](f) for f in args.out.glob("*.png")}
        (args.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n", encoding="utf8")

if __name__=="__main__":
    cli = ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.set_defaults(bound=False,timeout=6500)
    run(cli.parse_args())
