"""纯 Vue 侧线工作台：使用隔离 HTTP 响应，禁止外网、业务写入和真实用户数据。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import expect,sync_playwright
import json,re,runpy

HERE=Path(__file__).resolve().parent
T=runpy.run_path(str(HERE/"native-tools.browser.py"))
bind,digest=T["bind"],T["digest"]
def exercise(p,a,result,width,guest):
    p.set_default_timeout(7500)
    T["install"](p,a,result)
    steps=result.setdefault("events",{}).setdefault(str(width),[])
    def snap(key):
        p.wait_for_timeout(220)
        p.screenshot(path=str(a.out/(str(width)+"-"+key+".png")))
        steps.append(key)
        print(width,key,flush=True)
    def row(sid):
        return dict(id=sid,title="校对任务 "+str(sid),project_id=1,side_parent_id=1,status="active",model_id=None)
    children=[row(5),row(6)]
    sent=[];deleted=[]
    def respond(method,path,q,data):
        if path=="/sessions/1/side-sessions":
            if method=="GET":return children
            if method=="POST":
                children.append(row(7));return children[-1]
        if method=="DELETE" and path=="/sessions/7" and q.get("permanent")==["true"]:
            deleted.append(7);children.pop()
            return dict(ok=True)
        if method=="POST" and path=="/turns":
            assert data["session_id"]==6,data
            sent.append(data)
            return dict(id=7+len(sent),session_id=6,status="completed",summary="已整理",user_message_id=None)
        if method=="GET" and path.startswith("/turns/sessions/"):
            session=int(path.split("/")[3])
            if path.endswith("/messages/page"):
                def msg(i,text,user=False):
                    return dict(id=i,session_id=session,turn_id=7,thread_id=None,sender_type="user" if user else "agent",
                        sender_id=None,msg_type="text",content=dict(text=text))
                extra=[msg(45,"不得引用")|dict(thread_id=53),msg(46,"内部")|dict(content=dict(text="隐藏草稿",thinking=True))]
                items=[msg(41,"核实估算 "+str(session),True),msg(42,"结论 "+str(session)),*extra]
                if session==6:
                    for i,entry in enumerate(sent):items+=[msg(80+i*2,entry["content"],True),msg(81+i*2,"已核对 "+str(i))]
                return dict(items=items,context=[],has_before=False,has_after=False,revision=1,boundary_turn_ids=[])
            return T["content"](path,q)

    def handle(r):
        u=urlsplit(r.request.url)
        headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
            "access-control-allow-methods":"GET,POST,OPTIONS,DELETE"}
        method=r.request.method
        if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        try:
            payload=respond(method,u.path[4:],parse_qs(u.query),r.request.post_data_json)
            if payload is not None:return r.fulfill(json=payload,headers=headers)
        except Exception as ex:result["errors"].append(repr(ex))
        result["blocked"].append([method,u.path])
        r.abort()
    p.route(re.compile("^http://127[.]0[.]0[.]1:19991/api/(?:turns(?:$|/sessions/)|sessions/(?:1/side-sessions|7))"),handle)
    p.goto("http://local.ui/index.html",timeout=60000)
    p.locator('[data-session-id="1"] .desk-open').click()
    p.locator(".wc-slot-panel button").click()
    p.locator('.rp-launch [data-panel-key="side"]').press("Enter")
    root=p.locator(".ni-frame:not([hidden])")
    expect(root).to_have_count(1)
    p.set_viewport_size(dict(width=width,height=805 if width>720 else 680))
    p.wait_for_timeout(320)

    side=root.locator(".ni-side")
    expect(side).to_contain_text("校对任务 5")
    field=side.get_by_role("textbox",name="侧边消息")
    primary=p.locator(".native-composer .composer-input")
    field.fill("待进一步确认")
    tab=side.get_by_role("tab",name="侧边 1")
    tab.press("ArrowRight")
    expect(field).to_have_value("")
    expect(side).to_contain_text("校对任务 6")
    def btn(name):return side.get_by_role("button",name=name,exact=True)
    btn("引用主对话上下文").click()
    opt=side.get_by_role("checkbox",name=re.compile("核实估算 1"))
    expect(opt).to_be_visible()
    expect(opt).to_have_attribute("aria-label","引用第 1 轮")
    geometry=side.locator(".wb-side-picker").evaluate("""el=>{
        const s=getComputedStyle(el),b=el.getBoundingClientRect(),parent=el.closest('.ni-side').getBoundingClientRect();
        return {dx:b.x-parent.left,right:parent.right-b.right,overflow:el.scrollWidth-el.clientWidth,
            color:s.backgroundColor,transform:s.transform};
    }""")
    steps.append(geometry)
    assert min(geometry["dx"],geometry["right"])>=0 and geometry["overflow"]<2,geometry
    assert geometry["color"] not in ("rgba(0, 0, 0, 0)","transparent"),geometry
    opt.click()
    snap("picker")
    btn("引用到提问").press("Enter")
    expect(field).to_be_focused()
    field.fill("核实这条")
    snap("ready")
    field.press("Enter")
    expect(field).to_have_value("")
    expect(side).to_contain_text("已核对 0")
    assert len(sent)==1 and "结论 1" in sent[0]["content"] and "不得引用" not in sent[0]["content"] and "隐藏草稿" not in sent[0]["content"]
    field.fill("下一条");field.press("Enter")
    expect(side).to_contain_text("已核对 1")
    assert len(sent)==2 and sent[-1]["content"]=="下一条"
    tab.press("Enter")
    expect(field).to_have_value("待进一步确认")
    expect(side).to_contain_text("结论 5")
    btn("新建侧边会话").click()
    expect(side).to_contain_text("校对任务 7")
    btn("删除侧边会话").click()
    p.locator(".n-dialog").get_by_role("button",name="取消",exact=True).click()
    expect(p.locator(".n-dialog")).to_have_count(0)
    assert not deleted
    btn("删除侧边会话").click()
    p.locator(".n-dialog").get_by_role("button",name="删除",exact=True).click()
    expect(side).to_contain_text("校对任务 6")
    assert deleted==[7]
    expect(side).to_contain_text("已核对 1")
    snap("actions")
    btn("发回到主对话").click()
    expect(primary).to_have_value("已核对 1")
    expect(primary).to_be_focused()
    assert len(sent)==2
    snap("quote")

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(parents=True,exist_ok=False)
    def signature():
        return dict(build=bind(a.dist),driver=digest(Path(__file__)),fixture=digest(Path(T["__file__"])))
    result=dict(passed=False,errors=[],blocked=[],reads=[],source=signature())
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        try:
            for w in (1390,320):
                p=b.new_page(viewport=dict(width=1460,height=840),service_workers="block",
                    color_scheme="dark" if w==320 else "light",reduced_motion="reduce" if w==320 else "no-preference")
                exercise(p,a,result,w,w==640)
                assert not result["errors"] and not result["blocked"],(result["errors"],result["blocked"])
                print(w,"ok",flush=True)
                p.close()
            assert signature()==result["source"]
            result["passed"]=True
        except Exception:
            if not p.is_closed():p.screenshot(path=str(a.out/"failure.png"))
            raise
        finally:
            b.close()
            result["shots"]={p.name:digest(p) for p in a.out.glob("*.png")}
            (a.out/"result.json").write_text(json.dumps(result,indent=2,ensure_ascii=False)+"\n",encoding="utf8")
