"""模拟目录与已载入会话，核对定位条渲染上限、键盘预览和翻页。"""
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"message-cards"))
from card_fixture import cards,btn,msg,turn,expect

messages=[]
turns=[]
for i in range(1,76):
    turns.append(turn(i))
    messages.append(msg(2*i,"text",f"阅读索引 {i:02}","user",value=i))
    messages.append(msg(2*i+1,"text",f"示意答复 {i:02}",value=i))
def extra(url,q):
    if url.endswith("/changes"):return []
    if url.endswith("/outline"):
        return {"revision":1,"items":[dict(message_id=m["id"],turn_id=m["turn_id"],created_at=m["created_at"],
            text=m["content"]["text"],attachments=[],refs=[]) for m in messages[::2]]}

with cards(messages,extra,turns) as c:
    p=c.page
    track=p.locator(".jump-dots-track")
    rows=track.locator("[data-extra=tick]")
    expect(rows.first).to_be_visible()
    p.wait_for_timeout(420)
    assert 1<=rows.count()<=15
    expect(track.locator("[tabindex='0']")).to_have_count(1)
    first=rows.first.get_attribute("aria-label")
    previous=btn(p,"上一区块")
    following=btn(p,"下一区块")
    move=previous if previous.is_enabled() else following
    move.press("Enter")
    expect(rows.first).not_to_have_attribute("aria-label",first)
    assert 1<=rows.count()<=15
    rows.first.press("End")
    expect(rows.last).to_be_focused()
    preview=p.locator(".jump-dot-card")
    expect(preview.locator("[data-extra=preview]")).to_be_visible()
    ordinal=int(rows.last.get_attribute("aria-label").split()[1])
    expect(preview).to_contain_text(f"阅读索引 {ordinal:02}")
    rows.last.press("Home")
    expect(rows.first).to_be_focused()
    rows.first.press("ArrowDown")
    expect(rows.nth(1)).to_be_focused()
    rows.nth(1).press("ArrowUp")
    expect(rows.first).to_be_focused()
    target=int(rows.first.get_attribute("aria-label").split()[1])
    rows.first.press("Enter")
    expect(p.get_by_text(f"阅读索引 {target:02}",exact=True).first).to_be_in_viewport()
    p.set_viewport_size({"width":640,"height":660})
    p.wait_for_timeout(310)
    rows.first.hover()
    expect(preview).to_be_visible()
    expect(preview).to_be_in_viewport()
    p.screenshot(path=str(c.out/"rail-640.png"))
    old=rows.first.get_attribute("aria-label")
    p.mouse.wheel(0,-130 if previous.is_enabled() else 130)
    expect(rows.first).not_to_have_attribute("aria-label",old)
    assert rows.count()<=15
    print("75 entries, <=15 mounted, keyboard focus, preview, jump and wheel passed")
