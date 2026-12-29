"""普通 Vue 入口真实调宽，只拦截提供合成读数据；不接入日用程序、账号或外网。"""
from argparse import ArgumentParser
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import json
import runpy

BASE = runpy.run_path(str(Path(__file__).parent / "design" / "native-tools.browser.py"))
catalog = BASE["content"]


def data(path, query):
    if path == "/sessions":
        return [dict(id=1, project_id=1, title="流式阅读与排版", model_id=None,
                     status="active", last_activity_at="2026-12-17T08:00:00Z")]
    if path == "/turns/sessions/1/messages/page":
        return dict(items=[dict(id=i, session_id=1, turn_id=i // 2 + 1,
                    sender_type="user" if i % 2 else "agent", msg_type="text", thread_id=None,
                    sender_id=None, created_at="2026-12-17T08:00:00Z",
                    content={"text": f"校对第 {i:02} 页：" + ("先核对目录，再查看改动详情。" if i < 40
                                                           else "这是最后一个段落，应在编辑框上方可见。")})
                        for i in range(1, 41)], context=[], has_before=False, has_after=False, revision=1)
    if path == "/settings/global":
        return dict(collab_default_mode="parallel", global_font_size=18)
    return catalog(path, query)


BASE["install"].__globals__["content"] = data
# 复现交接 146：跨 718px 时工作台从双栏切换为抽屉，其前一帧的正文会先重新折行。
SIZES = [(1360, 820), (1150, 750), (960, 640), (880, 600), (760, 560), (720, 500),
         (640, 500), (540, 465), (430, 430), (390, 390), (360, 370), (320, 360)]
DRAFT = "\n".join(f"第 {i:02} 行：这份草稿只用于检查，不能发出。" for i in range(48))
METRICS = """async n=>{
 const result=[];
 for(let i=0;i<n;i++){
   const time=await new Promise(requestAnimationFrame);
   const field=document.querySelector('.native-composer textarea'),flow=document.querySelector('.ntr-flow');
   const pane=flow.getBoundingClientRect(),tools=document.querySelector('.native-compose-tools');
   const stack=field.closest('.input-stack').getBoundingClientRect();
   const box=field.getBoundingClientRect(),form=field.closest('section').getBoundingClientRect();
   const button=tools.querySelector('.composer-send, .composer-stop'), r=button.getBoundingClientRect();
   const last=flow.querySelector('[data-message-id="40"]');
   const rect=(last?.querySelector('p')??last)?.getBoundingClientRect();
   const anchor=Array.from(flow.querySelectorAll('[data-row-key]'))
     .find(row=>row.getBoundingClientRect().bottom>pane.top+1);
   result.push({
     i,time, owner:field===window.initialField, draft:field.value===window.initialText,
     selection:[field.selectionStart,field.selectionEnd],focus:field===document.activeElement,
     hit:button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
     overflow:Math.max(tools.scrollWidth-tools.clientWidth,flow.scrollWidth-flow.clientWidth,
        document.documentElement.scrollWidth-innerWidth,document.body.scrollWidth-innerWidth),
     gap:form.top-pane.bottom, bottom:innerHeight-form.bottom, width:pane.width, height:pane.height,
     editor:[box.height,stack.height,stack.bottom-box.bottom],tail:rect?[rect.top-pane.top,pane.bottom-rect.bottom]:null,
     dist:flow.scrollHeight-flow.clientHeight-flow.scrollTop, reading:!!document.querySelector('.ntr-back'),
     anchor:anchor?.dataset.rowKey, offset:anchor?.getBoundingClientRect().top-pane.top
   });
 }
 return result;
}"""


def scenario(page, args, report):
    BASE["install"](page, args, report)
    page.add_init_script("""localStorage.setItem('chatcoder.theme','dark');
        localStorage.setItem('chatcoder.world','graphite');
        localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18}));""")
    page.set_default_timeout(10000)
    page.goto("http://local.ui/index.html")
    page.locator('.desk-row[data-session-id="1"] .desk-open').first.click()
    flow = page.locator(".ntr-flow").first
    expect(flow.locator('[data-message-id="40"]')).to_be_attached()
    editor = page.locator(".native-composer textarea").first
    editor.fill(DRAFT)
    editor.evaluate("el=>{el.setSelectionRange(10,14);window.initialField=el;window.initialText=el.value;}")
    page.evaluate("async()=>await document.fonts.ready")
    page.wait_for_timeout(300)
    # 从此处到检查尾随结束都不手动吸底，记录所有帧，不选最后一帧当作全部。
    for w, h in SIZES + SIZES[-2::-1]:
        page.set_viewport_size(dict(width=w, height=h))
        frames = page.evaluate(METRICS, 4)
        report["follow"].append(dict(size=[w, h], frames=frames))
        if (w, h) in [(320, 360), (640, 500), (1360, 820)]:
            page.screenshot(path=args.out / f"{len(report['follow'])}-{w}-{h}.png")
    flow.focus()
    flow.press("PageUp")
    page.wait_for_timeout(350)
    expect(page.locator(".ntr-back")).to_be_visible()
    flow.evaluate("""e=>{
      const row=e.querySelectorAll('[data-row-key]')[2];
      e.scrollTop+=row.getBoundingClientRect().top-e.getBoundingClientRect().top+16;
    }""")
    page.wait_for_timeout(200)
    editor.evaluate("el=>el.focus({preventScroll:true})")
    for w, h in [(1360, 820), (960, 640), (640, 500), (390, 480), (320, 360), (1360, 820)]:
        page.set_viewport_size(dict(width=w, height=h))
        report["read"].append(dict(size=[w, h], frames=page.evaluate(METRICS, 6)))
    flow.focus()
    flow.press("End")
    page.wait_for_timeout(250)
    report["end"] = page.evaluate(METRICS, 1)[0]
    editor.focus()
    editor.press("Control+End")
    editor.press("Shift+Enter")
    assert editor.input_value() == DRAFT + "\n"
    editor.dispatch_event("keydown", {"key": "Enter", "isComposing": True, "bubbles": True, "cancelable": True})
    assert editor.input_value() == DRAFT + "\n"
    page.wait_for_timeout(200)
    report["typing"] = page.evaluate(METRICS, 1)[0]


def checks(report):
    all_frames = [f for rec in report["follow"] for f in rec["frames"]]
    reads = [r["frames"][-1] for r in report["read"]]
    print(json.dumps(dict(
        frames=len(all_frames), clips=sum(not f["tail"] or min(f["tail"]) < -1 for f in all_frames),
        anchor=[(r.get("anchor"), r.get("offset"), r["reading"]) for r in reads],
        end=report["end"]["dist"], distance=max(f["dist"] for f in all_frames),
        errors=report["errors"], blocked=report["blocked"]), ensure_ascii=False))
    assert not report["errors"] and not report["blocked"]
    for frame in all_frames:
        assert frame["tail"] and min(frame["tail"]) >= -1, frame
        assert frame["owner"] and frame["draft"] and frame["selection"] == [10, 14] and frame["focus"], frame
        assert frame["gap"] >= 3 and frame["hit"] and frame["overflow"] <= 1 and frame["bottom"] >= 0, frame
    assert all(f["reading"] and f["dist"] > 6 and f["anchor"] == reads[0]["anchor"] and
               abs(f["offset"]-reads[0]["offset"]) <= 2 and f["owner"] and f["draft"] for f in reads), reads
    assert abs(report["end"]["dist"]) <= 2 and not report["end"]["reading"]
    assert report["typing"]["focus"] and report["typing"]["owner"]


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("不得禁用断言")
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    args.dist = args.dist.resolve(strict=True)
    args.out.mkdir(parents=True, exist_ok=False)
    report = dict(build=BASE["bind"](args.dist), reads=[], errors=[], blocked=[], follow=[], read=[])
    assert report["build"]["kind"] == "desktop-vue"
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            page = browser.new_page(viewport=dict(width=1360, height=820), locale="zh-CN",
                                    service_workers="block", reduced_motion="reduce", color_scheme="dark")
            scenario(page, args, report)
            checks(report)
            report["passed"] = True
        finally:
            browser.close()
            (args.out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
