"""协作工作台的文件入口。只用模拟房间和合成路径，不打开系统文件、服务或项目。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qsl,urlsplit
from playwright.sync_api import sync_playwright,expect
import json,re,runpy

if not __debug__:raise SystemExit("不得关闭断言")
BASE=Path(__file__).resolve().parent
room=runpy.run_path(str(BASE.parent/"design/room.browser.py"))
common=runpy.run_path(str(BASE/"ordinary-gate.py"))
root=room["projects"][0]["path"]
filename="position.ts"
leaf="src/reader/"+filename
source="".join(f"const chapter{i:04d} = {i};\n" for i in range(1,901))
entries={"src":{"reader":{filename:None,"other.ts":None}},"readme.txt":None}


def tree(folder,items):
    return [dict(name=k,path=folder+"/"+k,type="dir" if v is not None else "file",
                 children=tree(folder+"/"+k,v) if v is not None else None) for k,v in items.items()]


def run(browser,args,legacy):
    dist,out=args.dist,args.out
    room_id=73
    record=room["sample_room"]()
    p,errors,calls=room["open_room"](browser,dist,[record],False,1390,900,legacy=legacy)
    p.set_default_timeout(10000)
    key="legacy" if legacy else "current"
    vue=not legacy and not args.before
    reads=[]
    result=dict(legacy=legacy,vue=vue,reads=reads,states={},errors=errors)
    def serve(route):
        url=urlsplit(route.request.url)
        query=dict(parse_qsl(url.query,keep_blank_values=True))
        name=url.path.split("/")[-1]
        path=query.get("path","")
        if url.hostname!="local.ui" or route.request.method!="GET" or query.get("source")!="collaboration" or (
                query.get("room_id")!=str(room_id) or query.get("project_id")!="19" or query.get("session_id")):
            errors.append("unexpected source");return route.abort()
        reads.append(dict(name=name,path=path))
        if name=="children" and path in ("",root,root+"/src",root+"/src/reader"):
            nodes=entries
            for part in path.removeprefix(root).strip("/").split("/"):
                if part:nodes=nodes[part]
            return route.fulfill(json=dict(path=path or root,children=tree(path or root,nodes)))
        if name in ("resource","stat","text") and path in (leaf,root+"/"+leaf):
            return route.fulfill(json=dict(name=filename,path=path,kind="text",exists=True,is_dir=False,
                language="typescript",content=source,size=len(source),truncated=False))
        errors.append("unexpected read "+name+" "+path)
        return route.abort()
    p.route(re.compile(r"^https?://local\.ui/api/preview/"),serve)
    def check(state,wide=False,open_file=False):
        p.mouse.move(0,0)
        p.wait_for_timeout(420)
        root_view=p.locator(".co-file-dialog:visible" if wide else ".co-wb-files:visible")
        root_view.wait_for()
        if open_file:
            expect(root_view.locator(".ft-ph-name")).to_have_text(filename)
            expect(root_view.locator(".view-lines").first).to_contain_text("chapter",timeout=22000)
        values=result["states"][state]=root_view.evaluate("""host=>{
            const h=host.querySelector(".ft-panel"), editor=h.querySelector(".monaco-editor");
            const title=h.querySelector(".ft-ph-name")?.innerText;
            const pos=editor?.getBoundingClientRect();
            const first=editor&&[...editor.querySelectorAll(".view-line")].find(e=>e.getBoundingClientRect().bottom>pos.top);
            return {width:innerWidth,title,overflow:document.documentElement.scrollWidth-innerWidth,
                bounds:Math.round(h.getBoundingClientRect().width),vue:!!h.querySelector(".wb-file-content"),
                rows:!!h.querySelector(".wb-file-rows"),preview:!!h.querySelector(".wb-file-preview"),
                editor:Math.round(pos?.width||0),line:first?.innerText.match(/chapter(\\d+)/)?.[1]};
        }""")
        p.screenshot(path=str(out/f"{key}-{state}.png"))
        print(key,state,values,flush=True)
        assert values["vue"]==vue and values["overflow"]<=1 and values["bounds"]>165
        if open_file:assert values["title"]==filename and values["preview"]==vue and values["editor"]>=100
        else:assert values["rows"]==vue
    try:
        p.locator(".co-head-title").first.wait_for(timeout=25000)
        wb=p.locator(".co-wb:visible")
        if not wb.count():p.get_by_role("button",name="展开右侧工作台").click()
        wb.wait_for()
        tab=lambda name:wb.get_by_role("tab",name=name,exact=True)
        tab("文件").click()
        nav=wb.get_by_role("tree",name="项目文件")
        nav.wait_for()
        def expand():
            for name in ("src","reader"):
                node=nav.locator("[role=treeitem]").filter(has=p.get_by_text(name,exact=True)).first
                if node.get_attribute("aria-expanded")!="true":
                    node.locator(".ft-chev").click()
                    expect(node).to_have_attribute("aria-expanded","true")
            nav.get_by_text(filename,exact=True).wait_for()
        expand()
        check("tree")
        nav.get_by_text(filename,exact=True).click()
        check("preview",open_file=True)
        if args.scroll:
            box=wb.locator(".monaco-editor").first.bounding_box()
            p.mouse.click(box["x"]+box["width"]*.4,box["y"]+box["height"]*.5)
            for _ in range(5):p.keyboard.press("PageDown")
            p.wait_for_timeout(500)
            check("scroll",open_file=True)
            assert int(result["states"]["scroll"]["line"])>30
        tab("记录").click()
        tab("文件").click()
        check("back",open_file=True)
        wb.get_by_role("button",name="放大文件工作台").click()
        check("wide",True,True)
        p.set_viewport_size({"width":390,"height":760})
        check("narrow",True,True)
        p.set_viewport_size({"width":1390,"height":900})
        check("restored",True,True)
        p.keyboard.press("Escape")
        p.locator(".co-file-dialog").wait_for(state="hidden")
        check("exit",open_file=True)
        if args.scroll:
            pos={key:int(row.get("line") or -1) for key,row in result["states"].items() if key not in ("tree","preview")}
            assert max(pos.values())-min(pos.values())<=1,pos
            wb.get_by_role("button",name="返回文件列表",exact=True).click()
            expand()
            nav.get_by_text(filename,exact=True).click()
            check("reopen",open_file=True)
            assert int(result["states"]["reopen"]["line"])==1,"新选择意外沿用了旧位置"
        if args.reverse:
            # 从小窗的浮层重新变宽时，右停靠列不能和浮层同时加载同一个文件。
            p.set_viewport_size({"width":390,"height":760})
            wb.wait_for(state="hidden")
            p.get_by_role("button",name="展开右侧工作台").click()
            detail=p.locator(".co-dialog-wb .ft-panel")
            expect(detail).to_have_count(1)
            check("drawer",open_file=True)
            start=len(reads)
            p.set_viewport_size({"width":1390,"height":900})
            check("drawerRestored",open_file=True)
            expect(detail).to_have_count(1)
            expect(p.locator(".ft-panel")).to_have_count(1)
            assert not [v for v in reads[start:] if v["name"]=="resource"],"恢复宽度不应重复读取当前文件"
            p.keyboard.press("Escape")
            detail.wait_for(state="detached")
            check("redock",open_file=True)
            expect(p.locator(".ft-panel")).to_have_count(1)
        assert not errors and all(v["method"]=="GET" for v in calls)
        assert any(v["name"]=="resource" for v in reads)
        return result
    except Exception:
        p.screenshot(path=str(out/f"{key}-failure.png"))
        print("last reads",reads[-5:],"errors",errors[:4],flush=True)
        raise
    finally:
        p.close()


def stamp(dist):
    digest=common["digest"]
    inputs={f.relative_to(BASE.parent).as_posix():digest(f) for f in
            (Path(__file__).resolve(),BASE/"ordinary-gate.py",BASE.parent/"design/room.browser.py",BASE.parent/"workbench.browser.py")}
    return dict(build=common["manifest"](dist),inputs=inputs)


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--before",action="store_true",help="只诊断旧普通包未连接 Vue 的文件树")
    cli.add_argument("--scroll",action="store_true",help="额外验证翻页后跨标签及尺寸的首行不变")
    cli.add_argument("--reverse",action="store_true",help="从小窗进入工作台浮层再变宽，验证单实例和还原停靠")
    opts=cli.parse_args()
    out=opts.out
    assert not out.resolve().is_relative_to(opts.dist.resolve())
    before=stamp(opts.dist)
    out.mkdir(parents=True,exist_ok=False)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        reports=[run(b,opts,legacy) for legacy in (False,True)]
        b.close()
    assert stamp(opts.dist)==before
    evidence={f.name:common["digest"](f) for f in sorted(out.glob("*.png"))}
    assert len(evidence)==(18 if opts.scroll else 14)+(6 if opts.reverse else 0)
    (out/"room-files.json").write_text(json.dumps(dict(**before,before=opts.before,reports=reports,
        images=evidence),ensure_ascii=False,indent=2),encoding="utf8")
