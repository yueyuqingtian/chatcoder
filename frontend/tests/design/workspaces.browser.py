"""隔离、纯读取的项目与工作树交互验收。只查看和取消，未接 native IPC。"""
from pathlib import Path
from urllib.parse import parse_qs,urlsplit
import runpy,json,sys
from playwright.sync_api import expect
common=runpy.run_path(str(Path(__file__).resolve().parents[1]/"workspace-dialogs"/"workspace_fixture.py"))
button,check=common["button"],common["check"]
before="--before" in sys.argv
if before:sys.argv.remove("--before")
report={}
snapshot="""node=>{
 const r=node.getBoundingClientRect(),s=getComputedStyle(node),x=r.x+r.width/2,y=r.y+r.height/2;
 const shell=node.closest('.n-input'),style=shell&&getComputedStyle(shell);
 return {box:[r.x,r.y,r.width,r.height],hit:node.contains(document.elementFromPoint(x,y)),
  visible:node.matches(':focus-visible'),active:document.activeElement===node,style:s.outlineStyle,
  width:s.outlineWidth,outer:style?.outlineStyle,outerWidth:style?.outlineWidth,
  color:s.color,world:s.getPropertyValue('--world-ring'),ink:s.getPropertyValue('--wb-ink')};
}"""
layout="""el=>{
 const rect=e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height]};
 const body=el.querySelector('.ui-dialog-body'),foot=el.querySelector('.ui-dialog-footer'),cap=el.querySelector('.wb-tree-caption');
 const mark=cap&&cap.querySelector('svg'),text=cap&&cap.querySelector('strong');
 const submit=foot.querySelector('button:last-of-type'),hot=rect(submit);
 const collisions=[...el.querySelectorAll('.wtc-repo')].filter(row=>{
    const name=row.querySelector('.wtc-repo-name'),aside=row.querySelector('.wtc-repo-side').getBoundingClientRect();
    const range=document.createRange(); range.selectNodeContents(name);
    return [...range.getClientRects()].some(line=>line.bottom>aside.top&&line.top<aside.bottom&&line.right+3>aside.left);
 }).length;
 return {root:document.documentElement.scrollWidth-innerWidth,over:body.scrollWidth-body.clientWidth,collisions,
    action:submit.contains(document.elementFromPoint(hot[0]+hot[2]/2,hot[1]+hot[3]/2)),
    within:rect(foot)[1]+rect(foot)[3]<=innerHeight+1,
    aligned:!mark||Math.abs(rect(mark)[1]-rect(text)[1])<8,
    overflow:[...el.querySelectorAll('.pd-icons,.pd-colors,.wtc-form,.wb-source-search,.pd-fb-row,.wtc-repo')]
       .filter(e=>e.scrollWidth-e.clientWidth>1).map(e=>[e.className,e.scrollWidth-e.clientWidth]).slice(0,4)};
}"""

def capture(part,field=None):
    page.wait_for_timeout(220)
    row=report[key+"-"+part]=dialog.evaluate(layout)
    if field:row["state"]=field.evaluate(snapshot)
    print(key,part,row["over"],row["overflow"],row.get("state",{}).get("hit"),flush=True)
    page.screenshot(path=str(state.out/(key+"-"+part+".png")))
    (state.out/"workspaces.json").write_text(json.dumps(report,ensure_ascii=False),encoding="utf8")
    if before:return
    assert row["over"]<=1 and row["root"]<=1 and not row["overflow"] and not row["collisions"],row
    assert row["aligned"] and row["within"] and row["action"],row
    if field:
        v=row["state"]
        assert v["active"] and v["hit"] and v["visible"],v
        if part in ("filter","repos"):
            assert v["ink"] and v["style"]=="none" and v["outer"]=="solid" and v["outerWidth"]=="2px",v


def prepare(scheme,size):
    page.mouse.move(4,4)
    page.set_viewport_size({"width":1380,"height":900})
    page.evaluate("""([s,n])=>{localStorage.setItem('chatcoder.theme',s);
       localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:n}))}""",[scheme,size])
    page.reload(timeout=90000)
    page.locator("html[data-theme="+scheme+"]").wait_for()
    page.locator(".wb-shell").wait_for()


def listing(r):
    name=parse_qs(urlsplit(r.request.url).query).get("path",[""])[0]
    path="D:/books"
    data=dict(path=name,parent="" if name else None,places=[],crumbs=[],entries=[],truncated=False)
    if not name:data["entries"]=[dict(name="书稿",path=path)]
    else:
        data["crumbs"]=[dict(name="书稿",path=path)]
        data["entries"]=[dict(name=f"校对记录 {i:04}",path=f"{path}/{i}") for i in range(1000)]
        data["entries"][-1].update(name="附录 · "+"Reading_position_"*5+"0999")
    r.fulfill(json=data)


for kind in ("project","tree"):
    with common["workspace"](kind=="tree") as state:
        page=state.page
        repos=[dict(path=f"D:/books/chapter/{i:03}",name=f"卷册 {i:03}",branch="main",
                    is_root=i==0,has_commits=i>0,dirty=i==1) for i in range(129)]
        repos[1].update(name="卷册 001 · "+"Chapter_Notes_"*4,branch="feature/reader")
        page.route("http://local.ui/api/projects/1/repo-candidates",lambda r:r.fulfill(json=repos))
        page.route("http://local.ui/api/utils/pick-directory",lambda r:r.fulfill(json={"path":None,"unsupported":True}))
        page.route("http://local.ui/api/utils/browse-dirs?*",listing)
        for scheme,size in [("light",14),("dark",18)]:
            prepare(scheme,size)
            for width,height in [(1380,900),(960,640),(640,660)]:
                key=kind+"-"+scheme+"-"+str(width)
                page.set_viewport_size(dict(width=1380,height=900))
                page.wait_for_timeout(340)
                page.mouse.move(5,5)
                if kind=="project":
                    button(page,"添加项目").click()
                    dialog=page.locator(".pd-dialog")
                else:
                    page.locator(".sb-project-name").first.hover()
                    button(page,"新建工作树").first.click()
                    dialog=page.get_by_role("dialog",name="新建工作树")
                expect(dialog).to_be_visible()
                page.set_viewport_size(dict(width=width,height=height))
                page.wait_for_timeout(380)
                if kind=="project":
                    drop=dialog.locator(".pd-drop")
                    drop.focus()
                    page.keyboard.press("Shift+Tab")
                    page.keyboard.press("Tab")
                    capture("choose",drop)
                    drop.press("Enter")
                    panel=dialog.get_by_role("group",name="选择文件夹")
                    button(panel,"书稿").click()
                    field=panel.get_by_role("textbox",name="筛选当前目录")
                    field.fill("0999")
                    field.press("End")
                    capture("filter",field)
                    row=panel.locator("[data-dir-index]").first
                    row.press("Home")
                    capture("entry",row)
                    button(panel,"取消").click()
                    palette=dialog.get_by_role("radiogroup",name="项目图标")
                    palette.get_by_role("radio",checked=True).press("End")
                    capture("icon",palette.get_by_role("radio").last)
                    dialog.get_by_role("radiogroup",name="图标颜色").get_by_role("radio",checked=True).press("End")
                    sw=dialog.get_by_role("switch",name="建立项目索引")
                    sw.press("Space")
                    expect(sw).to_have_attribute("aria-checked","false")
                    capture("index",sw)
                else:
                    field=dialog.get_by_role("textbox",name="筛选仓库")
                    field.fill("卷册 001")
                    field.press("End")
                    capture("repos",field)
                    box=dialog.locator(".wtc-repo").first.get_by_role("checkbox")
                    traversed=[]
                    for _ in range(8):
                        page.keyboard.press("Tab")
                        traversed.append(dialog.evaluate("""d=>{const e=document.activeElement;return [
                            d.contains(e),e.tagName,e.getAttribute("aria-label")||e.textContent.trim().slice(0,40)];}"""))
                        if box.evaluate("e=>e===document.activeElement"):break
                    assert box.evaluate("e=>e===document.activeElement"),traversed
                    report[key+"-repos"]["keyboardPath"]=traversed
                    capture("checked",box)
                    box.press("Space")
                    expect(dialog).to_contain_text("已选 127")
                    branch=dialog.get_by_role("textbox",name="分支名")
                    branch.fill("含空格 bad")
                    branch.press("End")
                    expect(button(dialog,"创建工作树")).to_be_disabled()
                    capture("invalid",branch)
                button(dialog,"取消").last.click()
                expect(dialog).not_to_be_visible()
