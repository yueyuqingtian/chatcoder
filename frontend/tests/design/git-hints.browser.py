"""Git 变更列表：在第二个文件的路径提示出现后，第一行真实中点仍能打开差异。
--before 只描述旧版命中与键盘回退，不把被遮挡的中点算作通过。
"""
from pathlib import Path
import json,runpy,sys
from playwright.sync_api import expect

before="--before" in sys.argv
if before:sys.argv.remove("--before")
qa="--qa" in sys.argv
if qa:sys.argv.remove("--qa")
f=runpy.run_path(str(Path(__file__).resolve().parents[1]/"panels"/"panel_fixture.py"))
paths=["src/reader/bookmarks.ts","src/reader/position.ts","src/reader/storage.ts"]
state=dict(f["status"](),clean=False,staged=[dict(path=path,code="M",old_path=None) for path in paths])
diff="diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-previous\n+selected\n"

def api(method,path,args,req):
    if method!="GET":return None
    if path in ("/api/git/status","/api/git/status-all"):return state
    if path=="/api/git/repos":
        return [dict(rel="",name="青屿阅读",path=f["root"],is_root=True,branch="main",
                     detached=False,ahead=0,behind=0,changes=3)]
    if path=="/api/git/diff":
        return dict(path=paths[0],text=diff,truncated=False,binary=False,new=False)

probe="""row=>{
    const {left,top,width,height}=row.getBoundingClientRect();
    const x=left+width/2, y=top+height/2, mid=document.elementFromPoint(x,y);
    const tip=document.querySelector(".n-popover__content"),panel=tip?.closest(".n-popover");
    const arrow=panel?.querySelector(".n-popover-arrow");
    const events=el=>el?getComputedStyle(el).pointerEvents:null;
    return {center:row.contains(mid),element:mid.className,x,y,
            body:events(panel),content:events(tip),arrow:events(arrow)};
}"""
with f["open_panel"]("git",api,ordinary=not qa,width=1360,height=930) as c:
    p=c.page
    git=c.panel.locator(".wb-git")
    rows=git.locator(".gp-row-main")
    expect(rows).to_have_count(3)
    report={}
    for layout in ("dock","full"):
        if layout=="full":p.locator(".wc-slot-fs button").first.click()
        p.wait_for_timeout(550)
        assert paths[0] in rows.first.get_attribute("aria-label")
        assert paths[1] in rows.nth(1).get_attribute("aria-label")
        rows.nth(1).hover()
        expect(p.locator(".n-popover__content").filter(has_text=paths[1]).last).to_be_visible()
        p.wait_for_timeout(250)
        item=report[layout]=rows.first.evaluate(probe)
        print(layout,item,flush=True)
        (c.out/"hit.json").write_text(json.dumps(report,indent=2),encoding="utf8")
        p.screenshot(path=str(c.out/(layout+".png")))
        if before:
            p.mouse.move(2,2)
            rows.first.press("Enter")
        else:
            assert item["center"] and all(item[key]=="none" for key in ("body","content","arrow")),item
            p.mouse.click(item["x"],item["y"])
        expect(rows.first).to_have_attribute("aria-expanded","true")
        expect(git.locator(".gp-diff")).to_contain_text("selected")
        expect(rows.first).to_be_focused()
        p.mouse.move(2,2)
        p.keyboard.press("Enter")
        expect(rows.first).to_have_attribute("aria-expanded","false")
        expect(rows.first).to_be_focused()
        print(layout,"keyboard only" if before else "center and keyboard",flush=True)
    assert all(method=="GET" for method,_,_ in c.requests)
