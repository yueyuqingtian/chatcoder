"""普通包实屏：从停靠文件页打开并滚动后，用真实输入切换全屏，缩窄、恢复。仅内存 GET。"""
from pathlib import Path
from playwright.sync_api import expect
import hashlib, json, runpy, sys

if not __debug__:raise SystemExit("验证依赖断言，不能在 -O 下运行")

f=runpy.run_path(str(Path(__file__).resolve().parents[1]/"panels"/"panel_fixture.py"))
root=f["root"]
path=root+"/src/reader/core/position.ts"
source="".join(f"const step{i:04d} = {i};\n" for i in range(1,1801))
demo={"src":{"reader":{"core":{"position.ts":None,"select.ts":None},"icons.ts":None}},"tests":{},"README.md":None}
baseline="--before" in sys.argv
if baseline:sys.argv.remove("--before")
keyboard="--keyboard" in sys.argv
if keyboard:sys.argv.remove("--keyboard")


def build(parent,files):
    return [dict(name=n,path=parent+"/"+n,type="dir" if isinstance(child,dict) else "file",
                 children=build(parent+"/"+n,child) if isinstance(child,dict) else None)
            for n,child in files.items()]


def api(method,url,args,_):
    assert method=="GET"
    if url in ("/api/preview/children","/api/projects/1/tree"):
        target=args.get("path") or root
        nodes=demo
        for part in target.removeprefix(root).strip("/").split("/"):
            if part:nodes=nodes[part]
        return {"path":target,"children":build(target,nodes)}
    if url in ("/api/preview/stat","/api/preview/resource","/api/preview/text"):
        assert not args.get("path") or args["path"]==path, "打开了错误的项目项"
        return dict(name="position.ts", path=path, kind="text", exists=True, is_dir=False,
                    language="typescript", content=source, size=len(source.encode()), truncated=False)


SCAN="""e=>{
 const view=e.getBoundingClientRect();
 const values=[...e.querySelectorAll('.view-lines .view-line')].map(line=>{
   const b=line.getBoundingClientRect();
   const token=line.innerText.match(/step(\\d{4})/);
   if(!token||b.bottom<=view.top||b.top>=view.bottom)return;
   return [Number(token[1]),Math.round(b.top-view.top)];
 }).filter(Boolean).sort((a,b)=>a[0]-b[0]);
 const fs=document.querySelector('.wc-slot-fs button'),b=fs.getBoundingClientRect();
 const target=document.elementFromPoint(b.left+b.width/2,b.top+b.height/2);
 const title=document.querySelector('.wb-file-preview .ft-ph-name');
 return {width:innerWidth,theme:document.documentElement.dataset.theme,
   name:title?.textContent,editor:Math.round(view.width),first:values.at(0),last:values.at(-1),
   overflow:document.documentElement.scrollWidth-innerWidth,
   caption:fs.ariaLabel,hit:fs.contains(target),pressed:fs.ariaPressed,canTab:fs.tabIndex===0,
   visible:b.width>=20&&b.height>=20, busy:document.body.classList.contains('panel-animating')};
}"""


with f["open_panel"]("files",api,ordinary=True,width=1410,height=910) as c:
    p=c.page
    p.emulate_media(color_scheme="light")
    fs=p.locator(".wc-slot-fs button").first
    title=c.panel.locator(".wb-file-preview .ft-ph-name")
    editor=c.panel.locator(".ft-panel .monaco-editor").first
    tree=c.panel.get_by_role("tree",name="项目文件")
    for name in ("src","reader","core"):
        node=tree.locator('[role="treeitem"]').filter(has=p.get_by_text(name,exact=True)).first
        if node.get_attribute("aria-expanded")!="true":
            node.locator(".ft-chev").click()
            expect(node).to_have_attribute("aria-expanded","true")
    if keyboard:
        tree.focus()
        p.keyboard.press("ArrowRight")
        leaf=tree.locator('[role=treeitem]').filter(has=p.get_by_text("position.ts",exact=True))
        expect(tree).to_have_attribute("aria-activedescendant",leaf.get_attribute("id"))
        p.keyboard.press("Enter")
    else:
        tree.get_by_text("position.ts",exact=True).click()
    expect(title).to_have_text("position.ts")
    expect(editor.locator(".view-lines")).to_contain_text("step0001",timeout=24000)
    p.wait_for_timeout(500)
    editor.locator(".view-lines").first.evaluate("e=>document.fonts.ready.then(()=>true)")
    b=editor.bounding_box()
    p.mouse.move(b["x"]+b["width"]*.58,b["y"]+b["height"]*.5)
    p.mouse.click(b["x"]+b["width"]*.58,b["y"]+b["height"]*.5)
    for _ in range(5):p.keyboard.press("PageDown")
    p.wait_for_timeout(600)
    for _ in range(3):p.mouse.wheel(0,120)
    p.wait_for_timeout(700)
    rows={}
    def record(name,full):
        p.mouse.move(1,1)
        p.wait_for_timeout(650)
        expect(title).to_have_text("position.ts")
        expect(fs).to_have_attribute("aria-pressed",str(full).lower())
        point=rows[name]=editor.evaluate(SCAN)
        print(name,point,flush=True)
        p.screenshot(path=str(c.out/(name+".png")))
        assert point["first"] and point["last"] and point["theme"]=="light"
        (c.out/"retention.json").write_text(json.dumps(dict(rows=rows,keyboard=keyboard,
            reads=[key for method,key,a in c.requests if key.startswith("/api/preview/")],
            source=hashlib.sha256(source.encode()).hexdigest()),ensure_ascii=False,indent=2),encoding="utf8")
    def trigger(key):
        if keyboard:
            p.locator(".wc-slot-panel button").first.focus()
            p.keyboard.press("Shift+Tab")
        else:fs.focus()
        expect(fs).to_be_focused()
        p.keyboard.press(key)
    record("dock",False)
    assert rows["dock"]["first"][0]>100, "未实际滚到相距足够远的内容"
    trigger("Enter")
    record("full",True)
    trigger("Space")
    record("exit",False)
    for w,h in [(640,750),(390,740),(320,680),(1410,910)]:
        p.set_viewport_size(dict(width=w,height=h))
        record("dock"+str(w),False)
    fs.click()
    record("fullAgain",True)
    p.set_viewport_size(dict(width=390,height=740))
    record("full390",True)
    trigger("Enter")
    record("exit390",False)
    p.set_viewport_size(dict(width=1410,height=910))
    record("restore",False)
    # Monaco 的首个可见 token 必须仍在同一行，像素取整只容忍一行。
    bad=[name for name,v in rows.items() if not v["canTab"] or not v["visible"] or not v["hit"] or
         v["busy"] or v["editor"]<80 or v["overflow"]>1 or not v["caption"] or
         abs(v["first"][0]-rows["dock"]["first"][0])>1]
    print("issues",bad,flush=True)
    if not baseline:assert not bad
    assert all(method=="GET" for method,_,_ in c.requests)
    assert sum(url=="/api/preview/resource" for _,url,_ in c.requests)==1, "切换视图触发了重复文件读取"
