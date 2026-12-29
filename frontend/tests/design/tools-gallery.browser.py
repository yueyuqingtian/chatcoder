"""文件管理与变更视图：普通包、内存项目，只有 GET，绝不触碰真实仓库。"""
from pathlib import Path
from playwright.sync_api import expect
import json,runpy,sys

from_dock='--from-dock' in sys.argv
if from_dock:sys.argv.remove('--from-dock')
before='--before' in sys.argv
if before:sys.argv.remove('--before')
qa='--qa' in sys.argv
if qa:sys.argv.remove('--qa')
reduced='--reduced' in sys.argv
if reduced:sys.argv.remove('--reduced')

f=runpy.run_path(str(Path(__file__).resolve().parents[1]/"panels"/"panel_fixture.py"))
root=f["root"]
demo={
 "docs":{"产品说明.md":None,"阅读位置与书签.md":None,"交互验收.md":None},
 "public":{"books.svg":None,"favicon.ico":None},
 "src":{"components":{"BookCard.vue":None,"ChapterList.vue":None,"ReaderToolbar.vue":None},
        "reader":{"bookmarks.ts":None,"position.ts":None,"settings.ts":None},
        "styles":{"main.css":None,"reader.css":None},
        "views":{"Bookshelf.vue":None,"Reader.vue":None},
        "App.vue":None,"main.ts":None},
 "tests":{"bookmarks.test.ts":None,"position.test.ts":None},
 "index.html":None,"package.json":None,"README.md":None,"tsconfig.json":None,"vite.config.ts":None,
}
def build(folder,files):
    return [dict(name=n,path=folder+"/"+n,type="dir" if children else "file",
                 children=build(folder+"/"+n,children) if children else None) for n,children in files.items()]
text="""/** 阅读位置用章节与段落编号保存，不依赖页码。 */
export interface ReadingPosition {
  chapter: string
  paragraph: number
  offset: number
}

export function restorePosition(
  chapters: Map<string, string[]>,
  saved: ReadingPosition
): ReadingPosition | null {
  const lines = chapters.get(saved.chapter)
  if (!lines?.length) return null

  const paragraph = Math.min(
    Math.max(0, saved.paragraph),
    lines.length - 1,
  )
  const offset = Math.min(
    Math.max(0, saved.offset),
    lines[paragraph].length,
  )
  return { chapter: saved.chapter, paragraph, offset }
}
"""
def row(path,code="M"):
    return dict(path=path,code=code,old_path=None)
state=dict(f["status"](),clean=False,ahead=2,branch="feature/reader",
           staged=[row("src/reader/position.ts"),row("tests/position.test.ts","A")],
           unstaged=[row("src/components/ReaderToolbar.vue"),row("src/reader/bookmarks.ts"),row("src/styles/reader.css")],
           untracked=[row("docs/阅读位置与书签.md","?")])
def api(method,path,args,req):
    if method!="GET":return None
    if path in ("/api/preview/children","/api/projects/1/tree"):
        target=args.get("path") or root
        nodes=demo
        for part in target.removeprefix(root).strip("/").split("/"):
            if part:nodes=nodes[part]
        return {"path":target,"children":build(target,nodes)}
    if path in ("/api/preview/stat","/api/preview/resource","/api/preview/text"):
        return dict(name="position.ts",path=root+"/src/reader/position.ts",kind="text",exists=True,is_dir=False,
                    language="typescript",content=text,size=len(text.encode()),truncated=False)
    if path in ("/api/git/status","/api/git/status-all"):return state
    if path=="/api/git/repos":
        return [dict(rel="",name="青屿阅读",path=root,is_root=True,branch=state["branch"],detached=False,
                     ahead=2,behind=0,changes=6)]
    if path=="/api/git/diff":
        return dict(path="src/reader/position.ts",text="diff --git a/src/reader/position.ts b/src/reader/position.ts\n--- a/src/reader/position.ts\n+++ b/src/reader/position.ts\n@@ -11,3 +11,7 @@\n   const lines = chapters.get(saved.chapter)\n-  if (!lines) return null\n+  if (!lines?.length) return null\n+  const paragraph = Math.min(\n+    Math.max(0, saved.paragraph),\n+    lines.length - 1,\n+  )\n ",truncated=False,binary=False,new=False)
f["base"]["sessions"][-1]["title"]="阅读位置与书签"
with f["open_panel"]("files" if from_dock else "git",api,ordinary=not qa,width=1360,height=930) as c:
    p=c.page
    if reduced:p.emulate_media(reduced_motion="reduce")
    def shot(name):
        p.mouse.move(4,4)
        p.wait_for_timeout(550)
        p.screenshot(path=str(c.out/(name+".png")))
        print(name,"ready",flush=True)
    fs=p.locator(".wc-slot-fs button").first
    sizes={}
    def measure(name):
        p.wait_for_timeout(600)
        sizes[name]=c.panel.locator(".ft-panel").evaluate("""el=>{
            const tree=el.querySelector(".ft-tree-col");
            const preview=el.querySelector(".wb-file-preview");
            return {w:el.clientWidth,tree:tree.clientWidth,preview:preview?.clientWidth??0,
              busy:document.body.classList.contains("panel-animating"),
              narrow:el.classList.contains("is-narrow"),
              wide:!!el.querySelector(".ft-body.is-wide")}
        }""")
        print(name,sizes[name],flush=True)
        (c.out/"geometry.json").write_text(json.dumps(sizes,indent=2),encoding="utf8")
    if from_dock:
        c.panel.locator(".ft-panel").wait_for()
        measure("dock")
    fs.click()
    p.wait_for_timeout(420)
    if not from_dock:c.show("files")
    measure("wide")
    tree=c.panel.get_by_role("tree",name="项目文件")
    expect(tree.get_by_text("src",exact=True)).to_be_visible()
    for folder in ("docs","src","components","reader","styles","tests"):
        node=tree.locator('[role="treeitem"]').filter(has=tree.page.get_by_text(folder,exact=True)).first
        if node.get_attribute("aria-expanded")!="true":node.click()
    shot("ChatCoder-Tree")
    tree.get_by_text("position.ts",exact=True).click()
    expect(c.panel.locator(".wb-file-preview .ft-ph-name")).to_have_text("position.ts")
    expect(c.panel.locator(".monaco-editor .view-lines").first).to_contain_text("restorePosition",timeout=18000)
    shot("ChatCoder-Files")
    measure("opened")
    if from_dock:
        fs.click()
        measure("dockedAgain")
        fs.click()
        measure("fullAgain")
        # 快速连续切换三次，末次应为窄；不要让第一次定时器提前结束后两次门控。
        for turn in range(3):fs.click()
        measure("fastDock")
        fs.click()
        measure("lastFull")
        c.show("git")
    else:
        c.panel.locator('.rp-head [role="tab"]').filter(has_text="Git").first.click()
    git=c.panel.locator(".wb-git")
    rows=git.locator(".gp-row-main")
    expect(rows).to_have_count(6)
    rows.filter(has_text="position.ts").first.click()
    expect(git.locator(".gp-diff")).to_contain_text("paragraph")
    shot("ChatCoder-Git")
    assert all(method=="GET" for method,_,_ in c.requests)
    if not before:
        for name,row in sizes.items():
            assert not row["busy"] and row["narrow"]==(row["w"]<540) and row["wide"]==(row["w"]>=960),(name,row)
            if name in ("opened","fullAgain","lastFull"):assert row["tree"]>100 and row["preview"]>360,(name,row)
            if name in ("dockedAgain","fastDock"):assert row["tree"]==0 and row["preview"]>200,(name,row)
