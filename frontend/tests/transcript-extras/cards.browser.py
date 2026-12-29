"""只回放虚构消息，图片本地拦截，仅打开同轮图库，不启动真实子任务及外部操作。"""
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"message-cards"))
from card_fixture import cards,btn,msg,turn,expect

history=[msg(1,"text","整理目录，检查样稿。","user")]
def record(name,key,ok,output,args=None,**extra):
    n=len(history)+1
    history.append(msg(n,"tool_call","",call_key=key,tool=name,args=args or {}))
    history.append(msg(n+1,"tool_result","",call_key=key,tool=name,ok=ok,output=output,**extra))

record("spawn_subagent","call-a",True,"Subagent #42 started",{"task_title":"探索：检查目录与样稿"})
record("spawn_subagent","call-b",False,"此任务未派发",{"task_title":"核对附录"})
history.append(msg(6,"text","[子会话汇报]「校对图文」提问（question_id=sample）：可以使用 **简明 `标题`** 吗？\n<em>不解析标签</em>",
    "system",subsession_report=True,subsession_id=499,question_id="sample",
    mailbox={"kind":"subsession_question","source_session_id":499,"question_id":"sample"}))
record("browser_screenshot","shot-a",True,"合成样张",image=dict(url="/proof-a.png",title="示意稿",page="https://sample.invalid/paper",width=1600,height=900))
record("desktop_screenshot","shot-b",True,"合成样张",image=dict(url="/proof-b.png",width=300,height=800))
record("desktop_screenshot","shot-c",False,"未取得图片")
history.append(msg(len(history)+1,"text","校对内容已归档。"))

with cards(history) as c:
    page=c.page
    def picture(r):
        assert r.request.method=="GET"
        r.fulfill(content_type="image/svg+xml",body='<svg xmlns="http://www.w3.org/2000/svg" width="280" height="120"><rect width="280" height="120" fill="#dfedfa"/><text x="20" y="48">Sample</text></svg>')
    page.route("http://local.ui/proof-*.png",picture)
    page.locator(".turn-worktime-label").first.click()
    for x in page.locator(".tc-process-head[aria-expanded=false]").all():
        if x.is_visible():x.click()
    agent=page.locator("[data-extra=agent]")
    expect(agent).to_have_count(2)
    expect(agent.first).to_contain_text("检查目录与样稿")
    expect(agent.last).to_contain_text("派发失败")
    assert agent.first.evaluate("e=>e.tagName")== "BUTTON"
    assert agent.last.evaluate("e=>e.tagName")== "DIV"
    question=page.locator("[data-extra=question]")
    expect(question).to_have_attribute("aria-expanded","false")
    question.press("Enter")
    expect(question).to_have_attribute("aria-expanded","true")
    expect(page.locator(".tc-sq-body strong code")).to_have_text("标题")
    expect(page.locator(".tc-sq-body em")).to_have_count(0)
    expect(btn(page,"前往子会话")).to_be_visible()
    page.set_viewport_size({"width":640,"height":660})
    page.wait_for_timeout(200)
    page.mouse.move(200,230)
    page.mouse.wheel(0,-2500)
    page.wait_for_timeout(210)
    question.scroll_into_view_if_needed()
    expect(question).to_be_in_viewport()
    page.screenshot(path=str(c.out/"question-640.png"))
    question.press("Space")
    expect(question).to_have_attribute("aria-expanded","false")
    shots=page.locator("[data-extra=screenshot]")
    expect(shots).to_have_count(2)
    expect(btn(shots.first,"在浏览器中查看")).to_be_enabled()
    expect(btn(shots.last,"在浏览器中查看")).to_have_count(0)
    for i in range(2):
        thumb=shots.nth(i).locator(".shot-thumb")
        expect(thumb).to_have_css("height","150px")
        assert shots.nth(i).evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    shots.first.scroll_into_view_if_needed()
    page.screenshot(path=str(c.out/"shots-640.png"))
    btn(shots.first,"查看大图").press("Enter")
    expect(page.locator(".gallery-caption-idx")).to_have_text("1 / 2")
    page.keyboard.press("ArrowRight")
    expect(page.locator(".gallery-caption-idx")).to_have_text("2 / 2")
    page.keyboard.press("Escape")
    expect(page.locator(".gallery-overlay")).to_have_count(0)
    print("2 task states, scoped question, inline text, 2 images/1 failure, gallery and keyboard passed")
