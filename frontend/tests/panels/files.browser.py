"""测真实构建产物中的 Vue 文件树；12,000 条记录均为内存路径，不访问用户文件。"""
import re, sys
from playwright.sync_api import expect
from panel_fixture import open_panel, root, button

rows=[{"name":f"草稿{i:05}.md","path":root+f"/草稿{i:05}.md","type":"file"} for i in range(12000)]
def api(method,path,args,req):
    if method!="GET":
        return None
    if path in ("/api/preview/children","/api/projects/1/tree"):
        return {"path":root,"children":rows}
    if path=="/api/projects/1/files/search":
        return ["草稿11999.md"]
    if path in ("/api/preview/stat","/api/preview/resource","/api/preview/text"):
        return {"name":"草稿11999.md","path":root+"/草稿11999.md","kind":"text","exists":True,
                "is_dir":False,"content":"# 合成文档\n\n预览内容。","size":24,"truncated":False}

ordinary = "--ordinary" in sys.argv
if ordinary:
    sys.argv.remove("--ordinary")

with open_panel("files",api,ordinary=ordinary) as cfg:
    page,panel=cfg.page,cfg.panel
    tree=panel.get_by_role("tree",name="项目文件")
    mounted=tree.locator(".wb-file-rows .ft-row")
    expect(tree.get_by_text("草稿00000.md",exact=True)).to_be_visible()
    initial=mounted.count()
    assert 5<initial<100,initial
    tree.press("End")
    tail=tree.get_by_text("草稿11999.md",exact=True)
    expect(tail).to_be_in_viewport()
    assert mounted.count()<100
    expect(tree).to_have_attribute("aria-activedescendant",re.compile(".+"))
    assert tree.evaluate("el=>!!document.getElementById(el.getAttribute('aria-activedescendant'))")
    panel.screenshot(path=str(cfg.out/"window.png"))
    tree.press("F2")
    rename=tree.get_by_label("新名称")
    expect(rename).to_have_value("草稿11999.md")
    rename.fill("试验版.md")
    rename.dispatch_event("keydown",{"key":"Enter","isComposing":True})
    expect(rename).to_have_value("试验版.md")
    rename.press("Escape")
    expect(rename).to_have_count(0)
    tree.press("Home")
    expect(tree.get_by_text("草稿00000.md",exact=True)).to_be_in_viewport()
    print("window and keyboard: 12000 records,",initial,"rows, End/Home, active descendant and rename IME",flush=True)
    button(panel,"新建文件").click()
    dialog=page.locator(".wb-file-modal")
    name=dialog.get_by_label("名称",exact=True)
    expect(button(dialog,"确认")).to_be_disabled()
    name.fill("设计/三月.md")
    name.dispatch_event("keydown",{"key":"Enter","isComposing":True})
    expect(button(dialog,"确认")).to_be_enabled()
    button(dialog,"取消").click()
    expect(dialog).to_have_count(0)
    find=panel.get_by_label("搜索文件",exact=True)
    find.fill("11999")
    expect(tree.locator("mark.ft-mark")).to_have_text("11999")
    expect(tail).to_be_visible()
    find.press("Escape")
    expect(find).to_have_value("")
    button(panel,"搜索范围").click()
    page.get_by_text("全库按内容搜索",exact=True).click()
    panel.get_by_label("扩展名过滤").fill("md")
    expect(panel.get_by_label("扩展名过滤")).to_have_value("md")
    find.fill("预览")
    expect(tail).to_be_visible()
    query=[q for _,p,q in cfg.requests if p.endswith("/files/search")][-1]
    assert (query["mode"],query["q"],query["extension"])==("content","预览","md"),query
    tail.click()
    expect(panel.locator(".wb-file-preview .ft-ph-name")).to_have_text("草稿11999.md")
    panel.screenshot(path=str(cfg.out/"preview.png"))
    assert all(m=="GET" for m,_,_ in cfg.requests)
    print("create cancel, filter, scope, content and extension, preview: passed",flush=True)
