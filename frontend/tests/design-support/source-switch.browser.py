"""四宽同一来源的真实开关轨道与键盘/鼠标回切；只写匿名内存假数据。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
import json,runpy,re
from playwright.sync_api import sync_playwright,expect

HERE=Path(__file__).resolve().parent
R=runpy.run_path(str(HERE/"registry-scenes.browser.py"))
G=runpy.run_path(str(HERE/"ordinary-gate.py"))
SNAP="""els=>els.map(e=>{
  const t=e.querySelector(".n-switch__rail")||e, rail=t.getBoundingClientRect(), r=e.getBoundingClientRect();
  const text=e.previousElementSibling.getBoundingClientRect();
  return {rail:rail.width,height:rail.height,width:r.width,boxH:r.height,role:e.getAttribute("role"),
    gap:r.left-text.right,hit:e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)),
    focus:document.activeElement===e,active:e.getAttribute("aria-checked")};
})"""


def run(browser,a):
    p,nav,cat,calls=R["prepare"](browser,a)
    p.set_default_timeout(9000)
    path="/api/settings/ai-rules"
    source=R["CATALOG"][path]
    changes=[]
    def route(r):
        u=urlsplit(r.request.url)
        if u.netloc=="local.ui" and u.path==path and r.request.method in ("PUT","PATCH","POST"):
            body=r.request.post_data_json
            if not isinstance(body.get("enabled_sources"),list):
                return r.abort()
            changes.append(body["enabled_sources"])
            rows=[dict(item,enabled=item["source"] in changes[-1]) for item in source["sources"]]
            return r.fulfill(json=dict(source,sources=rows))
        return r.fallback()
    p.route(re.compile(r"^https?://"),route)
    result={}
    try:
        R["enter"](p,nav,a,"rules")
        toggles=p.locator(".wb-rules .wr-source [role=switch]")
        expect(toggles).to_have_count(4)
        first=toggles.first
        saved=first.get_attribute("aria-checked")
        for w in [1390,640,390,320]:
            p.set_viewport_size(dict(width=w,height=740 if w<640 else 820))
            first.focus()
            p.keyboard.press("Shift+Tab")
            p.keyboard.press("Tab")
            expect(first).to_be_focused()
            p.wait_for_timeout(350)
            rows=result[str(w)]=toggles.evaluate_all(SNAP)
            print(w,len(rows),rows[0],flush=True)
            p.screenshot(path=str(a.out/f"switch-{w}.png"))
            assert rows[0]["hit"] and rows[0]["focus"]
        p.keyboard.press("Space")
        expect(first).not_to_have_attribute("aria-checked",saved)
        expect(first).to_be_enabled()
        first.click()
        expect(first).to_have_attribute("aria-checked",saved)
        expect(first).to_be_enabled()
        assert len(changes)==2 and changes[-1]!=changes[0]
        assert not cat.writes and not cat.blocked and not cat.errors
        return result,changes
    except Exception:
        p.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:p.close()


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--compare",choices=["before","after"])
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    a.legacy=False
    a.font=18 if a.dark else 14
    a.reduce=a.dark
    if not __debug__ or a.out.is_relative_to(a.dist) or (a.dist/"performance.html").exists():
        cli.error("仅接受普通构建和独立结果目录")
    a.out.mkdir(parents=True,exist_ok=False)
    b0=G["manifest"](a.dist)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        rows,changes=run(b,a)
        b.close()
    assert G["manifest"](a.dist)==b0
    widths=[r["rail"] for group in rows.values() for r in group]
    (a.out/"switch.json").write_text(json.dumps(dict(build=b0,rows=rows,changes=changes,compare=a.compare,
        script=G["digest"](Path(__file__)),shots={f.name:G["digest"](f) for f in a.out.glob("*.png")}),
        ensure_ascii=False,indent=2),encoding="utf8")
    if a.compare=="before":assert max(widths)-min(widths)>20
    if a.compare=="after":assert max(widths)-min(widths)<1 and max(widths)<=48
