"""丢创建回执、空列表、读取延迟和修改在途表单，只允许一条合成 POST。"""
from argparse import ArgumentParser
from pathlib import Path
import runpy
from playwright.sync_api import sync_playwright

fixture=runpy.run_path(str(Path(__file__).with_name("room.browser.py")))


def sample(browser,dist,out,delivery):
    page,errors,calls=fixture["open_room"](browser,dist,[],delivery in ("lost","stale"),640,660,delivery=delivery)
    root=page.locator(".co-launch")
    root.get_by_text("建议组合，可调整",exact=True).wait_for()
    title=root.get_by_label("会话名称",exact=True)
    title.fill("核对书签")
    submit=root.get_by_role("button",name="创建接力会话",exact=True)
    if delivery=="changed":
        page.evaluate("""()=>{
          const fetch=window.fetch;
          const wait=new Promise(resolve=>window.deliverRoom=resolve);
          window.fetch=async(...args)=>{
            const res=await fetch(...args);
            if(args[1]?.method==='POST' && new URL(args[0],location.href).pathname==='/api/collaboration/rooms')await wait;
            return res;
          }
        }""")
    submit.click()
    if delivery=="changed":
        title.fill("第二项：检查字号变化")
        page.evaluate("window.deliverRoom()")
    panel=page.locator(".co-create-review")
    panel.wait_for()
    assert submit.is_disabled() and not page.locator(".co-head-members").count()
    assert ("会话已创建" if delivery in ("changed","stale") else "未收到明确的创建结果") in panel.inner_text()
    panel.get_by_role("button",name="核对会话列表",exact=True).click()
    if delivery=="before":
        panel.get_by_text("列表暂未显示相应会话",exact=False).wait_for()
        assert submit.is_disabled()
        panel.get_by_role("button",name="已核对，返回表单").click()
        assert title.input_value()=="核对书签" and submit.is_enabled()
    else:
        found=panel.get_by_role("button",name="打开 核对书签",exact=True)
        found.wait_for()
        if delivery=="lost":
            panel.get_by_text("与本次配置相符",exact=True).wait_for()
        assert submit.is_disabled()
        if delivery=="changed":
            assert title.input_value()=="第二项：检查字号变化"
            panel.get_by_role("button",name="保留表单，另建会话").click()
            assert submit.is_enabled()
        else:
            page.screenshot(path=str(out/(delivery+".png")))
            found.click()
            page.locator(".co-head-members").wait_for()
    actions=[r for r in calls if r["method"]!="GET"]
    assert len(actions)==1 and actions[0]["body"]["title"]=="核对书签"
    assert not errors,errors
    print(delivery,"POST",len(actions),flush=True)
    page.close()


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    a=parser.parse_args()
    a.out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for delivery in ("lost","before","stale","changed"):
            sample(browser,a.dist,a.out,delivery)
        browser.close()
