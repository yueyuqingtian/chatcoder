"""加载模拟变更；不打开外部软件、不复制绝对路径、不执行撤销或审批。"""
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"message-cards"))
from card_fixture import cards,btn,msg,turn,expect

files=[dict(path="src/sample/"+str(i).zfill(4)+".ts",action="deleted" if i==1 else "modified",
            additions=3,deletions=2) for i in range(1007)]
files[-1]["path"]="src/样例/"+"嵌套/"*24+"末尾.ts"
def extra(url,q):
    if url.endswith("/30001/changes"):return files
    if url.endswith("/latest-change-turn"):return {"turn_id":None}

with cards([msg(1,"text","列出示意变更","user"),msg(2,"text","示意清单")],extra) as c:
    p=c.page
    head=btn(p,"展开本轮文件变更")
    expect(head).to_be_visible()
    expect(p.locator(".tcc-row")).to_have_count(0)
    head.press("Enter")
    shell=p.locator("[data-extra=files]")
    rows=shell.locator(".tcc-row")
    expect(rows).to_have_count(5)
    expect(rows.nth(1)).to_contain_text("已删除")
    expect(btn(rows.nth(1),"打开")).to_have_count(0)
    expect(btn(rows.nth(1),"审查")).to_be_enabled()
    expect(rows.nth(1).locator(".tcc-split-caret")).to_have_count(0)
    expect(rows.nth(0).locator(".tcc-add")).to_have_text("+3")
    switch=btn(rows.first,"选择打开方式：0000.ts")
    switch.press("Enter")
    expect(p.get_by_text("复制相对路径",exact=True)).to_be_visible()
    expect(p.get_by_text("VS Code",exact=True)).to_be_visible()
    p.keyboard.press("Escape")
    expect(p.get_by_text("复制相对路径",exact=True)).not_to_be_visible()
    btn(shell,"展开其余 1002 个文件").click()
    expect(rows).to_have_count(20)
    shell.locator(".n-pagination-item").filter(has_text="51").last.click()
    expect(rows).to_have_count(7)
    expect(rows.last).to_contain_text("末尾.ts")
    p.set_viewport_size({"width":640,"height":660})
    search=p.get_by_role("textbox",name="筛选本轮变更")
    search.fill("末尾")
    expect(rows).to_have_count(1)
    expect(rows.first).to_contain_text("末尾.ts")
    assert shell.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    rows.first.scroll_into_view_if_needed()
    p.screenshot(path=str(c.out/"file-640.png"))
    search.fill("没有这个文件")
    expect(rows).to_have_count(0)
    btn(shell,"收起").click()
    expect(rows).to_have_count(5)
    btn(p,"收起本轮文件变更").click()
    expect(p.locator(".tcc-row")).to_have_count(0)
    print("1007 changes, 5/20/7 DOM budget, action menu, deletion, search and collapse passed")
