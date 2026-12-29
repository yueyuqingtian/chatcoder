"""炭墨主题对照。只运行静态 dist，录入合成数据，脚本不接触本机账号。"""
from argparse import ArgumentParser
import json,runpy
from pathlib import Path
from playwright.sync_api import sync_playwright

here=Path(__file__).resolve().parent
open_room=runpy.run_path(str(here/"room.browser.py"))["open_room"]
audit=runpy.run_path(str(here/"state.browser.py"))
PROBE,AUDIT=audit["PROBE"],audit["AUDIT"]

paint="""()=>{
 const css=getComputedStyle(document.documentElement);
 const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
 function hex(c){
   ctx.clearRect(0,0,1,1);ctx.fillStyle=c;ctx.fillRect(0,0,1,1);
   return '#'+Array.from(ctx.getImageData(0,0,1,1).data).map(n=>n.toString(16).padStart(2,'0')).join('')
     .replace(/^(.{6})ff$/,'$1');
 }
 const nodes=['.app-shell','.app-center','.app-main','.app-pane-left','.sidebar','.wb-primary .sb-nav-item.active',
  '.wb-settings .sb-nav-item.active','.composer-main','.wb-steps button:not([aria-current])','.ap-card',
  '.wb-appearance .ap-row','.wb-appearance .ap-group','.wb-setting-group','.co-menu-caption','.ui-menu-content'];
 const keys=['--color-background','--bg-panel','--bg-sidebar','--color-input','--color-card','--color-popover',
  '--shell-border','--sidebar-selected','--text-1','--text-2','--text-3','--color-primary','--text-prose'];
 const colors=Object.fromEntries(keys.map(k=>[k,hex(css.getPropertyValue(k))]));
 const view={};
 for(const q of nodes){
  const e=document.querySelector(q);
  if(!e||!e.clientWidth)continue;
  const c=getComputedStyle(e);
  view[q]=[hex(c.backgroundColor),hex(c.color),hex(c.borderTopColor)];
 }
 return {theme:document.documentElement.dataset.theme,world:document.documentElement.dataset.world,colors,view};
}"""


def capture(page,out,key,selector,button,baseline):
    scope=page.locator(selector).first
    scope.wait_for()
    el=page.locator(button).first
    el.wait_for()
    page.mouse.move(3,4)
    page.evaluate("document.activeElement?.blur()")
    page.wait_for_timeout(460)
    row=page.evaluate(paint)
    row["audit"]=scope.evaluate(AUDIT)
    assert row["audit"]["root"]<=1
    page.screenshot(path=str(out/(key+".png")))
    el.scroll_into_view_if_needed()
    row["idle"]=el.evaluate(PROBE)
    el.hover()
    page.wait_for_timeout(210)
    row["hover"]=el.evaluate(PROBE)
    page.mouse.move(3,4)
    page.keyboard.press("Tab")
    el.focus()
    page.wait_for_timeout(210)
    row["focus"]=el.evaluate(PROBE)
    assert row["focus"]["focus"] and row["focus"]["hit"],row["focus"]
    assert row["hover"]["hover"]
    assert row["idle"]["geometry"]==row["hover"]["geometry"]==row["focus"]["geometry"]
    if key.startswith("dark") and not baseline:
        colors=row["colors"]
        assert colors["--bg-panel"]=="#1e1e1e" and colors["--color-input"]=="#353535",colors
        assert row["view"][".app-center"][0]=="#1e1e1e",row["view"]
        assert colors["--color-card"]=="#2e2e2e" and colors["--color-popover"]=="#363636",colors
    print(key,row["view"],flush=True)
    return row


def run(dist,out,baseline):
    out.mkdir(parents=True,exist_ok=True)
    rows={}
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        for dark in [True,False]:
            page,errors,calls=open_room(b,dist,[],False,1440,900,sync_mode=False,workspace=False)
            scheme="dark" if dark else "light"
            page.emulate_media(color_scheme=scheme,reduced_motion="reduce")
            page.reload(timeout=90000)
            page.locator(".wb-home").wait_for()
            page.wait_for_function("v=>document.documentElement.dataset.theme===v",arg=scheme)
            def screen(part,selector,target):
                for w,h in [(1440,900),(640,660)]:
                    key=f"{scheme}-{part}-{w}"
                    page.set_viewport_size({"width":w,"height":h})
                    rows[key]=capture(page,out,key,selector,target,baseline)
                    (out/"colors.json").write_text(json.dumps(rows,indent=2,ensure_ascii=False),encoding="utf8")
                page.set_viewport_size({"width":1440,"height":900})
                page.wait_for_timeout(400)
            screen("home",".wb-home",".wb-steps button[aria-current]")
            page.locator(".wb-home .wb-steps button[aria-current]").click()
            nav=page.locator(".wb-settings")
            nav.locator('[data-page="appearance"]').click()
            screen("appearance",".wb-appearance",".wb-appearance button[aria-pressed=true]")
            nav.locator('[data-page="collaboration"]').click()
            screen("settings",".wb-collaboration",".wb-collaboration button[aria-pressed=true]")
            assert not errors and not any(x["method"]!="GET" for x in calls),errors
            page.close()
        b.close()


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--baseline",action="store_true")
    a=parser.parse_args()
    run(a.dist,a.out,a.baseline)
