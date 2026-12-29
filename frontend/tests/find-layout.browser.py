"""主消息搜索与补载历史：同顶栏、窄宽、英文高字号、按键和组合输入；全量合成。"""
from pathlib import Path
import runpy, json, sys
from playwright.sync_api import expect

layout_only = "--layout-only" in sys.argv
if layout_only:
    sys.argv.remove("--layout-only")
before = "--before" in sys.argv
if before:
    sys.argv.remove("--before")
db = runpy.run_path(str(Path(__file__).with_name("message-cards")/"card_fixture.py"))
fixture = db["sessions"]["fixture"]
turns, messages = db["sessions"]["catalog"][30]
endpoint = "/api/turns/sessions/30/"
searches, earlier = [], []


def extra(path, params):
    if path == endpoint + "messages/page":
        row = fixture(path)
        if "before_id" in params:
            earlier.append(params["before_id"])
        row["has_before"] = "before" not in params and "before_id" not in params
        return row
    if path == endpoint + "messages/search":
        searches.append(params.get("q"))
        item = messages[-1]
        return dict(items=[dict(id=item["id"], turn_id=item["turn_id"], snippet="摘要")],
                    before_id=item["id"], has_more=True)


inspect = """()=> {
 const host=document.querySelector('.chat-panel .message-flow-outer');
 const box=e=>e.getBoundingClientRect();
 const bar=host.querySelector('.wb-find'), older=host.querySelector('.flow-history-control button');
 const overlap=(a,b)=>Math.max(0, Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top))*
                      Math.max(0, Math.min(a.right,b.right)-Math.max(a.left,b.left));
 const controls=[...bar.querySelectorAll('button,input')];
 const a=box(host), b=box(bar), h=older && box(older);
 return { width:a.width, search:[b.x,b.y,b.width,b.height], overflow:Math.max(b.right-a.right,a.left-b.left,0),
   overlap:h?.width ? overlap(h,b):0, history:older?.innerText,
   historyButton:!!older && !!h.width && older.contains(document.elementFromPoint(h.x+h.width/2,h.y+h.height/2)),
   priorReachable: (!older || !h.width) && !!bar.querySelector('button[data-find-history]:enabled'),
   hidden:controls.filter(e=>{const r=box(e);return !e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})
      .map(el=>el.getAttribute("aria-label")),
   group:bar.getAttribute('aria-label'), controls:controls.map(el=>el.getAttribute('aria-label')),
   active:document.activeElement===bar.querySelector('input'), status:bar.querySelector('[role=status]')?.innerText};
}"""

with db["cards"](messages, extra=extra, turns=turns) as c:
    p = c.page
    evidence = []
    for english in (False, True):
        if english:
            p.set_viewport_size(dict(width=1360,height=860))
            p.evaluate("""localStorage.setItem("chatcoder.ui-prefs",JSON.stringify({language:"en",globalFontSize:18}))""")
            p.reload(timeout=90000)
            p.locator(".sb-session-title").first.click()
        history = p.locator(".chat-panel .flow-history-control button").first
        expect(history).to_be_visible()
        flow = p.locator(".chat-panel .message-flow:not(.is-positioning)").first
        flow.wait_for()
        flow.focus()
        if not before and not layout_only:
            flow.evaluate("""el=>{for (const opts of [{isComposing:true},{keyCode:229},{cancel:true}]) {
              const e=new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true,cancelable:true,...opts});
              if(opts.cancel)e.preventDefault(); el.dispatchEvent(e);
              if(!opts.cancel&&e.defaultPrevented)throw Error('unexpected shortcut');
            }}""")
            expect(p.locator(".chat-panel .wb-find input")).to_have_count(0)
        p.keyboard.press("Control+f")
        field = p.locator(".chat-panel .wb-find input")
        field.wait_for()
        expect(field).to_be_focused()
        field.fill("摘要")
        expect(p.locator(".chat-panel .wb-find .tf-label").first).to_be_visible()
        for width in (1360, 990, 724, 640, 480, 390, 320):
            p.set_viewport_size(dict(width=width,height=780))
            p.wait_for_timeout(260)
            sample = p.evaluate(inspect)
            sample.update(lang="en" if english else "zh", viewport=width)
            evidence.append(sample)
            print(width,sample["group"],sample["overlap"],sample["hidden"],flush=True)
            if not before:
                assert sample["overlap"] == 0 and sample["overflow"] <= 1, sample
                assert sample["historyButton"] or sample["priorReachable"], sample
                assert not sample["hidden"] and sample["active"], sample
                assert sample["group"] == ("Find in conversation" if english else "查找会话"),sample
                assert ("Load earlier messages" if english else "加载更早消息") in sample["controls"], sample
                assert ("More results" if english else "更多结果") in sample["controls"], sample
                assert "1/1+" in sample["status"], sample
        field.evaluate("""el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',isComposing:true,bubbles:true}))""")
        expect(field).to_be_visible()
        if not before and not layout_only:
            field.evaluate("""el=>{for (const opts of [{keyCode:229},{cancel:true}]) {
              const e=new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true,...opts});
              if(opts.cancel)e.preventDefault(); el.dispatchEvent(e);
            }}""")
            expect(field).to_be_visible()
        field.press("Escape")
        expect(field).to_have_count(0)
        expect(flow).to_be_focused()
        expect(history).to_be_visible()
    if before:
        assert any(s["overlap"] > 0 for s in evidence)
    if not before and not layout_only:
        # 末页入口卸载后，焦点回到输入框；不是“更多结果”的另一个触发器。
        flow.focus()
        p.keyboard.press("Control+f")
        earlier_action = p.locator(".chat-panel .wb-find [data-find-history]")
        earlier_action.click()
        expect(earlier_action).to_have_count(0)
        expect(field).to_be_focused()
        field.press("Escape")
        expect(flow).to_be_focused()
        expect(history).to_have_count(0)
        assert earlier == [[str(messages[0]["id"])]], earlier
    assert len(searches) == 2, searches
    (c.out/"find-layout.json").write_text(json.dumps(evidence,ensure_ascii=False,indent=2),encoding="utf8")
