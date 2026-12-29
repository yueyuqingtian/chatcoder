"""短窗运行中：停止、排队、查看队列、返回草稿。所有消息仅在全新浏览器内存中排队。"""
from pathlib import Path
from argparse import ArgumentParser
from playwright.sync_api import sync_playwright, expect
import json
import runpy

viewport = runpy.run_path(str(Path(__file__).with_name("kernel-stream-viewport.browser.py")))
BASE = viewport["BASE"]
DRAFT = viewport["DRAFT"]


def running(path, query):
    if path == "/turns/sessions/1":
        return [dict(id=21, session_id=1, status="running", user_message_id=39, token_usage=10,
                     started_at="2026-12-17T09:00:00Z", completed_at=None)]
    return viewport["data"](path, query)


BASE["install"].__globals__["content"] = running
MEASURE = """()=>{
 const $=s=>document.querySelector(s);
 const field=$('.native-composer textarea'), flow=$('.ntr-flow'), stack=$('.input-stack');
 const rect=n=>n.getBoundingClientRect();
 const tools=$('.native-compose-tools'), stop=tools.querySelector('.composer-stop'), queue=tools.querySelector('.composer-queue');
 const pane=rect(flow), box=rect(field), clip=rect(stack), status=rect($('.ntr-live-line [role=status]'));
 function hit(el) {
   if(!el || el.disabled) return false;
   const {x,y,width,height}=rect(el);
   return el.contains(document.elementFromPoint(x+width/2,y+height/2));
 }
 return {draft:field===window.initialField&&field.value===window.initialText, focus:field===document.activeElement,
   selection:[field.selectionStart,field.selectionEnd], hit:[hit(stop),hit(queue)], toolbar:[rect(tools).height,tools.scrollWidth-tools.clientWidth],
   caret:[box.top-clip.top,clip.bottom-box.bottom],area:[clip.height,box.height,field.clientHeight,field.scrollHeight,field.scrollTop],
   status:[status.top-pane.top,pane.bottom-status.bottom],overflow:Math.max(document.documentElement.scrollWidth-innerWidth,
     document.body.scrollWidth-innerWidth,tools.scrollWidth-tools.clientWidth,stack.scrollWidth-stack.clientWidth),
   distance:flow.scrollHeight-flow.clientHeight-flow.scrollTop};
}"""


def scenario(page, args, result):
    BASE["install"](page, args, result)
    page.add_init_script("""localStorage.setItem('chatcoder.theme','dark');
        localStorage.setItem('chatcoder.world','graphite');
        localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18}));""")
    page.set_default_timeout(8500)
    page.goto("http://local.ui/index.html")
    page.locator('.desk-row[data-session-id="1"] .desk-open').first.click()
    editor = page.locator(".native-composer textarea").first
    expect(page.locator(".native-composer .composer-stop")).to_be_enabled()
    editor.fill("只进队列，不可发送")
    editor.press("Enter")
    expect(page.locator(".nq-item")).to_have_count(1)
    editor.fill(DRAFT)
    editor.press("Control+End")
    editor.evaluate("el=>{window.initialField=el;window.initialText=el.value;}")
    page.evaluate("async()=>await document.fonts.ready")
    for w, h in [(1360,820), (960,640), (720,500), (640,500), (430,430), (390,390), (320,360)]:
        page.set_viewport_size(dict(width=w,height=h))
        page.wait_for_timeout(280)
        before = page.evaluate(MEASURE)
        editor.press("Control+Home")
        editor.press("Control+End")
        page.wait_for_timeout(170)
        after = page.evaluate(MEASURE)
        result["checks"].append(dict(size=[w,h],before=before,after=after))
        if w in [320,390,640]:
            page.screenshot(path=args.out / f"queued-{w}.png")
    # 仍停在末行时主动向上查看草稿。再次调宽不应因 selectionEnd 在末尾而强行滚回。
    editor.evaluate("el=>{el.scrollTop=16;}")
    page.wait_for_timeout(210)
    page.set_viewport_size(dict(width=640, height=500))
    page.wait_for_timeout(210)
    result["review"] = page.evaluate(MEASURE)
    page.set_viewport_size(dict(width=320, height=360))
    page.wait_for_timeout(210)
    editor.press("Control+Home")
    editor.press("Control+End")
    preview = page.locator(".nq-preview")
    preview.focus()
    preview.press("Enter")
    expect(preview).to_have_attribute("aria-expanded", "true")
    remove = page.locator(".nq-controls .n-button").last
    remove.focus()
    page.wait_for_timeout(180)
    result["removeHit"] = remove.evaluate("""e=>{const b=e.getBoundingClientRect();
        return e.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))}""")
    page.screenshot(path=args.out / "expanded.png")
    remove.press("Tab")
    page.wait_for_timeout(150)
    result["return"] = page.evaluate(MEASURE)
    page.screenshot(path=args.out / "return.png")
    expect(page.locator(".nq-item")).to_have_count(1)


def check(result):
    assert not result["errors"] and not result["blocked"], (result["errors"], result["blocked"])
    print(json.dumps([(r["size"], r["after"]["caret"], r["after"]["area"], r["after"]["hit"],
                      r["after"]["status"], r["after"]["overflow"]) for r in result["checks"]]))
    print("controls", result["removeHit"], result["return"])
    for rec in result["checks"]:
        for frame in [rec["before"],rec["after"]]:
            assert frame["focus"] and frame["draft"] and frame["selection"] == [len(DRAFT)]*2, frame
            assert all(frame["hit"]) and min(frame["status"]) >= -1 and frame["overflow"] <= 1, frame
            assert min(frame["caret"]) >= -1 and frame["area"][2] >= 32, frame
            _, _, height, total, top = frame["area"]
            assert total - top - height < 12, frame
    assert result["review"]["area"][4] < 60 and result["review"]["focus"], result["review"]
    assert result["removeHit"] and result["return"]["focus"] and result["return"]["draft"]
    assert min(result["return"]["caret"]) >= -1


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("不得禁用断言")
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    args.dist = args.dist.resolve(strict=True)
    args.out.mkdir(parents=True, exist_ok=False)
    result = dict(build=BASE["bind"](args.dist), reads=[], errors=[], blocked=[], checks=[])
    assert result["build"]["kind"] == "desktop-vue"
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            page = browser.new_page(viewport=dict(width=1360,height=820),locale="zh-CN",
                                    service_workers="block",reduced_motion="reduce",color_scheme="dark")
            scenario(page, args, result)
            check(result)
            result["passed"] = True
        finally:
            browser.close()
            (args.out / "report.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
