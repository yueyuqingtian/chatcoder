"""微应用空态只应填入草稿，不自动发送；前缀后缀、焦点、选区均保留。"""
from menu_fixture import open_shell,btn,expect

with open_shell() as c:
    prompt,page=c.prompt,c.page
    command=page.locator(".wb-candidate-menu.command-menu")
    for before,after in (("",""),("先整理附件。 "," 最后导出")):
        prompt.fill(before+after)
        prompt.evaluate("(e,i)=>e.setSelectionRange(i,i)",len(before))
        page.keyboard.insert_text("/")
        btn(command,"让 AI 创建").click()
        expect(command).to_be_hidden()
        expect(prompt).to_be_focused()
        ask="帮我创建一个微应用："
        expect(prompt).to_have_value(before+ask+after)
        page.wait_for_timeout(100)
        caret=prompt.evaluate("e=>[e.selectionStart,e.selectionEnd]")
        assert caret==[len(before+ask)]*2,caret
    page.screenshot(path=str(c.out/"created-draft.png"))
    print("microapp create retains surrounding text, prompt focus, caret and does not send",flush=True)
