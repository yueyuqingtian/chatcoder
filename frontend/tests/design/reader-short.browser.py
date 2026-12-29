"""阅读索引随界面语言切换。只有一轮时负向滚轮不应触发回到底部；长文标题不翻译。"""
import json
from pathlib import Path
import runpy
import sys

db=runpy.run_path(str(Path(__file__).parents[1]/"message-cards"/"card_fixture.py"))
before="--before" in sys.argv
if before:sys.argv.remove("--before")
history=[db["msg"](1,"text","我的消息","user"),db["msg"](2,"text","原文不变。")]
probe="""()=>{
  const q=k=>document.querySelector(k);
  const view=q('.reader-scroll'),row=q('.reader-round');
  return {title:q('.reader-body').getAttribute('aria-label'),visible:q('.reader-actions').innerText,
    head:q('.reader-head strong').innerText,message:q('.reader-excerpt').innerText,
    label:row.getAttribute('aria-label'),status:q('.reader-state').innerText,
    back:q('.reader-return').innerText,latest:!!q('.reader-latest'),
    rows:q('.reader-track')?.children.length,gap:view.scrollHeight-view.clientHeight-view.scrollTop,
    overflow:q('.reader-actions').scrollWidth-q('.reader-actions').clientWidth};
}"""
with db["cards"](history) as c:
    p=c.page
    report={}
    for en in (False,True):
        if en:
            p.evaluate("""localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language:'en'}))""")
            p.reload(timeout=90000)
            p.locator(".sb-session-title").first.click()
        p.locator(".chat-panel .message-flow").first.wait_for()
        p.locator(".titlebar-more-btn").click()
        p.get_by_text("Toggle reading index" if en else "切换阅读索引",exact=True).click()
        view=p.locator(".reader-scroll")
        view.wait_for()
        view.hover()
        p.mouse.wheel(0,-300)
        p.wait_for_timeout(300)
        key="en" if en else "zh"
        r=report[key]=p.evaluate(probe)
        print(key,r,flush=True)
        p.screenshot(path=str(c.out/(key+".png")))
        (c.out/"reader-short.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
        if not before:
            assert r["title"]==("Reading index" if en else "阅读索引")
            assert r["head"]=="我的消息" and r["message"]=="原文不变。"
            assert r["back"]==("Back to chat" if en else "返回会话")
            assert r["status"]==("Complete" if en else "已完成") and r["status"] in r["label"]
            assert r["rows"]==1 and not r["latest"] and abs(r["gap"])<=1 and r["overflow"]<=1
        p.locator(".reader-return").click()
        p.locator(".chat-panel .message-flow").first.wait_for()
