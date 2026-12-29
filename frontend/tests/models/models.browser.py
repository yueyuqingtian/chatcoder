"""模型页端到端回归。只允许本包静态资源及合成内存数据，绝不接触真实服务。"""
from argparse import ArgumentParser
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from fixture import Catalog


def button(view, name):
    return view.get_by_role("button", name=name, exact=True)


def geometry(page, out):
    root = page.locator(".wb-models")
    for w,h in ((1380,900),(860,780),(718,760),(640,660)):
        for dark in (False, True):
            page.set_viewport_size({"width":w,"height":h})
            page.emulate_media(color_scheme="dark" if dark else "light",
                               reduced_motion="reduce" if dark else "no-preference")
            page.evaluate("""dark=>{
              document.documentElement.dataset.theme=dark?"dark":"light";
              document.documentElement.style.setProperty("--ui-font-size",dark?"18px":"14px")
            }""",dark)
            page.mouse.move(0,0)
            page.wait_for_timeout(1350)  # 全局主题与标题图标过渡结束后再截图
            name = ("dark-" if dark else "light-")+str(w)
            page.screenshot(path=str(out/(name+".png")))
            result = root.evaluate("""e=>[e,...e.querySelectorAll(
              ".wb-suppliers,.wb-model-detail,.wb-model-list,.wb-model-item,.wb-model-head,.models-section,.wb-supplier-label"
              )].filter(el=>el.clientWidth>0&&el.scrollWidth>el.clientWidth+2)
              .map(el=>[el.className,el.clientWidth,el.scrollWidth])""")
            assert not result,(name,result[:5])
            assert root.evaluate("e=>e.offsetHeight>200&&e.getBoundingClientRect().bottom<=innerHeight+2")
    page.set_viewport_size({"width":1380,"height":900})
    page.emulate_media(color_scheme="light",reduced_motion="no-preference")
    page.evaluate("""()=>{document.documentElement.dataset.theme="light";
                       document.documentElement.style.removeProperty("--ui-font-size")}""")
    page.wait_for_timeout(350)
    print("8 geometries passed", flush=True)


def controls(page, db, out, native=False):
    root=page.locator(".wb-models")
    dialog=page.locator(".wb-model-dialog")
    detail=page.locator(".wb-model-detail")
    provider=lambda n:root.locator('[data-provider="'+str(n)+'"]')
    item=lambda n:root.locator('[data-model="'+str(n)+'"]')
    hit=lambda name:button(root,name).click()
    search=root.get_by_label("筛选模型",exact=True)
    first=item(1)
    assert not db.writes
    hit("重命名")
    edit=root.get_by_label("供应商名称",exact=True)
    edit.fill("取消这次修改")
    edit.press("Escape")
    edit.wait_for(state="hidden")
    assert not db.writes
    hit("重命名")
    edit.fill("青屿新名称")
    edit.evaluate("""el=>el.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",isComposing:true,bubbles:true}))""")
    assert edit.is_visible() and not db.writes
    edit.press("Enter")
    expect(provider(1)).to_contain_text("青屿新名称")
    assert db.writes[-1]==("PATCH","/api/providers/1",{"name":"青屿新名称"})
    grip=provider(1).locator("[data-handle]")
    grip.press("ArrowDown")
    expect(root.locator("[data-provider]").first).to_have_attribute("data-provider","2")
    expect(root.get_by_role("status").first).to_contain_text("已移动")
    grip.press("Escape")
    expect(root.locator("[data-provider]").first).to_have_attribute("data-provider","1")
    assert db.writes[-1][2]["ids"]==[1,2,3]
    db.fail=("POST","/api/providers/reorder")
    a=grip.bounding_box()
    b=provider(2).bounding_box()
    page.mouse.move(a["x"]+10,a["y"]+15)
    page.mouse.down()
    page.mouse.move(a["x"]+10,b["y"]+b["height"]-3,steps=8)
    page.mouse.up()
    expect(root.get_by_role("status").first).to_contain_text("已还原")
    expect(root.locator("[data-provider]").first).to_have_attribute("data-provider","1")
    print("IME, Esc, keyboard sorting and pointer rollback passed",flush=True)

    db.hold=("GET","/api/providers/2/models")
    provider(2).locator("button").first.click()
    root.get_by_text("正在加载供应商配置…",exact=True).wait_for()
    assert root.locator("[data-model]").count()==0
    provider(3).locator("button").first.click()
    root.get_by_text("暂无模型。",exact=False).wait_for()
    assert db.pending is not None
    db.pending.fulfill(json=db.rows[2])
    db.pending=None
    expect(root.locator("[data-model]")).to_have_count(0)
    db.fail=("GET","/api/providers/2/models")
    provider(2).locator("button").first.click()
    root.get_by_text("模型列表加载失败。",exact=False).wait_for()
    hit("重试")
    item(2101).wait_for()
    provider(1).locator("button").first.click()
    first.wait_for()
    assert detail.evaluate("e=>e.scrollTop")==0
    db.fail=("PATCH","/api/models/1")
    switch=first.locator(".n-switch")
    switch.click()
    expect(switch).to_have_attribute("aria-checked","true")
    switch.click()
    expect(switch).to_have_attribute("aria-checked","false")
    print("stale selection, recovery and switch rollback passed",flush=True)

    hit("管理模型")
    search.fill("文稿助手-00")
    hit("批量管理")
    first.locator(".n-checkbox").click()
    item(5).locator(".wb-model-name").click(modifiers=["Shift"])
    button(root,"批量配置（4）").wait_for()
    page.screenshot(path=str(out/"selection.png"))
    hit("批量配置（4）")
    dialog.wait_for()
    button(dialog,"全部启用").click()
    button(dialog,"全部清空").click()
    ctx=dialog.get_by_label("批量设置上下文窗口",exact=True)
    ctx.fill("3.2")
    assert button(dialog,"应用配置").is_disabled()
    button(dialog,"512K").click()
    page.screenshot(path=str(out/"batch.png"))
    button(dialog,"应用配置").click()
    dialog.wait_for(state="detached")
    assert db.writes[-1]==("PATCH","/api/providers/1/models/batch",
        {"model_ids":[1,3,4,5],"context_window":512000,"is_active":True,"reasoning_efforts":[]}),db.writes[-1]
    search.fill("文稿助手-0")
    root.locator(".wb-batch-tools .n-checkbox").click()
    button(root,"批量配置（998）").wait_for()
    hit("更多批量操作")
    page.get_by_text("清空已选",exact=True).click()
    hit("退出批量")
    search.fill("")
    assert root.locator("[data-model]").count()==24
    print("bounded model list, filtered all, Shift range and batch patch passed",flush=True)

    first.get_by_text("编辑",exact=True).click()
    dialog.wait_for()
    dialog.get_by_label("模型名称 / ID",exact=True).fill("改名后的模型")
    dialog.get_by_label("上下文窗口",exact=True).fill("0")
    assert button(dialog,"保存").is_disabled()
    dialog.get_by_label("上下文窗口",exact=True).fill("500000")
    button(dialog,"保存").click()
    dialog.wait_for(state="detached")
    assert "base_url" not in db.writes[-1][2]
    expect(first).to_contain_text("改名后的模型")
    hit("添加模型")
    dialog.get_by_label("模型名称 / ID",exact=True).fill("新模型-中文")
    button(dialog,"创建").click()
    dialog.wait_for(state="detached")
    assert db.writes[-1][2]["provider_id"]==1
    search.fill("新模型-中文")
    item(9001).get_by_text("删除",exact=True).click()
    button(page,"取消").click()
    item(9001).wait_for()
    item(9001).get_by_text("删除",exact=True).click()
    button(page,"确认").click()
    item(9001).wait_for(state="detached")
    search.fill("")
    hit("扫描模型")
    dialog.locator(".wb-scan-row").nth(1).locator(".n-checkbox").first.click()
    dialog.get_by_label("上下文 改名后的模型").fill("invalid")
    page.screenshot(path=str(out/"scan.png"))
    button(dialog,"保存（启用 2 个）").click()
    dialog.wait_for(state="detached")
    scan=db.writes[-1][2]["models"]
    assert len(scan)==2 and "context_window" not in scan[0] and scan[1]["is_multimodal"]
    assert scan[1]["context_window"]==256000
    print("edit/create/delete and scan merge passed",flush=True)
    hit("批量管理")
    first.locator(".n-checkbox").click()
    hit("更多批量操作")
    page.get_by_text("删除所选（1）",exact=True).click()
    button(page,"确认").click()
    first.wait_for(state="detached")
    assert db.writes[-1]==("POST","/api/providers/1/models/batch-delete",{"model_ids":[1]})
    hit("退出批量")
    button(page,"添加供应商").click()
    form=page.locator(".n-modal .desk-form" if native else ".settings-modal-form")
    form.get_by_label("供应商名称",exact=True).fill("临时测试供应商")
    form.locator(".n-base-selection").click()
    page.locator(".n-base-select-option").first.wait_for()
    page.keyboard.press("Escape")
    page.locator(".n-base-select-option").first.wait_for(state="hidden")
    form.locator(".n-base-selection").click()
    page.locator(".n-base-select-option").filter(has_text="anthropic").click()
    expect(form.locator(".n-base-selection")).to_contain_text("anthropic")
    if native:
        form.get_by_label("API 地址",exact=True).fill("https://sample.invalid/v1")
        button(form,"保存").click()
    else:
        form.get_by_placeholder("https://.../v1",exact=True).fill("https://sample.invalid/v1")
        button(page,"创建").click()
    provider(10).locator("button").first.click()
    hit("删除供应商")
    button(page,"确认").click()
    provider(10).wait_for(state="detached")
    print("batch deletion, supplier form and confirmation passed",flush=True)


def run(dist,out,skip_geometry,native=False):
    out.mkdir(parents=True,exist_ok=True)
    db=Catalog(dist)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1380,"height":900},service_workers="block")
        db.install(page)
        try:
            page.goto("http://local.ui/index.html",timeout=90000)
            if native:
                page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
                page.locator('.wb-settings button[data-page="models"]').click()
            else:
                button(page,"连接模型").click()
            root=page.locator(".wb-models")
            root.locator("[data-model]").first.wait_for(timeout=24000)
            root.locator(".credentials" if native else ".models-sec-conn").wait_for()
            assert root.locator("[data-model]").count()==24
            if not skip_geometry:
                geometry(page,out)
            controls(page,db,out,native)
            db.providers.clear()
            button(page,"刷新").first.click()
            root.get_by_text("还没有模型供应商",exact=True).wait_for()
            if native:
                assert not db.errors and not db.blocked,(db.errors,db.blocked)
                print("独立工作台模型管理通过，合成写入",len(db.writes),flush=True)
                return
            page.goto("http://local.ui/index.html?legacy=1",timeout=90000)
            page.locator(".app-shell").wait_for()
            page.evaluate("""()=>window.dispatchEvent(new CustomEvent("chatcoder:open-settings-tab",
                          {detail:{tab:"models"}}))""")
            page.locator(".models-page").wait_for()
            assert not page.locator(".wb-models").count()
            assert not db.errors and not db.blocked,(db.errors,db.blocked)
            print("empty and legacy passed; errors=0, unexpected requests=0; synthetic writes:",len(db.writes),flush=True)
        except Exception:
            print("errors:",db.errors[:2],"blocked:",db.blocked[:4],"last writes:",db.writes[-1:],
                  "recent reads:",db.reads[-6:],flush=True)
            page.screenshot(path=str(out/"failure.png"))
            raise
        finally:
            browser.close()


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--skip-geometry",action="store_true")
    parser.add_argument("--native",action="store_true")
    args=parser.parse_args()
    run(args.dist,args.out,args.skip_geometry,args.native)
