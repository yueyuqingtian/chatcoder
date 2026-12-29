"""纯 Vue 子代理面板：使用隔离 HTTP 响应，禁止外网、业务写入和真实用户数据。"""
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
    stopped=[];notes=[]
    def respond(method,path,q,data):
        if path=="/turns/sessions/1/subagents":
            node=dict(node_id=1,node_key="beta",node_title="核对内容",kind="execute",status="running",
                attempt_no=2,rework_round=0,mode="fresh",verdict="",summary="复查第二轮",
                flow_key="alpha",flow_title="修正",program_id=11,program_title="整理",detail={"verification":["核对表头"]})
            return [dict(agent_id=i,name="校对员 "+str(i),
                status="running" if i==9 and not stopped else "completed",workflow=node if i==9 and not stopped else None,
                message_count=102,files_count=3,token_usage=164,task_title="核对表头",turn_id=7)
                for i in range(9,106)]
        if path=="/turns/sessions/1/messages/page":
            if not q.get("thread_id"):return T["content"](path,q)
            tid=int(q["thread_id"][0])
            def line(i,text):return dict(id=i,session_id=1,turn_id=7,thread_id=tid,sender_type="agent",sender_id=tid,
                msg_type="text",content=dict(text=text))
            if "before_id" in q:
                assert q["before_id"]==["24"]
                return dict(items=[line(12,"早期记录")],context=[],has_before=False,has_after=False)
            return dict(items=[line(24,"查到第 "+str(tid)+" 组"),line(25,"错页")|dict(thread_id=86)],
                context=[line(26,"主会话数据")|dict(thread_id=None)],has_before=True,before_id=24,has_after=False)
        if path=="/turns/sessions/1/subagents/9/cancel" and method=="POST":
            stopped.append(9);return {"result":"cancelled"}
        if path=="/workflows/11/nodes/alpha/beta/note" and method=="POST":
            notes.append(data);return {"ok":True}
        if path=="/workflows/11/nodes/alpha/beta/attempts" and method=="GET":
            return [dict(attempt_no=1,mode="fresh",status="failed",reason="样本不全",started_at=None,ended_at=None)]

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
    p.route(re.compile("^http://127[.]0[.]0[.]1:19991/api/(?:turns/sessions/1/(?:subagents|messages/page)|workflows/)"),handle)
    p.goto("http://local.ui/index.html",timeout=60000)
    p.locator('[data-session-id="1"] .desk-open').click()
    p.locator(".wc-slot-panel button").click()
    p.locator('.rp-launch [data-panel-key="subagent"]').press("Enter")
    root=p.locator(".ni-frame:not([hidden])")
    expect(root).to_have_count(1)
    p.set_viewport_size(dict(width=width,height=805 if width>720 else 680))
    p.wait_for_timeout(320)

    listing=root.locator(".ni-agents")
    expect(listing).to_contain_text("校对员 9")
    assert listing.locator(".ni-agent-open").count()==40
    search=listing.get_by_role("textbox",name="筛选子代理")
    search.fill("校对员 105")
    expect(listing.locator(".ni-agent-open")).to_have_count(1)
    search.fill("")
    listing.locator(".ni-agent-open").first.press("Enter")
    detail=root.locator(".ni-agent-detail")
    expect(detail).to_contain_text("查到第 9 组")
    expect(detail).not_to_contain_text("主会话数据");expect(detail).not_to_contain_text("错页")
    detail.get_by_role("button",name="查看更早的消息").press("Enter")
    expect(detail).to_contain_text("早期记录")
    detail.get_by_role("button",name="详情",exact=True).first.click()
    expect(detail).to_contain_text("102 条消息")
    snap("detail")
    field=detail.get_by_role("textbox",name="补充说明（下一步生效）")
    field.fill("核验页尾");field.press("Enter")
    expect(detail).to_contain_text("已加入，下一步生效")
    assert notes==[dict(content="核验页尾")]
    detail.get_by_role("button",name="终止",exact=True).press("Enter")
    pop=p.locator(".n-dialog")
    expect(pop).to_contain_text("终止这个子代理")
    snap("modal")
    pop.get_by_role("button",name="取消").click()
    expect(pop).to_have_count(0)
    assert not stopped
    detail.get_by_role("button",name="终止",exact=True).click()
    pop.get_by_role("button",name="终止",exact=True).click()
    expect(detail).to_contain_text("已完成")
    assert stopped==[9]
    detail.get_by_role("button",name="返回列表").click()
    expect(listing).to_be_visible()
    snap("list")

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
