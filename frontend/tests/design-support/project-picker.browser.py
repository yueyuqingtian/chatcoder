"""项目检索：实测下拉列表 DOM、打开后跨断点、长名称搜索、键盘选项、合成组词与草稿。
只读离线页面，拒绝外部请求。--before 仅输出旧版观测，不纳入全量门禁。
"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).resolve().parents[1] / "workbench.browser.py"))["api"]
POP=".es-home .cc-ws-pop"
SEARCH=POP+" input"
TEXTAREA=".es-home .es-composer textarea"
TRIGGERS={"intro":".es-home .es-ws-trigger","bottom":".es-home .es-composer button.cc-ws"}
DRAFT="保持草稿，不执行。"
READ="""popover=>{
    const r=popover.getBoundingClientRect(), field=popover.querySelector("input");
    const list=popover.querySelector('[role=listbox]');
    const id=field.getAttribute("aria-activedescendant");
    const active=id?document.getElementById(id):null, f=list.getBoundingClientRect();
    const v=active?.getBoundingClientRect();
    const center=el=>{
      const z=el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(z.x+z.width/2,z.y+z.height/2));
    };
    return {
      viewport:[innerWidth,innerHeight],box:[r.x,r.y,r.right,r.bottom],rows:list.querySelectorAll('[role=option]').length,
      virtual:!!list.querySelector(".v-vl") || list.getAttribute("data-mode")==="virtual",
      visible:r.x>=0 && r.right<=innerWidth+1 && r.y>=0 && r.bottom<=innerHeight+1,
      hit:center(field) && center(popover.lastElementChild),
      focused:field===document.activeElement,query:field.value,
      active:active?.querySelector(".pop-item-title")?.innerText,
      index:active?.getAttribute("aria-posinset"),total:active?.getAttribute("aria-setsize"),
      cursor:v&&{height:v.height,above:Math.max(0,f.top-v.top),below:Math.max(0,v.bottom-f.bottom),
                 itemWidth:v.width,keyboard:list.getAttribute("data-keyboard")},
      inView:!!active && v.top>=f.top-1 && (v.bottom<=f.bottom+1 || v.height>f.height),
      overflow:document.documentElement.scrollWidth-innerWidth,
      text:document.querySelector(".es-home .es-composer textarea").value,
    };
}"""


def exercise(args,browser):
    dist,out=args.dist.resolve(),args.out
    out.mkdir(exist_ok=True,parents=True)
    projects=[dict(id=i+1,name=f"工程 {i:04d}",path=f"D:/samples/测试 & 演示/{i:04d}/src",archived=False)
              for i in range(args.size)]
    projects[-1]["path"]="D:/samples/归档前/Workspace_TailNeedle/release"
    projects[-1]["name"]="末项，非归档"
    data=dict(size=len(projects),errors=[],samples={},opening={},focus={})
    p=browser.new_page(viewport={"width":1360,"height":840},service_workers="block",reduced_motion="reduce")
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui" or req.method!="GET":
            data["errors"].append((req.method,u.path))
            return r.abort()
        if u.path.startswith("/api/"):
            return r.fulfill(json=projects if u.path=="/api/projects" else api(u.path,True))
        f=(dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=f) if f.is_relative_to(dist) and f.is_file() else r.abort()
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    p.on("pageerror",lambda e:data["errors"].append(str(e)[:180]))
    p.set_default_timeout(18000)
    p.add_init_script("""localStorage.setItem("chatcoder.ui-prefs",JSON.stringify({globalFontSize:18}));
      document.addEventListener("keydown",e=>{
        if (e.key==="Enter" && e.target.matches("button.cc-ws, button.es-ws-trigger")){
          const start=performance.now();
          window.pickerMs=null;
          const check=()=>{if(document.querySelector(".cc-ws-pop [role=option]"))
              requestAnimationFrame(()=>{window.pickerMs=performance.now()-start;});
            else if(performance.now()-start<10000) requestAnimationFrame(check)};
          requestAnimationFrame(check);
        }
      },true)
    """)
    p.goto("https://local.ui/index.html",timeout=90000)
    field=p.locator(SEARCH)
    pop=p.locator(POP)
    p.locator(TEXTAREA).first.fill(DRAFT)
    def save():
        (out/"picker.json").write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding="utf8")
    def snap(tag,shot=False):
        p.wait_for_timeout(275)
        d=data["samples"][tag]=pop.evaluate(READ)
        print(tag,d["rows"],d["focused"],d["box"],d.get("active"),d["inView"],flush=True)
        if shot or tag.endswith("-last") or not d["visible"] or not d["hit"] or not d["inView"]:p.screenshot(path=str(out/(tag+".png")))
        save()
        return d
    def open_panel(trigger,tag):
        trigger.focus()
        p.keyboard.press("Enter")
        p.wait_for_function("()=>Number.isFinite(window.pickerMs) && document.activeElement.matches('.cc-ws-pop input')")
        data["opening"][tag]=round(p.evaluate("window.pickerMs"),1)
        print("open",tag,data["opening"][tag],flush=True)
    for name,sel in TRIGGERS.items():
        trigger=p.locator(sel).first
        open_panel(trigger,name)
        snap(name+"-initial",True)
        for width,height in ((640,660),(390,710),(320,660),(1360,840)):
            p.set_viewport_size({"width":width,"height":height})
            snap(f"{name}-{width}",width==320)
        field.fill("  tAiLNeEdLe ")
        p.wait_for_function("()=>document.querySelectorAll('.cc-ws-pop [role=option]').length===1")
        field.evaluate("""e=>e.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:229,isComposing:true,
                            bubbles:true,cancelable:true}))""")
        row=snap(name+"-filter")
        assert row["active"]==projects[-1]["name"]
        p.keyboard.press("Enter")
        pop.wait_for(state="hidden")
        data["focus"][name]=trigger.evaluate("e=>e===document.activeElement")
        for button in TRIGGERS.values():
            p.locator(button+" .cc-ws-name, "+button+" .es-ws-name").filter(has_text=projects[-1]["name"]).first.wait_for()
        open_panel(trigger,name+"-second")
        snap(name+"-last")
        p.keyboard.press("ArrowUp")
        snap(name+"-previous")
        if not args.before:
            p.keyboard.press("Home")
            first=snap(name+"-home")
            assert first["active"]==projects[0]["name"],first
            p.keyboard.press("PageDown")
            paged=snap(name+"-page")
            assert paged["active"]!=projects[0]["name"],paged
            p.keyboard.press("End")
            assert snap(name+"-end")["active"]==projects[-1]["name"]
            field.fill("没有这样的目录_000809424")
            p.wait_for_function("()=>document.querySelectorAll('.cc-ws-pop [role=option]').length===0")
            assert not field.get_attribute("aria-activedescendant")
            p.keyboard.press("Enter")
            assert field.is_visible(), "空结果错误触发了选择"
            field.fill("工程 0001")
            p.wait_for_function("()=>document.querySelectorAll('.cc-ws-pop [role=option]').length===1")
            p.keyboard.press("Home")
            p.keyboard.press("End")
            assert field.evaluate("e=>e.selectionStart===e.value.length"), "搜索文本的 Home/End 被项目导航抢占"
        p.keyboard.press("Escape")
        pop.wait_for(state="hidden")
        data["focus"][name+"-esc"]=trigger.evaluate("e=>e===document.activeElement")
        save()
    p.close()
    assert not data["errors"]
    if args.before:return
    assert all(data["focus"].values()),data["focus"]
    for name,row in data["samples"].items():
        assert row["visible"] and row["hit"] and row["focused"] and row["overflow"]<=1,(name,row)
        assert row["text"]==DRAFT and row["inView"],(name,row)
        if name.endswith("-filter"):
            assert row["rows"]==1
        elif len(projects)>64:
            assert row["virtual"] and row["rows"]<=24 and int(row["total"])==len(projects),(name,row)
        if name.endswith("-last"):assert row["active"]==projects[-1]["name"]
        if name.endswith("-previous"):assert row["active"]==projects[-2]["name"]


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--size",type=int,default=1200)
    cli.add_argument("--before",action="store_true")
    a=cli.parse_args()
    assert 3<=a.size<=5000 and (a.dist/"index.html").is_file() and not (a.dist/"performance.html").exists()
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        exercise(a,b)
        b.close()
