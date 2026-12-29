"""plan-20261216-letterpress：状态矩阵。仅使用本地合成数据、离线静态包与真实浏览器事件。
每个画面检查所有按钮边界，抽一个实际可交互部件测静置/悬停/键盘焦点。
颜色采样只覆盖扁平底色链，复杂图案、图像、伪元素和禁用态仍需看实屏。
"""
from argparse import ArgumentParser
import json
from pathlib import Path
import re
import runpy
from urllib.parse import urlsplit, unquote

from playwright.sync_api import sync_playwright

api = runpy.run_path(str(Path(__file__).resolve().parents[1] / "workbench.browser.py"))["api"]

# 只读隔离页面，避免强制状态模拟掩盖 CSS 选择器未命中的问题。
AUDIT = """root => {
 const visible = e => e.clientWidth>0 && e.clientHeight>0 &&
    getComputedStyle(e).visibility!=='hidden' && !e.closest('[inert],[aria-hidden=true],.es-badge-wrap')
 const actual = Array.from(root.querySelectorAll('button,[role=button],input,.cmd-center-item,.n-button__content')).filter(visible);
 const over = actual.filter(e => !(e instanceof HTMLInputElement) &&
   (e.scrollWidth-e.clientWidth>2 || e.scrollHeight-e.clientHeight>3));
 const shapes = actual.filter(e=>e.matches('[aria-checked=true],[aria-current],[aria-selected=true],[aria-pressed=true]'));
 const note = e => ({node: e.className, text:(e.innerText || e.ariaLabel || '').slice(0,36),
   size: [e.clientWidth,e.clientHeight], overflow:[e.scrollWidth-e.clientWidth,e.scrollHeight-e.clientHeight]});
 return {count:actual.length, clipped:over.slice(0,20).map(note), selected:shapes.slice(0,6).map(note),
   root:Math.max(document.documentElement.scrollWidth-innerWidth,root.scrollWidth-root.clientWidth),
   panel:Math.round(root.getBoundingClientRect().width),
   truncated:Array.from(root.querySelectorAll('.ar-label > strong,.ar-label > .print-line, .mr-text > span, .cmd-center-file-name'))
     .filter(e=>e.clientWidth && e.scrollWidth > e.clientWidth + 1).map(note),
   lang:document.documentElement.dataset.lang, font:getComputedStyle(document.documentElement).getPropertyValue('--ui-font-size')};
}"""

PROBE = """el => {
 const s=getComputedStyle(el), b=el.getBoundingClientRect();
 const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
 const colors=[];
 for(let t=el;t;t=t.parentElement) colors.unshift(getComputedStyle(t).backgroundColor);
 ctx.fillStyle=getComputedStyle(document.documentElement).colorScheme==='dark'?'#151515':'#fff';
 ctx.fillRect(0,0,1,1);
 function lum(){return ctx.getImageData(0,0,1,1).data.slice(0,3).reduce((v,c,i)=>{
   const p=c/255;return v+[.2126,.7152,.0722][i]*(p<=.04045?p/12.92:((p+.055)/1.055)**2.4)
 },0)}
 for(const c of colors){ctx.fillStyle=c;ctx.fillRect(0,0,1,1)}
 const l1=lum();ctx.fillStyle=s.color;ctx.fillRect(0,0,1,1);const l2=lum();
 const r=n=>Math.round(n*10)/10;
 const range=document.createRange(), w=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
 const boxes=[];
 while(w.nextNode()){
   if(!w.currentNode.nodeValue.trim() || w.currentNode.parentElement.closest('[aria-hidden=true],svg,style,script')) continue;
   range.selectNodeContents(w.currentNode);
   for(const rect of range.getClientRects()) if(rect.width>0 && rect.height>0) boxes.push(rect);
 }
 const ink=boxes.length?[Math.min(...boxes.map(x=>x.left))-b.left,b.right-Math.max(...boxes.map(x=>x.right)),
   Math.min(...boxes.map(x=>x.top))-b.top,b.bottom-Math.max(...boxes.map(x=>x.bottom))].map(r):[];
 const inWindow=b.top>=0 && b.bottom<=innerHeight+1 && b.left>=0 && b.right<=innerWidth+1;
 const center=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);
 return {geometry:[r(b.width),r(b.height),s.padding,s.borderWidth], ink,inWindow,hit:el.contains(center),
   bg:s.backgroundColor, color:s.color, outline:s.outline, shadow:s.boxShadow,
   contrast:r((Math.max(l1,l2)+.05)/(Math.min(l1,l2)+.05)),
   focus:el.matches(':focus-visible'),hover:el.matches(':hover'), checked:el.getAttribute('aria-checked')};
}"""

def run(dist, out, enlarged, dark, short):
    assert (dist / "index.html").is_file()
    out.mkdir(parents=True, exist_ok=True)
    rows, errors = {}, []
    long_name = "工作区调试及文档归档_"+"ChatCoder_Reference_Implementation"*6+"_最终版.vue"
    long_path = "D:/examples/资料目录/" + long_name

    def route(req):
        u = urlsplit(req.request.url)
        if u.hostname != "local.ui":
            return req.abort()
        if u.path.startswith("/api/"):
            payload = api(u.path, False)
            if enlarged:
                if u.path == "/api/settings":
                    payload["language"] = "en"
                elif u.path == "/api/projects" and "include_archived=true" in u.query:
                    payload = [dict(id=88, name=long_name, path=long_path, archived=True)]
                elif u.path == "/api/sessions" and "include_archived=true" in u.query:
                    payload = [dict(id=87, title=long_name, status="archived", project_id=88)]
                elif u.path == "/api/memories/counts":
                    payload = {"all":1, "project":0, "global":1, "session":0}
                elif u.path == "/api/memories":
                    payload = [dict(id=9, text=long_name, kind="fact", scope="global", candidate=False,
                                    usage_count=3, generated_at="2026-12-01T01:00:00Z")]
            return req.fulfill(json=payload)
        item = (dist / unquote(u.path.lstrip("/"))).resolve()
        if not item.is_relative_to(dist) or not item.is_file():
            return req.abort()
        return req.fulfill(path=item)

    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True)
        page = b.new_page(viewport={"width": 1440, "height": 900}, service_workers="block",
                          color_scheme="dark" if dark else "light", reduced_motion="reduce")
        page.route(re.compile(r"^https?://"), route)
        page.route_web_socket(re.compile(r"^wss?://"), lambda ws: None)
        page.on("pageerror", lambda e: errors.append(str(e)[:240]))
        page.set_default_timeout(6000)
        if enlarged:
            page.add_init_script("""localStorage.setItem('chatcoder.ui-prefs', JSON.stringify({
              language:'en',globalFontSize:18,sidebarIconSize:22
            }))""")
        page.goto("http://local.ui/index.html", timeout=90000)
        page.locator(".wb-home").wait_for(timeout=30000)

        def resize(w=1440, h=900):
            page.set_viewport_size({"width":w, "height":h})
            page.wait_for_timeout(165)

        def measure(key, root=".app-main", prefer=None):
            scope = page.locator(root).first
            scope.wait_for()
            page.wait_for_timeout(250)
            for w,h in [(1440,900),(860,780),(718,760),(640,660)]:
                resize(w,h)
                name = key + "-" + str(w)
                page.mouse.move(2, 2)
                page.evaluate("document.activeElement?.blur()")
                record = scope.evaluate(AUDIT)
                rows[name] = record
                picked = scope.locator(
                    ':is(button[aria-current=step],button[aria-current=page],button[aria-checked=true],button[aria-pressed=true],'
                    '[role=option][aria-selected=true],.mkt-cat.is-on):visible'
                )
                for j in range(min(4, picked.count())):
                    candidate = picked.nth(j)
                    if candidate.is_visible() and not candidate.evaluate("e=>!!e.closest('[aria-hidden=true],.es-badge-wrap')"):
                        record["selectedPaint"] = candidate.evaluate(PROBE)
                        break
                candidates = scope.locator(prefer or 'button:not(:disabled):visible, input:not(:disabled):visible, textarea:not(:disabled):visible, [role=button]:visible')
                target = None
                for i in range(min(candidates.count(),16)):
                    e = candidates.nth(i)
                    if e.is_visible() and e.is_enabled() and e.evaluate("x => x.tabIndex>=0 && !x.closest('[inert]')"):
                        target = e
                        break
                if target is None:
                    record["static"] = True
                else:
                    target.scroll_into_view_if_needed()
                    record["control"] = target.evaluate("x=>(x.innerText || x.ariaLabel || x.className).slice(0,64)")
                    record["idle"] = target.evaluate(PROBE)
                    try:
                        target.hover(timeout=1800)
                    except Exception as exc:
                        record["obstructed"] = str(exc).splitlines()[0]
                    page.wait_for_timeout(80)
                    record["over"] = target.evaluate(PROBE)
                    page.mouse.move(2, 2)
                    page.keyboard.press("Tab")
                    target.focus()
                    page.wait_for_timeout(90)
                    record["focused"] = target.evaluate(PROBE)
                    record["movement"] = any(record[mode]["geometry"] != record["idle"]["geometry"]
                                             for mode in ("over","focused"))
                if w in (640,718) or record.get("movement") or record["clipped"] or record["root"]:
                    page.screenshot(path=str(out / (name + ".png")))
                if record["root"] or record["clipped"] or record.get("movement") or record.get("obstructed"):
                    print(name,record["root"],record["clipped"][:2],record.get("movement"),record.get("obstructed"), flush=True)
            resize()
            (out / "states.json").write_text(json.dumps(dict(rows=rows, errors=errors),ensure_ascii=False,indent=2),encoding="utf8")

        measure("home",".wb-home",".wb-steps button[aria-current]")
        if enlarged:
            assert rows["home-640"]["lang"] == "en" and rows["home-640"]["font"] == "18px"
            page.get_by_role("button", name="Connect a model", exact=True).wait_for()
            page.get_by_role("button", name="Explore project", exact=True).click()
            editor = page.locator(".es-composer textarea").first
            assert "project structure" in editor.input_value()
            editor.fill("")
        nav = page.locator(".wb-primary")
        nav.locator('[data-nav="scheduled"]').click()
        measure("timeline",".wb-schedule",".wa-card")
        nav.locator('[data-nav="skills"]').click()
        measure("market",".market-panel")
        nav.locator('[data-nav="search"]').click()
        measure("commands",".cmd-center",".cmd-center-tabs button")
        page.keyboard.press("Escape")
        nav.locator('[data-nav="chat"]').click()
        page.locator(".wb-home .wb-steps button[aria-current]").click()
        menu = page.locator(".wb-settings")
        menu.wait_for()
        tabs = menu.locator("button[data-page]").evaluate_all("els => els.map(x=>x.dataset.page)")
        for key in tabs:
            if short and key not in ("appearance","general","rules","usage","scheduled","extensions","models","memory","archive"):
                continue
            assert re.fullmatch(r"[a-zA-Z0-9_-]+",key)
            menu.locator('[data-page="' + key + '"]').click()
            menu.locator('[data-page="' + key + '"][aria-current="page"]').wait_for()
            measure(key)
            if enlarged and key == "memory":
                resize(640,660)
                item = page.locator(".mr-text").first
                item.focus()
                page.keyboard.press("Enter")
                text = page.get_by_role("textbox",name="记忆内容")
                text.wait_for()
                assert text.input_value() == long_name
                page.keyboard.press("Escape")
                text.wait_for(state="hidden")
                resize()
            if enlarged and key == "archive":
                assert all(not rows["archive-" + str(w)]["truncated"] for w in (1440,860,718,640))
                resize(718,760)
                show = page.locator(".ar-label button").first
                show.focus()
                page.keyboard.press("Enter")
                details = page.locator(".ar-label .print-full-label").first
                details.wait_for()
                assert details.inner_text().splitlines()[0] == long_name and long_path in details.inner_text()
                page.keyboard.press("Escape")
                details.wait_for(state="hidden")
                assert show.evaluate("e=>document.activeElement===e")
                resize()
        b.close()

    missing = [k for k,v in rows.items() if not v.get("static") and not v["focused"]["focus"]]
    print("探针数", len(rows), "首屏偏好", rows["home-640"]["lang"], rows["home-640"]["font"],
          "未命中键盘焦点", missing, "页面错误", errors[:3], flush=True)
    assert not errors
    assert not any(r["root"]>1 or r.get("movement") or r.get("obstructed") for r in rows.values())
    assert not missing

if __name__ == "__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--enlarged",action="store_true")
    p.add_argument("--dark",action="store_true")
    p.add_argument("--short",action="store_true")
    a=p.parse_args()
    run(a.dist.resolve(),a.out.resolve(),a.enlarged,a.dark,a.short)
