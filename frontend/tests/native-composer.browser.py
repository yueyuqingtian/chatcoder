"""仅加载已审 Vue 目录和内存样例；不允许 API 写入或外部请求。"""
from pathlib import Path
from urllib.parse import unquote, urlsplit
from playwright.sync_api import sync_playwright
import hashlib
import json
import re
import runpy
import sys

if not __debug__:
    raise RuntimeError("需要开启断言")
dist=Path(sys.argv[1]).resolve(strict=True)
target=Path(sys.argv[2])
target.mkdir(parents=True,exist_ok=False)
manifest=json.loads((dist.parent/"native-graph.json").read_text(encoding="utf8"))
assert manifest["kind"]=="desktop-vue" and not manifest["react"]
for row in manifest["chunks"]:
    assert hashlib.sha256((dist/row["file"]).read_bytes()).hexdigest()==row["sha"]
base=runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
base["catalog"][30]=base["history"](30)
errors=[]
def route(r):
    u=urlsplit(r.request.url)
    if u.hostname!="local.ui" or r.request.method!="GET":
        errors.append((r.request.method,u.path))
        return r.abort()
    if u.path.startswith("/api/"):
        return r.fulfill(json=base["fixture"](u.path))
    f=(dist/unquote(u.path.lstrip("/"))).resolve()
    if f.is_relative_to(dist) and f.is_file():
        return r.fulfill(path=f)
    errors.append(u.path)
    return r.abort()
metrics="""el=>{
 const wrap=el.closest(".native-composer"),tool=wrap.querySelector(".native-compose-tools");
 const r=el.getBoundingClientRect(),w=wrap.getBoundingClientRect();
 const btn=wrap.querySelector(".composer-send"),b=btn?.getBoundingClientRect();
 const inside=b&&btn.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));
 return {h:r.height,line:parseFloat(getComputedStyle(el).lineHeight),scroll:el.scrollHeight,
   client:el.clientHeight,width:r.width,focus:document.activeElement===el,inside:!!inside,
   caret:el.selectionStart,mode:getComputedStyle(el).fieldSizing,
   spill:Math.max(document.documentElement.scrollWidth-innerWidth,tool.scrollWidth-tool.clientWidth),
   overflow:Math.max(w.x+w.width-innerWidth,-w.x,w.y+w.height-innerHeight)};
}"""
result={}
with sync_playwright() as pw:
    browser=pw.chromium.launch(headless=True)
    try:
        for width in (1360,640,390,320):
            page=browser.new_page(viewport={"width":width,"height":700},reduced_motion="reduce",service_workers="block")
            page.set_default_timeout(9000)
            page.route(re.compile("^https?://"),route)
            page.route_web_socket(re.compile("^wss?://"),lambda ws:None)
            page.on("pageerror",lambda e:errors.append(str(e)[:180]))
            page.on("console",lambda m:errors.append(m.text[:160]) if m.type=="error" else None)
            page.goto("https://local.ui/index.html")
            for routeName in ("home","chat"):
                if routeName=="chat":
                    toggle=page.locator(".wb-nav-cluster .sb-nav-arrow[aria-expanded]").first
                    if toggle.get_attribute("aria-expanded")=="false":
                        toggle.click()
                    page.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.click()
                    page.locator(".message-flow").first.wait_for()
                box=page.locator(".native-composer textarea").first
                box.wait_for()
                checks=[]
                for n in [1,2,4,8,48,1]:
                    value="\n".join("一行测试" for _ in range(n))
                    box.fill(value)
                    page.wait_for_timeout(100)
                    r=box.evaluate(metrics)
                    checks.append(r)
                    assert r["focus"] and r["caret"]==len(value),(width,routeName,r)
                    assert r["inside"] and r["spill"]<=1 and r["overflow"]<=1,(width,routeName,r)
                assert checks[2]["h"]>=checks[0]["h"]+checks[0]["line"]*1.7,checks
                assert abs(checks[3]["h"]-checks[4]["h"])<=1 and checks[4]["scroll"]>checks[4]["client"],checks
                assert abs(checks[-1]["h"]-checks[0]["h"])<=1,checks
                box.dispatch_event("keydown",{"key":"Enter","isComposing":True,"bubbles":True,"cancelable":True})
                box.press("Shift+Enter")
                assert box.input_value()=="一行测试\n"
                result[f"{routeName}-{width}"]=checks
                page.screenshot(path=str(target/f"{routeName}-{width}.png"))
            page.close()
        assert not errors,errors[:8]
    finally:
        browser.close()
        (target/"editor.json").write_text(json.dumps(dict(input=manifest["sourceSha256"],runs=result,errors=errors),ensure_ascii=False),encoding="utf8")
print("PASS",len(result),sum(map(len,result.values())),manifest["sourceSha256"])
