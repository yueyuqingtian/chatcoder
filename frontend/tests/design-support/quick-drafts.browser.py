"""plan-20261216-qa-onboarding：快捷示例只填入，不替用户提交、移除附件或覆盖既有草稿。"""
from argparse import ArgumentParser
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright

api = runpy.run_path(str(Path(__file__).resolve().parents[1]/"workbench.browser.py"))["api"]
PROMPTS = {
    "zh": [
        "帮我梳理项目结构、主要入口和本地启动步骤。",
        "帮我审查当前未提交的改动，按影响列出可能的问题和改进建议。",
        "根据当前改动找出未覆盖的边界情况，补充相应的测试。",
    ],
    "en": [
        "Explain the project structure, entry points, and how to run it locally.",
        "Review uncommitted changes. List potential issues and improvements in order of impact.",
        "Find edge cases missing from the current test coverage and add tests for them.",
    ],
}
SAMPLE = """root => {
  const b = root.querySelectorAll("button");
  const rect = x => x.getBoundingClientRect();
  return {plugin:root.dataset.plugin, overflow:document.documentElement.scrollWidth-innerWidth,
    lineCount: new Set(Array.from(b, x => Math.round(rect(x).top))).size,
    rows:Array.from(b, x=>{
      const r=rect(x);
      return {label:x.innerText.trim(), hit:x.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2)),
        clipped:x.scrollWidth>x.clientWidth+2 || x.scrollHeight>x.clientHeight+3, height:r.height,
        title:x.hasAttribute("title"), focus:x===document.activeElement, icon:!!x.querySelector("svg path[d]")};
    })};
}"""


def case(browser, dist, out, name, lang, legacy, contrast, width):
    page = browser.new_page(viewport={"width":width,"height":660 if width<1000 else 840},
                            service_workers="block",color_scheme="dark" if lang=="en" else "light",
                            reduced_motion="reduce" if contrast else "no-preference")
    if contrast:
        page.emulate_media(forced_colors="active")
    errors, writes, uploads = [], [], []
    def intercept(route):
        req = route.request
        u = urlsplit(req.url)
        if u.hostname != "local.ui":
            errors.append("非本地资源")
            return route.abort()
        if u.path == "/api/upload" and req.method == "POST":
            uploads.append(1)
            return route.fulfill(json=dict(file_id="draft",filename="notes.txt",path="draft/notes.txt",
                url="/api/uploads/draft/notes.txt",size=13,mime_type="text/plain",type="text"))
        if req.method != "GET":
            writes.append([req.method,u.path])
            return route.abort()
        if u.path.startswith("/api/"):
            return route.fulfill(json=api(u.path,True))
        f = (dist/unquote(u.path.lstrip("/"))).resolve()
        if not f.is_relative_to(dist) or not f.is_file():
            return route.abort()
        return route.fulfill(path=f)
    page.route(re.compile(r"^https?://"),intercept)
    page.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:200]))
    page.set_default_timeout(8400)
    cfg = json.dumps(dict(globalFontSize=18 if lang=="en" or contrast else 14,language=lang))
    page.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(cfg)+");")
    page.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    host = page.locator(".es-starters")
    field = page.locator(".es-composer textarea").first
    field.wait_for(timeout=30000)
    page.wait_for_timeout(370)
    buttons = host.get_by_role("button")
    assert buttons.count()==3
    baseline = host.evaluate(SAMPLE)
    assert (baseline.get("plugin")=="task-starters") is not legacy
    assert not baseline["overflow"] and all(r["hit"] and r["height"]>=24 and not r["clipped"]
        and not r["title"] and r["icon"] for r in baseline["rows"]),baseline
    page.screenshot(path=str(out/(name+"-initial.png")))
    host.evaluate("e=>{window.qaFirst=e.querySelector('button')}")
    draft = "先阅读，不动文件。" if lang=="zh" else "Read only."
    field.fill(draft)
    page.locator(".es-composer input[type=file]").first.set_input_files(
        dict(name="notes.txt",mimeType="text/plain",buffer=b"example notes"))
    attached = page.locator(".es-composer").get_by_text("notes.txt",exact=True).first
    attached.wait_for()
    first = buttons.first
    first.focus()
    if not legacy:
        label = "仅填入，不发送" if lang=="zh" else "Insert without sending"
        tip = page.get_by_text(label+" · "+PROMPTS[lang][0],exact=True).first
        tip.wait_for()
        assert first.get_attribute("aria-description")==label+" · "+PROMPTS[lang][0]
        page.screenshot(path=str(out/(name+"-preview.png")))
        page.keyboard.press("Escape")
        tip.wait_for(state="hidden")
        assert field.input_value()==draft
        assert first.evaluate("e=>e===document.activeElement")
    for i,prompt in enumerate(PROMPTS[lang]):
        button = buttons.nth(i)
        if i==0:
            page.keyboard.press("Enter")
        elif i==1:
            button.click()
        else:
            button.focus()
            page.keyboard.press("Space")
        draft += "\n"+prompt
        page.wait_for_function("""expected => {
          const f=document.activeElement;
          return f.matches('.es-composer textarea') && f.value===expected;
        }""", arg=draft)
        assert attached.is_visible()
        assert first.evaluate("e=>e===window.qaFirst")
        if i==0:
            for w in (718,1440,width):
                page.set_viewport_size({"width":w,"height":720})
                page.wait_for_timeout(180)
                view = host.evaluate(SAMPLE)
                assert not view["overflow"] and all(r["hit"] and not r["clipped"] for r in view["rows"]), view
                assert field.input_value()==draft
    page.wait_for_function("""expected => {
      const d=JSON.parse(localStorage.getItem("chatcoder.composer-drafts")||"{}").home;
      return d?.text===expected && d.attachments?.length===1;
    }""",arg=draft)
    page.screenshot(path=str(out/(name+"-complete.png")))
    assert uploads==[1] and not writes and not errors, (name,uploads,writes,errors)
    page.close()
    return dict(name=name,legacy=legacy,baseline=baseline,appended=3,uploads=len(uploads),writes=writes,errors=errors)


def run(args):
    dist, out = args.dist.resolve(),args.out.resolve()
    assert (dist/"index.html").is_file() and not (dist/"performance.html").exists()
    out.mkdir(exist_ok=True,parents=True)
    result = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for opts in [("standard","zh",False,False,1440),("english","en",False,False,640),
                     ("contrast","zh",False,True,718),("legacy","zh",True,False,640)]:
            row = case(browser,dist,out,*opts)
            result.append(row)
            print(row["name"],row["baseline"]["lineCount"],row["appended"],row["writes"],flush=True)
        browser.close()
    data = dict(index=sha256((dist/"index.html").read_bytes()).hexdigest(),results=result)
    (out/"quick-drafts.json").write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding="utf-8")


if __name__ == "__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    run(p.parse_args())
