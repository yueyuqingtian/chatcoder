"""普通构建：大号字活动切换是否只露半行，项目搜索处于组词时 Esc 是否误关。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
api = runpy.run_path(str(HERE / "onboarding.browser.py"))["api"]
MEASURE = """() => {
  const q = s => document.querySelector(s);
  const hero = q('.wb-home .es-hero'), box = hero.getBoundingClientRect();
  const tabs = q('.wb-home .wb-activity-tabs'), r = tabs.getBoundingClientRect();
  const usable = btn => {
    const b = btn.getBoundingClientRect();
    return btn.contains(document.elementFromPoint(b.x + b.width/2, b.y + b.height/2))
      && b.top >= box.top-1 && b.bottom <= box.bottom+1 && b.height >= 24
      && b.left >= box.left-1 && b.right <= box.right+1 && btn.scrollWidth <= btn.clientWidth+1
  };
  const visible = Math.max(0, Math.min(box.bottom, r.bottom) - Math.max(box.top, r.top));
  return {
    range:[box.top, box.bottom], span:[r.top, r.bottom], height:r.height, shown:visible,
    checked:[...tabs.querySelectorAll('button')].every(usable),
    guide:[...document.querySelectorAll('.wb-home .wb-steps button')].every(usable),
    fits:document.documentElement.scrollWidth<=innerWidth+1 && hero.scrollWidth<=hero.clientWidth+1,
    scroll:hero.scrollTop
  };
}"""


def exercise(browser, args, result, lang):
    errors = result["errors"]
    page = browser.new_page(viewport={"width":320,"height":660}, service_workers="block",
                            reduced_motion="reduce", color_scheme="dark" if lang=="en" else "light")
    dist = args.dist.resolve()

    def route(req):
        r = req.request
        u = urlsplit(r.url)
        if u.hostname!="local.ui" or r.method!="GET":
            errors.append([r.method, u.path])
            return req.abort()
        if u.path.startswith("/api/"):
            if u.path in ("/api/providers","/api/models"):
                return req.fulfill(json=[])
            return req.fulfill(json=api(u.path,False))
        file = (dist/unquote(u.path.lstrip("/"))).resolve()
        return req.fulfill(path=file) if file.is_relative_to(dist) and file.is_file() else req.abort()

    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:180]))
    prefs=json.dumps(dict(language=lang,globalFontSize=18))
    page.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(prefs)+");")
    page.set_default_timeout(10000)
    page.goto("https://local.ui/index.html",timeout=90000)
    if args.css:page.add_style_tag(path=str(args.css))
    page.wait_for_function("document.fonts.status==='loaded' && document.querySelectorAll('.wb-activity-tabs button').length===2")
    for w,h in [(320,660),(320,740),(390,710),(510,660),(640,660),(960,760),(1400,900)]:
        name = f"{lang}-{w}x{h}"
        page.set_viewport_size({"width":w,"height":h})
        page.wait_for_timeout(290)
        row = result["samples"][name] = page.evaluate(MEASURE)
        row["ok"] = row["guide"] and row["fits"] and row["scroll"] == 0 and (
            row["shown"] <= 1 or (row["shown"] >= row["height"] - 1 and row["checked"]))
        print(name,row["ok"],row["shown"],row["height"],row["range"],flush=True)
        if w == 320 or not row["ok"]:
            page.screenshot(path=str(args.out / (name + ".png")))
    hero=page.locator(".wb-home .es-hero")
    for w,h in [(320,660),(320,740),(390,710)]:
        page.set_viewport_size({"width":w,"height":h})
        hero.evaluate("e=>e.scrollTop=e.scrollHeight")
        page.wait_for_timeout(250)
        row=page.evaluate(MEASURE)
        result["scrolled"][f"{lang}-{w}x{h}"]=row["checked"] and row["fits"]
        hero.evaluate("e=>e.scrollTop=0")
    button=page.locator(".wb-home .es-ws-trigger").first
    field=page.locator(".wb-home .cc-ws-pop input")
    for mode in ("composing","229","prevented"):
        button.click()
        field.wait_for()
        field.fill("保留组词")
        field.evaluate("""(input,mode)=>{
          const event=new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true,
              isComposing:mode==='composing',keyCode:mode==='229'?229:27});
          if (mode==='prevented') event.preventDefault();
          input.dispatchEvent(event);
        }""",mode)
        page.wait_for_timeout(320)
        opened=field.is_visible() and field.evaluate("e=>e===document.activeElement && e.value==='保留组词'")
        if field.is_visible():
            page.keyboard.press("Escape")
            field.wait_for(state="hidden")
        restored=button.evaluate("e=>e===document.activeElement")
        result["escape"][lang+"-"+mode]=bool(opened and restored)
        print(lang,mode,opened,restored,flush=True)
    page.close()


def main(args):
    assert (args.dist/"index.html").exists() and not (args.dist/"performance.html").exists()
    args.out.mkdir(parents=True, exist_ok=False)
    result = {"samples":{}, "scrolled":{}, "escape":{}, "nativeIme":False,"errors":[]}
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        for lang in ("zh","en"):
            exercise(b,args,result,lang)
        b.close()
    (args.out/"home-edges.json").write_text(json.dumps(result,indent=2),encoding="utf-8")
    assert not result["errors"]
    bad=[k for k,v in result["samples"].items() if not v["ok"]]
    if not args.before:
        assert not bad and all(result["scrolled"].values()),(bad,result["scrolled"])
        assert all(result["escape"].values()), result["escape"]


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--css",type=Path,help="仅供诊断，不作为普通包验收")
    cli.add_argument("--before",action="store_true")
    main(cli.parse_args())
