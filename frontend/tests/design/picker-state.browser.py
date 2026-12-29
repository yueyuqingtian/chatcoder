"""真实模型/权限选择器的长名与键盘，只读浏览，权限不变，合成模型。"""
from pathlib import Path
import json,runpy,sys
from playwright.sync_api import expect

root=Path(__file__).resolve().parent
db=runpy.run_path(str(root.parent/"composer-menus"/"menu_fixture.py"))
probe=runpy.run_path(str(root/"state.browser.py"))["PROBE"]
full="--matrix" in sys.argv
if full:sys.argv.remove("--matrix")
baseline="--baseline" in sys.argv
if baseline:sys.argv.remove("--baseline")
long="青屿·"+"NorthShore-QA-"*8+"末端"
suppliers=["文档工坊","云岸校对 → "+long]


def models(path,q):
    if path=="/api/models":
        return [dict(id=i,name=long+str(i) if i==1200 else f"本地写作 {i:04}",provider_id=1+(i>1200),
            provider_name=suppliers[int(i>1200)],provider_active=True,provider_sort_order=1+(i>1200),
            provider="openai",api_format="openai",is_active=True,is_multimodal=i in (1,1200),
            context_window=128000,reasoning_efforts=["low","medium","high"],source_type="manual",has_api_key=False)
            for i in range(1,1202)]
    if path=="/api/providers":
        return [dict(id=i+1,name=name,api_format="openai",sort_order=i+1,is_active=True) for i,name in enumerate(suppliers)]


def show(entry,tag):
    expect(entry).to_be_visible()
    expect(entry).to_be_focused()
    page.wait_for_timeout(220)
    state=entry.evaluate(probe)
    state["clipped"]=entry.evaluate("""e=>{
      const t=e.querySelector('.pop-item-title')||e;
      return [t.clientWidth,t.scrollWidth,e.clientWidth,e.scrollWidth]
    }""")
    notes[tag]=state
    if not state["hit"] or not state["inWindow"] or state["clipped"][3]-state["clipped"][2]>2:
        issues.append([key,tag,"geometry",state["clipped"]])
    if not baseline and tag in ("model","provider"):
        hint=page.locator(".n-popover,.n-tooltip").filter(has_text="NorthShore-QA-").first
        expect(hint).to_be_visible()
        expect(hint).to_contain_text(long)
        assert hint.evaluate("""e=>{const r=e.getBoundingClientRect();return r.left>=-1 && r.top>=-1 &&
            r.bottom<=innerHeight+1 && r.right<=innerWidth+1 && e.clientWidth>=e.scrollWidth-1}""")
        assert entry.evaluate(probe)["hit"]
    if tag=="slider":
        state["track"]=entry.evaluate("""el=>{
          const core=getComputedStyle(el.querySelector('.ui-step-core'));
          const raw=getComputedStyle(document.documentElement);
          const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
          const hex=s=>{ctx.clearRect(0,0,1,1);ctx.fillStyle=s;ctx.fillRect(0,0,1,1);
            return '#'+Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3).map(v=>v.toString(16).padStart(2,'0')).join('')};
          return {fill:hex(core.backgroundColor),ring:hex(core.outlineColor),style:core.outlineStyle,width:core.outlineWidth,
            expected:hex(raw.getPropertyValue('--world-solid')),edge:hex(raw.getPropertyValue('--world-ring'))};
        }""")
        t=state["track"]
        if not baseline: assert t["fill"]==t["expected"] and t["ring"]==t["edge"] and t["style"]=="solid" and t["width"]=="2px",t
    if tag=="permission":
        state["lines"]=approval_menu.locator(".pop-item-desc").evaluate_all(
            "els=>els.map(e=>[e.scrollWidth-e.clientWidth,e.scrollHeight-e.clientHeight,e.clientHeight])")
        if not baseline:assert all(x<=1 and y<=1 for x,y,_ in state["lines"]),state
    page.screenshot(path=str(c.out/(key+"-"+tag+".png")))
    return state


with db["open_shell"](models) as c:
    page=c.page
    chip=c.composer.locator(".cc-model-chip")
    popup=page.locator(".cc-model-pop")
    selected=popup.locator('.wb-mp-options [aria-selected=true]')
    group=popup.locator(".cc-mp-prov-row")
    approval=c.composer.locator(".cc-approval-chip")
    approval_menu=page.locator(".cc-approval-pop")
    report,issues={},[]
    worlds=[(s,w) for w in ("graphite","forest","campfire","tide","breeze","sakura") for s in ("dark","light")]
    for scheme,world in (worlds if full else worlds[:3]):
        page.emulate_media(color_scheme=scheme,reduced_motion="reduce")
        page.evaluate("""p=>{localStorage.setItem('chatcoder.theme',p[0]);localStorage.setItem('chatcoder.world',p[1])}""",[scheme,world])
        page.reload(timeout=90000)
        expect(chip).to_contain_text("本地写作 0001")
        for width,height in (((1380,900),(960,640),(640,660)) if full else ((1380,900),(640,660))):
            key=f"{world}-{scheme}-{width}"
            notes=report[key]={}
            page.set_viewport_size(dict(width=width,height=height))
            page.evaluate("""w=>{const s=document.documentElement.style;if(w<1000)s.setProperty('--ui-font-size','18px');
                else s.removeProperty('--ui-font-size')}""",width)
            page.mouse.move(5,6)
            page.wait_for_timeout(300)
            chip.click()
            expect(selected).to_have_attribute("aria-setsize","1200")
            selected.press("End")
            tail=popup.locator('[data-choice="1199"]')
            show(tail,"model")
            notes["shelf"]=popup.locator(".wb-mp-options").evaluate("""e=>{
              const active=e.querySelector('[role=option]'),row=active.getBoundingClientRect().height;
              const rows=e.getBoundingClientRect().height/row;
              return {whole:Math.abs(rows-Math.round(rows))*row,rows,step:row,
                supported:CSS.supports("height","round(down,17px,8px)")};
            }""")
            avatar=group.locator(".prov-avatar")
            notes["avatar"]=avatar.evaluate(probe)
            if not baseline:
                if notes["shelf"]["supported"]:assert notes["shelf"]["whole"]<=1,notes["shelf"]
                assert avatar.evaluate("e=>getComputedStyle(e).backgroundImage==='none'")
            page.keyboard.press("Home")
            expect(selected).to_be_focused()
            expect(chip).to_contain_text("本地写作 0001")
            slider=popup.get_by_role("slider")
            slider.press("Home")
            slider.press("ArrowRight")
            expect(slider).to_have_attribute("aria-valuenow","1")
            show(slider,"slider")
            group.press("ArrowRight")
            providers=page.locator(".wb-provider-list")
            choices=providers.get_by_role("menuitemradio")
            expect(choices).to_have_count(2)
            expect(choices.first).to_be_focused()
            page.keyboard.press("ArrowDown")
            show(choices.last,"provider")
            page.keyboard.press("Escape")
            expect(providers).to_be_hidden()
            if popup.is_visible():page.keyboard.press("Escape")
            expect(popup).to_be_hidden()
            expect(chip).to_contain_text("本地写作 0001")
            approval.click()
            controls=approval_menu.get_by_role("menuitemradio")
            expect(controls).to_have_count(3)
            before=approval_menu.locator('[aria-checked=true]').inner_text()
            controls.first.press("End")
            show(controls.last,"permission")
            assert before==approval_menu.locator('[aria-checked=true]').inner_text()
            page.keyboard.press("Escape")
            expect(approval_menu).to_be_hidden()
            print(key,"errors",len(issues),flush=True)
            (c.out/"picker-state.json").write_text(json.dumps(dict(data=report,errors=issues),ensure_ascii=False),encoding="utf8")
    if not baseline:assert not issues,issues
