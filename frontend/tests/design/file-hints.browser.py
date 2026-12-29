"""真实工具页：鼠标停在父目录后，路径气泡和箭头均不得拦截下一行。
--before 只采集遮挡现象并使用可见箭头验证预览；不把旧版本计作中点通过。
"""
from pathlib import Path
import json,re,runpy,sys
from playwright.sync_api import expect

before="--before" in sys.argv
if before:sys.argv.remove("--before")
qa="--qa" in sys.argv
if qa:sys.argv.remove("--qa")
f=runpy.run_path(str(Path(__file__).resolve().parents[1]/"panels"/"panel_fixture.py"))
root=f["root"]
dirs={"":("docs/","src/","tests/","package.json","README.md"),
      "/src":("components/","main.ts"),
      "/src/components":("reader/","App.vue"),
      "/src/components/reader":("BookCard.ts","BookList.ts","Toolbar.ts")}
source="export const bookCardTitle = '青屿书架'\n"

def api(method,path,args,req):
    if method!="GET":return None
    if path in ("/api/preview/children","/api/projects/1/tree"):
        target=args.get("path") or root
        return {"path":target,"children":[dict(name=item.rstrip("/"),path=target+"/"+item.rstrip("/"),
              type="dir" if item.endswith("/") else "file") for item in dirs[target.removeprefix(root)]]}
    if path in ("/api/preview/stat","/api/preview/resource","/api/preview/text"):
        return dict(name="BookCard.ts",path=root+"/src/components/reader/BookCard.ts",kind="text",exists=True,
                    is_dir=False,language="typescript",content=source,size=len(source.encode()),truncated=False)

scan="""target=>{
 const r=target.getBoundingClientRect(),tip=document.querySelector(".n-popover__content");
 const panel=tip?.closest(".n-popover");
 const arrow=panel?.querySelector(".n-popover-arrow");
 const hit=(x,y)=>target.contains(document.elementFromPoint(x,y));
 const x=r.left+r.width/2,y=r.top+r.height/2;
 const q=target.querySelector(".ft-chev").getBoundingClientRect();
 const a=arrow?.getBoundingClientRect();
 const pt=a?[a.left+a.width/2,Math.max(a.top+1,r.top+1)]:null;
 return {target:target.querySelector(".ft-name").innerText,center:hit(x,y),chevron:hit(q.x+q.width/2,q.y+q.height/2),
    body:panel?getComputedStyle(panel).pointerEvents:null,content:tip?getComputedStyle(tip).pointerEvents:null,
    arrow:arrow?getComputedStyle(arrow).pointerEvents:null,
    underArrow:pt&&pt[1]<r.bottom&&pt[0]>r.left&&pt[0]<r.right?hit(...pt):null};
}"""
with f["open_panel"]("files",api,ordinary=not qa,width=1360,height=930) as c:
    p=c.page
    fs=p.locator(".wc-slot-fs button").first
    tree=c.panel.get_by_role("tree",name="项目文件")
    def node(name):
        return tree.locator('[role="treeitem"]').filter(has=p.get_by_text(name,exact=True)).first
    expect(node("src")).to_be_visible()
    p.wait_for_timeout(600)
    fs.click()
    expect(c.panel.locator(".ft-body")).to_have_class(re.compile(r"\bis-wide\b"))
    report={}
    node("src").locator(".ft-chev").click()
    for parent,child,rel in (("src","components","/src"),("components","reader","/src/components"),
                             ("reader","BookCard.ts","/src/components/reader")):
        branch=node(parent)
        current=node(child)
        expect(current).to_be_in_viewport()
        p.mouse.move(4,4)
        p.wait_for_timeout(300)
        branch.locator(".ft-label").hover()
        tip=p.get_by_text(root+rel,exact=True).last
        expect(tip).to_be_visible()
        p.wait_for_timeout(240)
        result=report[parent]=current.evaluate(scan)
        print(parent,result,flush=True)
        (c.out/"hit.json").write_text(json.dumps(report,indent=2),encoding="utf8")
        if parent=="src":p.screenshot(path=str(c.out/"hover.png"))
        if not before:
            assert branch.get_attribute("aria-description")==root+rel
            assert result["center"] and result["chevron"] and result["underArrow"] is not False,result
            assert all(result[k]=="none" for k in ("body","content","arrow")),result
            current.click()
        else:
            # 旧包中点实测单独记录。移开指针、点可见折叠箭头，不用 force 或 DOM 调用。
            p.mouse.move(4,4)
            p.wait_for_timeout(320)
            if child.endswith(".ts"):current.locator(".ft-name").click()
            else:current.locator(".ft-chev").click()
    expect(c.panel.locator(".wb-file-preview .ft-ph-name")).to_have_text("BookCard.ts")
    expect(c.panel.locator(".monaco-editor .view-lines").first).to_contain_text("bookCardTitle",timeout=18000)
    p.mouse.move(4,4)
    p.wait_for_timeout(300)
    p.screenshot(path=str(c.out/"opened.png"))
    assert all(method=="GET" for method,_,_ in c.requests)
    print("preview reached","chevrons" if before else "center",flush=True)
