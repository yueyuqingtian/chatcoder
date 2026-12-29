"""侧栏焦点在 718→640 变为 inert 时移交 main，不抢正文中已聚焦的控件。"""
from pathlib import Path
from playwright.sync_api import sync_playwright,expect
from argparse import ArgumentParser
from urllib.parse import urlsplit,unquote
import runpy,re,json

api=runpy.run_path(str(Path(__file__).with_name("workbench.browser.py")))["api"]
p=ArgumentParser()
p.add_argument("dist",type=Path)
p.add_argument("out",type=Path)
args=p.parse_args()
dist=args.dist.resolve()
errors=[]
def intercept(r):
    u=urlsplit(r.request.url)
    if r.request.method!="GET" or u.hostname!="local.ui":
        errors.append(u.path[:90])
        return r.abort()
    if u.path.startswith("/api/"):return r.fulfill(json=api(u.path,False))
    path=(dist/unquote(u.path.lstrip("/"))).resolve()
    if path.is_relative_to(dist) and path.is_file():return r.fulfill(path=path)
    return r.abort()

with sync_playwright() as pw:
    browser=pw.chromium.launch(headless=True)
    page=browser.new_page(viewport={"width":718,"height":700},service_workers="block")
    page.route(re.compile("^https?://"),intercept)
    page.route_web_socket(re.compile("^wss?://"),lambda _:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:110]))
    page.goto("https://local.ui/index.html",timeout=90000)
    field=page.locator(".es-composer textarea").first
    field.fill("保留光标")
    field.evaluate("el=>el.setSelectionRange(0,2)")
    def resize(w):
        page.set_viewport_size({"width":w,"height":700})
        page.wait_for_timeout(420)
    resize(640)
    expect(field).to_be_focused()
    assert field.evaluate("el=>[el.selectionStart,el.selectionEnd]")==[0,2]
    resize(718)
    page.get_by_role("button",name="连接模型",exact=True).click()
    menu=page.locator(".wb-settings")
    menu.locator(".wb-settings-search input").press("ArrowDown")
    expect(menu.locator("button[data-page]").first).to_be_focused()
    resize(640)
    target=page.evaluate("()=>document.activeElement.tagName")
    state={"from":718,"to":640,"homeKeptSelection":True,"leftTo":target,"errors":errors}
    args.out.mkdir(exist_ok=True,parents=True)
    (args.out/"narrow-focus.json").write_text(json.dumps(state,indent=2),encoding="utf8")
    print(state)
    assert target=="MAIN" and not errors
    browser.close()