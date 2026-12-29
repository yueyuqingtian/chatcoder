"""仅合成房间。验证晚到的偏好、已失效的上次选择、入口空态，不连接真实账户。"""
import json,runpy
from pathlib import Path
from argparse import ArgumentParser
from playwright.sync_api import sync_playwright

room=runpy.run_path(str(Path(__file__).with_name("room.browser.py")))
open_room,enter=room["open_room"],room["enter"]


def preferences(b,dist,out,manual):
    page,errors,calls=open_room(b,dist,[],False,640,660,sync_mode=False)
    page.locator('button[aria-haspopup="menu"]').filter(has_text="常规").first.wait_for()
    page.wait_for_timeout(400)
    # Pause only the GET made when *entering* collaboration, not the initial global settings.
    page.evaluate("""()=>{
      const request=window.fetch; window.pendingSettings=0;
      const gate=new Promise(resolve=>window.finishSettings=resolve);
      window.fetch=async(...args)=>{
        const res=await request(...args);
        const u=new URL(args[0]?.url || args[0],location.href);
        if(u.pathname==='/api/settings/global'&&(!args[1]?.method||args[1].method==='GET')){
          window.pendingSettings++;
          await gate;
          return new Response(JSON.stringify({collab_default_mode:'orchestrated'}),
            {status:200,headers:{'Content-Type':'application/json'}});
        }
        return res;
      };
    }""")
    enter(page)
    launch=page.locator(".co-launch")
    button=lambda text:launch.get_by_role("button",name=text,exact=True)
    launch.get_by_text("建议组合，可调整",exact=True).wait_for()
    page.wait_for_function("window.pendingSettings > 0")
    assert button("顺序接力").get_attribute("aria-pressed")=="true"
    assert launch.locator(".co-order-pill").count()==2
    if manual:
        button("并行对照").click()
        button("成员与模型").click()
        launch.get_by_role("checkbox",name="选择 Codex",exact=True).click()
        button("收起成员设置").click()
    page.evaluate("window.finishSettings()")
    if not manual:button("创建编排会话").wait_for()
    page.wait_for_timeout(450)
    mode="并行对照" if manual else "规划编排"
    assert button(mode).get_attribute("aria-pressed")=="true"
    assert launch.locator(".co-order-pill").count()==(2 if manual else 3)
    if manual:assert "Codex" not in launch.locator(".co-order").inner_text()
    assert not errors and not any(x["method"]!="GET" for x in calls),errors
    page.screenshot(path=str(out/("manual.png" if manual else "saved.png")))
    page.close()


def stale(b,dist,out,expired):
    page,errors,calls=open_room(b,dist,[],True,640,660,sync_mode=False)
    lineup=[dict(agent="codex",model="retired",effort="high")]
    if not expired:lineup.append(dict(agent="antigravity",model="antigravity-sample",effort="low"))
    page.evaluate("v=>localStorage.setItem('cc.collaboration.defaults',JSON.stringify(v))",lineup)
    enter(page)
    launch=page.locator(".co-launch")
    button=lambda text:launch.get_by_role("button",name=text,exact=True)
    launch.get_by_text("Codex 的原模型不可用",exact=False).wait_for()
    assert launch.locator(".co-submit .btn-primary").is_disabled()
    page.screenshot(path=str(out/("no-model.png" if expired else "partial.png")))
    if expired:
        launch.get_by_role("checkbox",name="选择 Codex",exact=True).click()
        assert launch.get_by_role("checkbox",name="选择 Antigravity",exact=True).is_visible()
        launch.get_by_role("checkbox",name="选择 Antigravity",exact=True).click()
        assert launch.locator(".co-order-pill").count()==2
        button("收起成员设置").click()
        assert button("创建接力会话").is_enabled()
    else:
        button("仅保留可用成员").click()
        assert "Antigravity" in launch.locator(".co-order").inner_text()
        assert button("创建单人会话").is_enabled()
    assert not errors and not any(x["method"]!="GET" for x in calls),errors
    page.close()


def run(dist,out):
    out.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        for flag in (False,True):
            preferences(b,dist,out,flag)
            stale(b,dist,out,flag)
        page,errors,calls=open_room(b,dist,[],True,640,660,workspace=False)
        launch=page.locator(".co-launch")
        launch.get_by_text("建议组合，可调整",exact=True).wait_for()
        assert launch.locator(".co-submit .btn-primary").inner_text().strip()=="新建项目"
        assert not errors and not any(x["method"]!="GET" for x in calls),errors
        page.screenshot(path=str(out/"no-project.png"))
        page.close()
        b.close()
    print("5/5: late mode, manual team, stale models, first member, no project.")


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    a=p.parse_args()
    run(a.dist,a.out)
