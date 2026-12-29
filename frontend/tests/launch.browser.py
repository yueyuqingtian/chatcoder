"""项目选择和同帧重复创建：只创建一次。运行受控 Vue 与 ?legacy 同一套离线接口。"""
from argparse import ArgumentParser
from pathlib import Path
import json,runpy
from playwright.sync_api import sync_playwright,expect

room=runpy.run_path(str(Path(__file__).with_name("design")/"room.browser.py"))
def run(browser,dist,legacy):
    page,errors,calls=room["open_room"](browser,dist,[],True,640,660,legacy=legacy)
    root=page.locator(".co-launch")
    root.get_by_text("建议组合，可调整",exact=True).wait_for()
    title=root.get_by_label("会话名称",exact=True)
    title.fill("手动核对")
    title.evaluate("(el)=>el.setSelectionRange(1,3)")
    page.set_viewport_size({"width":1280,"height":900})
    page.wait_for_timeout(260)
    assert title.evaluate("el=>el===document.activeElement&&el.selectionStart===1&&el.selectionEnd===3")
    page.set_viewport_size({"width":640,"height":660})
    if not legacy:
        for key in ["launch","submit","team-controls"]:
            root.locator('[data-room-widget="'+key+'"]').wait_for()
        root.locator(".co-fields .n-select").click()
        page.locator(".n-base-select-option").filter(has_text="纸舟阅读器").first.click()
        expect(root.locator(".co-fields .n-select")).to_contain_text("纸舟阅读器")
    root.get_by_role("button",name="并行对照",exact=True).click()
    assert root.locator(".co-order-pill").count()==3
    for node in [".co-launch",".co-fields",".co-launch-tools",".co-order",".co-submit"]:
        assert page.locator(node).first.evaluate("el=>el.scrollWidth<=el.clientWidth+1"),node
    page.evaluate("""()=>{
      const fetch=window.fetch;
      const wait=new Promise(resolve=>window.completePost=resolve);
      window.fetch=async(...args)=>{
        const res=await fetch(...args);
        if(args[1]?.method==='POST'&&new URL(args[0],location.href).pathname==='/api/collaboration/rooms')await wait;
        return res;
      }
    }""")
    submit=root.get_by_role("button",name="创建并行会话",exact=True)
    submit.evaluate("el=>{el.click();el.click();el.click()}")
    expect(submit).to_be_disabled()
    title.fill("保留第二个名称")
    page.evaluate("window.completePost()")
    panel=page.locator(".co-create-review")
    panel.wait_for()
    assert not page.locator(".co-head-members").count()
    expect(submit).to_be_disabled()
    if not legacy:
        assert panel.get_attribute("data-room-widget")=="receipt"
    panel.get_by_role("button",name="核对会话列表").click()
    panel.get_by_role("button",name="保留表单，另建会话").click()
    expect(submit).to_be_enabled()
    expect(title).to_have_value("保留第二个名称")
    writes=[entry for entry in calls if entry["method"]!="GET"]
    assert len(writes)==1,writes
    record=writes[0]["body"]
    assert record["title"]=="手动核对" and len(record["members"])==3
    if not legacy:assert record["project"]==20
    assert not errors,errors
    page.close()
    return dict(legacy=legacy,posts=1,project=record["project"],members=3,errors=errors)
if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        result=[run(browser,args.dist,legacy) for legacy in [False,True]]
        browser.close()
        print(result,flush=True)
        (args.out/"launch.json").write_text(json.dumps(result,indent=2),encoding="utf8")
