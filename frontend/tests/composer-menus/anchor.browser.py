"""在首页滚动但不触发窗口 resize，候选列表仍应可定位并保持输入点。"""
import sys,json
from menu_fixture import open_shell,btn,expect
before="--before" in sys.argv
if before:sys.argv.remove("--before")
if not __debug__:raise SystemExit("需要开启断言")
sample="""el=>{
  const home=el.closest('.es-home'),main=el.closest('.app-main');
  const b=el.getBoundingClientRect(),h=home.getBoundingClientRect(),m=main.getBoundingClientRect();
  const selected=el.querySelector('[role=option][aria-selected=true]')?.getBoundingClientRect();
  const row=el.querySelector('.mention-list').getBoundingClientRect();
  return {room:el.style.getPropertyValue('--candidate-room'),y:Math.round(home.scrollTop),
    above:Math.round(Math.max(0,Math.max(m.top,h.top)-b.top)),below:Math.round(Math.max(0,b.bottom-Math.min(m.bottom,h.bottom))),
    height:Math.round(b.height),list:Math.round(row.height),x:el.scrollWidth-el.clientWidth,
    anchor:Math.round(el.closest('.composer').getBoundingClientRect().top),
    placement:el.closest('.mention-anchor').hasAttribute('data-below')?'below':'above',
    hit:el.contains(document.elementFromPoint(b.left+32,b.top+12)),
    pick:selected&&selected.bottom>row.top&&selected.top<row.bottom};
}"""
with open_shell() as c:
    p=c.page
    el=p.locator(".wb-candidate-menu")
    output={}
    for width,height in [(640,660),(390,620),(320,560),(960,590)]:
        p.set_viewport_size(dict(width=width,height=height))
        p.evaluate("""()=>{document.documentElement.dataset.theme='dark';
          document.documentElement.style.setProperty('--ui-font-size','18px')}""")
        p.wait_for_timeout(210)
        for kind in ["files","commands"]:
            c.prompt.fill("@" if kind=="files" else "/qa-note")
            expect(el).to_be_visible()
            if kind=="files":
                btn(el,"文件").click()
                expect(el.get_by_role("option")).to_have_count(20)
            else:
                expect(el.get_by_role("option").first).to_have_attribute("aria-setsize","1200")
            c.prompt.focus()
            for idx,where in enumerate([0,64,1_000_000,0]):
                p.locator(".es-home").first.evaluate("(e,y)=>e.scrollTo(0,y)",where)
                p.wait_for_timeout(150)
                label=f"{width}-{kind}-{idx}-{where}"
                view=el.evaluate(sample)
                output[label]=view
                print(label,view,flush=True)
                if where>1000:p.screenshot(path=str(c.out/(label+".png")))
                if not before:
                    assert view["above"]<=1 and view["below"]<=1 and view["hit"] and view["x"]<=1,view
                    assert view["list"]>=32,view
                    expect(c.prompt).to_be_focused()
            c.prompt.press("Escape")
            expect(el).to_be_hidden()
            expect(p.locator("[data-candidate-below]")).to_have_count(0)
            c.prompt.fill("")
    assert len(output)==32
    (c.out/"anchor.json").write_text(json.dumps(output,ensure_ascii=False,indent=2),encoding="utf8")
