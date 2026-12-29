"""离线真实输入菜单。只浏览候选，不改权限、不提交和执行；首末、窄窗、长度、主题。"""
from pathlib import Path
import json,runpy,sys
from playwright.sync_api import expect

root=Path(__file__).resolve().parent
db=runpy.run_path(str(root.parent/"composer-menus"/"menu_fixture.py"))
probe=runpy.run_path(str(root/"state.browser.py"))["PROBE"]
long_name="整理本地文档 · "+"NorthSlope-"*42+"复核"
desc="按章节整理本地文档并输出修订记录，保留原文，仅生成建议以便复核。"
skills=[db["skill"](i) for i in range(1200)]
for i in (1,1199):
    skills[i].update(display_name=long_name+" "+str(i),description=desc)


def extra(path,q):
    if path=="/api/skills":
        assert q.get("summary")=="true"
        return skills


def snap(el):
    state=el.evaluate(probe)
    state["gaps"]=el.evaluate("""e=>{
      const list=e.closest('[role=listbox]')||e.closest('[role=menu]'),
        a=e.getBoundingClientRect(),b=list.getBoundingClientRect();
      return [a.left-b.left,a.top-b.top,b.right-a.right,b.bottom-a.bottom].map(Math.round);
    }""")
    return state


def clip(el):
    return el.evaluate("""e=>{
      const rect=e.getBoundingClientRect();
      return [rect.left,rect.top,innerWidth-rect.right,innerHeight-rect.bottom,e.clientWidth-e.scrollWidth].map(Math.round)
    }""")


baseline="--baseline" in sys.argv
if baseline:sys.argv.remove("--baseline")


def full(owner,tag,phrase):
    if baseline:return 0
    lens=page.locator(".wb-full-label")
    before=owner.evaluate("e=>[e.value,e.selectionStart,e.selectionEnd,e.getAttribute('aria-activedescendant')]")
    owner.evaluate("""e=>{
      e.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true,data:"名"}));
      e.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,cancelable:true,key:"F2",keyCode:229,isComposing:true}));
      e.dispatchEvent(new CompositionEvent("compositionend",{bubbles:true,data:"名"}));
    }""")
    expect(lens).to_have_count(0)
    owner.press("F2")
    expect(lens).to_be_visible()
    expect(lens.locator("strong")).to_contain_text(phrase)
    expect(owner).to_be_focused()
    assert min(clip(lens))>=-1 and lens.evaluate(probe)["hit"]
    page.screenshot(path=str(c.out/f"{tag}-full.png"))
    for n in range(36):
        body=lens.locator(".wb-full-label-copy")
        remain,old=body.evaluate("e=>[e.scrollHeight-e.clientHeight-e.scrollTop,e.scrollTop]")
        if remain<=1:break
        owner.press("F2")
        assert body.evaluate("e=>e.scrollTop")>old
    else:raise AssertionError("full text not reachable")
    owner.press("F2")
    expect(lens).to_have_count(0)
    expect(owner).to_be_focused()
    assert owner.evaluate("e=>[e.value,e.selectionStart,e.selectionEnd,e.getAttribute('aria-activedescendant')]")==before
    return n+1


with db["open_shell"](extra) as c:
    page,prompt=c.page,c.prompt
    menu=page.locator(".wb-candidate-menu")
    selected=menu.locator('[role=option][aria-selected=true]')
    measurements={}
    failures=[]
    for scheme in ("light","dark"):
        page.emulate_media(color_scheme=scheme,reduced_motion="reduce")
        page.evaluate("t=>localStorage.setItem('chatcoder.theme',t)",scheme)
        page.reload(timeout=90000)
        expect(prompt).to_be_visible()
        expect(page.locator("html")).to_have_attribute("data-theme",scheme)
        for w,h in ((1380,900),(860,780),(640,660)):
            page.set_viewport_size(dict(width=w,height=h))
            page.evaluate("""w=>{const s=document.documentElement.style;
                if(w<900)s.setProperty("--ui-font-size","18px");else s.removeProperty("--ui-font-size")}""",w)
            page.mouse.move(5,10)
            page.wait_for_timeout(380)
            key=f"{scheme}-{w}"
            current=measurements[key]={}
            for term,kind in (("/qa-note","command"),("@","mention")):
                prompt.fill(term)
                expect(selected).to_be_visible()
                page.wait_for_timeout(300)
                option=menu.locator(".mention-option").nth(1)
                before=option.evaluate(probe)
                option.hover()
                expect(option).to_have_attribute("aria-selected","true")
                hover=option.evaluate(probe)
                page.mouse.move(5,10)
                prompt.press("ArrowUp")
                prompt.press("ArrowDown")
                expect(option).to_have_attribute("aria-selected","true")
                keyboard=option.evaluate(probe)
                if not (before["geometry"]==hover["geometry"]==keyboard["geometry"]):
                    failures.append((key,kind,"shift"))
                row=current[kind]=dict(before=before,hover=hover,keyboard=keyboard)
                prompt.press("ArrowUp")
                page.wait_for_timeout(150)
                row["first"]=snap(selected)
                prompt.press("ArrowUp")
                page.wait_for_timeout(260)
                row["last"]=snap(selected)
                row["menu"]=clip(menu)
                expect(prompt).to_be_focused()
                assert prompt.evaluate("""e=>document.getElementById(e.getAttribute('aria-activedescendant'))
                  ?.getAttribute('aria-selected')==='true'""")
                if min(row["menu"]) < -1 or not all(row[p]["hit"] and min(row[p]["gaps"])>=-1 for p in ("first","last")):
                    failures.append((key,kind,row["first"]["gaps"],row["last"]["gaps"],row["menu"]))
                page.screenshot(path=str(c.out/f"{key}-{kind}.png"))
                row["pages"]=full(prompt,key+"-"+kind,"NorthSlope" if kind=="command" else "note-5")
                prompt.press("Escape")
                expect(menu).to_be_hidden()
                expect(prompt).to_have_value(term)
            prompt.fill("请保留这份草稿")
            plus=db["btn"](c.composer,"模式、目标与拓展")
            plus.click()
            primary=page.locator(".cc-plus-pop")
            opener=primary.locator(".cc-ext-row").nth(1).get_by_role("menuitem")
            opener.press("ArrowRight")
            second=page.locator(".cc-ext-pop")
            search=second.get_by_role("combobox",name="搜索技能")
            expect(search).to_be_focused()
            search.press("ArrowDown")
            active=second.locator('[role=option][aria-selected=true]')
            expect(active).to_be_visible()
            page.wait_for_timeout(210)
            current["picker"]=dict(menu=clip(second),row=snap(active))
            if min(current["picker"]["menu"])<-1 or not current["picker"]["row"]["hit"]:
                failures.append((key,"picker",current["picker"]))
            page.screenshot(path=str(c.out/f"{key}-picker.png"))
            current["picker"]["pages"]=full(search,key+"-picker","NorthSlope")
            if not baseline:
                search.press("F2")
                expect(page.locator(".wb-full-label")).to_be_visible()
                search.press("ArrowUp")
                expect(page.locator(".wb-full-label")).to_have_count(0)
                expect(active).to_contain_text("文档整理 0000")
            search.press("Escape")
            expect(opener).to_be_focused()
            page.keyboard.press("Escape")
            expect(primary).to_be_hidden()
            expect(prompt).to_have_value("请保留这份草稿")
            prompt.fill("")
            print(key,"errors",len(failures),flush=True)
            (c.out/"menu-state.json").write_text(json.dumps(dict(data=measurements,errors=failures),ensure_ascii=False),encoding="utf8")
    assert not failures,failures
