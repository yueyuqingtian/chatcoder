"""命令与引用选择器：真实首页键盘、输入法、草稿选区、延迟响应和窗口化。"""
from menu_fixture import open_shell,btn,expect,session

def active(prompt):
    return prompt.evaluate("""p=>{
      const e=document.getElementById(p.getAttribute("aria-activedescendant"));
      return e&&e.getAttribute("aria-selected")==="true"&&e.closest('[role=listbox]').id===p.getAttribute("aria-controls");
    }""")

with open_shell() as c:
    page,prompt=c.page,c.prompt
    menus=page.locator(".wb-candidate-menu")
    commands=menus.locator('[aria-label="命令候选"]')
    refs=menus.locator('[aria-label="引用候选"]')
    picked=menus.locator('[role=option][aria-selected=true]')
    prompt.fill("/qa-note")
    expect(picked).to_contain_text("文档整理 0000")
    expect(picked).to_have_attribute("aria-setsize","1200")
    assert active(prompt)
    prompt.press("ArrowUp")
    expect(picked).to_contain_text("文档整理 1199")
    expect(picked).to_be_in_viewport()
    expect(prompt).to_be_focused()
    assert active(prompt)
    assert 1<commands.get_by_role("option").count()<48
    page.screenshot(path=str(c.out/"commands.png"))
    prompt.press("ArrowDown")
    expect(picked).to_contain_text("文档整理 0000")
    expect(picked).to_be_in_viewport()
    prompt.press("Escape")
    expect(commands).to_be_hidden()
    prompt.fill("/qa-note-0042")
    expect(picked).to_contain_text("文档整理 0042")
    prompt.evaluate("""p=>{
      p.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true,data:"输"}));
      p.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,cancelable:true,key:"Enter",keyCode:229,isComposing:true}));
      p.dispatchEvent(new CompositionEvent("compositionend",{bubbles:true,data:"输"}));
    }""")
    expect(commands).to_be_visible()
    expect(prompt).to_have_value("/qa-note-0042")
    prompt.press("Tab")
    expect(commands).to_be_hidden()
    expect(c.composer.locator(".composer-ref-skill .composer-ref-name")).to_have_text("文档整理 0042")
    expect(prompt).to_have_value("")
    prompt.fill("/unmatched-note")
    expect(commands).to_contain_text("未找到匹配的命令")
    prompt.fill("/")
    expect(commands).to_contain_text("还没有微应用")
    expect(menus).to_contain_text("另有 1 个连接器未启用")
    expect(btn(commands,"让 AI 创建")).to_be_visible()
    expect(btn(commands,"去拓展里安装")).to_be_visible()
    prompt.press("Escape")
    print("1200 skill window, wrap, active descendant, IME, Tab and empty actions passed",flush=True)
    prompt.fill("@")
    expect(refs.get_by_role("option")).to_have_count(12)
    assert active(prompt)
    expect(refs).to_contain_text("侧边会话")
    btn(refs,"查看更多会话").click()
    expect(refs.get_by_role("option")).to_have_count(20)
    btn(refs,"加载更多会话").click()
    expect(refs.get_by_role("option")).to_have_count(40)
    menus.get_by_role("switch",name="显示归档会话").click()
    expect(refs).to_contain_text("已归档")
    scope=menus.get_by_role("combobox",name="会话项目范围")
    scope.select_option("all")
    expect(prompt).to_be_focused()
    expect(refs.get_by_role("option")).to_have_count(20)
    assert any(q.get("all_projects")=="true" for _,q in c.reads)
    prompt.fill("@older")
    for _ in range(24):
        if c.pending:break
        page.wait_for_timeout(75)
    assert len(c.pending)==1
    prompt.fill("@newer")
    expect(refs).to_contain_text("刚选中的会话")
    c.pending.pop().fulfill(json=dict(items=[session(5,title="过期内容")],next_cursor=None))
    page.wait_for_timeout(260)
    expect(refs).not_to_contain_text("过期内容")
    expect(picked).to_contain_text("刚选中的会话")
    prompt.press("Enter")
    expect(refs).to_be_hidden()
    expect(c.composer.locator(".composer-ref-session .composer-ref-name")).to_have_text("刚选中的会话")
    print("session paging, archive/scope controls, late response and Enter passed",flush=True)
    page.set_viewport_size({"width":640,"height":660})
    page.emulate_media(reduced_motion="reduce",color_scheme="dark")
    page.evaluate("""()=>{document.documentElement.dataset.theme="dark";
      document.documentElement.style.setProperty("--ui-font-size","18px");}""")
    prompt.fill("开头  结尾")
    prompt.evaluate("p=>p.setSelectionRange(3,3)")
    page.keyboard.insert_text("@")
    btn(menus,"文件").click()
    expect(refs.get_by_role("option")).to_have_count(20)
    btn(refs,"加载更多文件").click()
    expect(refs.get_by_role("option")).to_have_count(40)
    prompt.press("ArrowUp")
    expect(picked).to_contain_text("note-39.md")
    expect(picked).to_be_in_viewport()
    assert active(prompt)
    assert menus.evaluate("""e=>{
      const hidden=e.closest('.app-main')?.getBoundingClientRect().top||0;
      const b=e.getBoundingClientRect();
      return e.scrollWidth<=e.clientWidth+1&&b.top>=hidden&&e.contains(document.elementFromPoint(b.x+24,b.top+16));
    }""")
    page.screenshot(path=str(c.out/"files-640.png"))
    prompt.press("Tab")
    expect(c.composer.locator(".composer-ref-file .composer-ref-name")).to_have_text("note-39.md")
    expect(prompt).to_have_value("开头  结尾")
    expect(prompt).to_be_focused()
    page.wait_for_timeout(120)
    assert prompt.evaluate("e=>e.selectionStart===3&&e.selectionEnd===3")
    print("file paging, 640 dark, keyboard wrap and middle insertion caret preservation passed",flush=True)
