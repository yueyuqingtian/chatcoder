"""协作纯入口；隔离所有 IPC 和 HTTP，确保未接入任何外部账号。"""
from pathlib import Path
from argparse import ArgumentParser
from urllib.parse import urlsplit, parse_qs
from playwright.sync_api import Error,expect,sync_playwright
import json,re,runpy
HERE=Path(__file__).resolve().parent
I=runpy.run_path(str(HERE/"native-inventory.browser.py"))
N=I["N"]
btn=I["btn"]

def case(browser,a,width,row):
    p=browser.new_page(viewport=dict(width=1390,height=870),service_workers="block",
      color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.dark else "no-preference")
    members=[dict(agent=n,name=n,model="example",effort="normal") for n in ["chatcoder","codex"]]
    room=dict(id=61,title="整理排版",project=1,members=members,updated=100,running=False,waiting=False,archived=False,pinned=False)
    def round_(n):
        return dict(id=n,prompt="讨论 "+str(n),rev=1,started=200+n,running=False,jobs=[
            dict(job_id=str(n),agent="chatcoder",model="example",stage="",state="done",text="排版记录 "+str(n))])
    page=dict(more=True,rounds=[round_(2)],queue=[])
    roles=[dict(id=i+1,key=k,name=label,is_builtin=True,responsibilities=label+"任务",description=label+"职责",
        color="info",system_prompt="",can_plan=k=="planner",sort_order=i)
        for i,(k,label) in enumerate([("planner","规划"),("frontend","前端"),("backend","后端"),("reviewer","复核")])]
    room["roles_config"]=dict(planner_agent="chatcoder",role_owners=dict(inactive_saved_role="codex",frontend="chatcoder"),auto_review=True,max_rework_rounds=1)
    stale=False
    older_probe={"hold": bool(not a.before), "route": None}
    def route(r):
        u=urlsplit(r.request.url)
        if u.netloc!="127.0.0.1:19991" or not u.path.startswith("/api/collaboration/"):return r.fallback()
        path=u.path[len("/api/collaboration/"):]
        method=r.request.method
        h={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
          "access-control-allow-methods":"GET,POST,PUT,PATCH,DELETE,OPTIONS"}
        if method=="OPTIONS":return r.fulfill(status=204,headers=h)
        def ok(data):return r.fulfill(json=data,headers=h)
        if method=="GET":
            if path=="roles":return ok(roles)
            if path=="rooms":return ok([dict(room,running=stale or room["running"])])
            if path=="rooms/61":
                if parse_qs(u.query).get("before")==["2"]:
                    if older_probe["hold"]:
                        older_probe["hold"]=False
                        older_probe["route"]=r
                        return
                    return ok(dict(more=False,rounds=[round_(1)]))
                return ok(page)
        elif method in ["POST","PATCH"]:
            data=r.request.post_data_json if r.request.post_data else {}
            row["writes"].append([method,path,data])
            if method=="PATCH" and path=="rooms/61" and set(data) in [{"title"},{"pinned"},{"archived"}]:
                room.update(data)
                return ok(room)
            if method=="PATCH" and path=="rooms/61" and data.get("roles_config") and not stale:
                cfg=data["roles_config"]
                if cfg["role_owners"].get("inactive_saved_role")=="codex" and not cfg["role_owners"].get("frontend") and \
                   data.get("replace_role_owners") is True:
                    room["roles_config"]=cfg
                    return ok(room)
            if path=="rooms/61/send" and data==dict(prompt="看下间距",mode="parallel",targets=["chatcoder"]):
                ask=dict(id="q1",agent="chatcoder",label="选择密度",detail=dict(kind="question",questions=[
                    dict(question="行距",options=["紧凑","舒适"],allow_custom=False),
                    dict(question="附注")]))
                room.update(running=True,waiting=True)
                latest=dict(round_(3),running=True,prompt=data["prompt"],pending_list=[ask])
                page["rounds"].append(latest)
                return ok(latest)
            if path=="rooms/61/queue" and data==dict(prompt="补录按钮",mode="parallel",targets=["chatcoder"]):
                item=dict(data,id="a?b",created=11)
                page["queue"]=[item]
                return ok(dict(queued=True,item=item,queue=[item]))
            if path=="rooms/61/answer" and data==dict(id="q1",approved=True,answers={"0":"舒适","1":"保持图标基线"}):
                page["rounds"][-1].update(pending_list=[],running=False,rev=2)
                room.update(running=False,waiting=False)
                return ok(True)
            if path=="rooms/61/queue/a%3Fb/flush":
                page["queue"]=[]
                page["rounds"].append(dict(round_(4),prompt="补录按钮"))
                return ok(dict(started=True,queue=[]))
        row["blocked"].append([method,path])
        r.abort()
    def snap(key):
        p.wait_for_timeout(180)
        p.screenshot(path=str(a.out/f"{width}-{key}.png"))
        row["layout"][key]=p.evaluate("""()=>[...document.querySelectorAll('.desk-room-choice,.desk-log,.desk-page,.desk-targets,.desk-room-bar')].filter(e=>e.offsetWidth&&e.scrollWidth-e.clientWidth>2).map(e=>[e.className,e.scrollWidth-e.clientWidth])""")
        if row["layout"][key]:row["errors"].append(["overflow",key])
        r=p.evaluate("""()=>{let el=document.querySelector('.desk-page h1');const log=[];
          // 窄栏保留可读的隐藏 h1，测实际可见的返回键；宽栏仍测标题。
          if(el.getBoundingClientRect().width<=1)el=document.querySelector('.desk-page > header button');
          const b=el.getBoundingClientRect();
          const marker=el.tagName;
          el=el.parentElement;
          let edge=0;
          while(el){
            const c=el.getBoundingClientRect(),s=getComputedStyle(el);
            const left=c.x+el.clientLeft;
            if(s.overflowX!=='visible')edge=Math.max(edge,left);
            log.push([el.className,Math.round(c.x),Math.round(c.width),el.clientWidth,el.scrollWidth,el.scrollLeft,s.overflowX,s.position,s.left,s.marginLeft,s.paddingInlineStart,s.transform]);
            el=el.parentElement;
          }
          return {left:b.left,edge,delta:b.left-edge,log,marker}
        }""")
        row.setdefault("bounds",{})[key]=r
        if r["delta"]<4 and not a.before:row["errors"].append(["left ancestor clipped",key,r["delta"]])
        if key=="roles":
            v=p.locator(".desk-assign").evaluate("""modal=>[...modal.querySelectorAll('.n-card__content,.wb-room-assignment,.co-assign-row')].map(e=>e.scrollWidth-e.clientWidth)""")
            row["roleLayout"]=v
            if max(v)>2:row["errors"].append(["assignment overflow",max(v)])

    try:
        I["init"](p,a,row)
        p.route(re.compile("^https?://"),route)
        p.keyboard.press("Escape")
        btn(p.locator(".desk-sidebar"),"协作").click()
        p.set_viewport_size(dict(width=width,height=650 if width<800 else 870))
        root=p.locator('[data-plugin="rooms"]')
        expect(root).to_contain_text("整理排版")
        btn(root,"置顶").click()
        expect(btn(root,"取消置顶")).to_be_enabled()
        btn(root,"重命名").click()
        root.locator('input[aria-label="协作名称"]').fill("项目样式")
        btn(root,"保存").click()
        expect(root).to_contain_text("项目样式")
        snap("list")
        btn(root,"打开").press("Enter")
        if a.roles:
            assign=btn(root,"角色分工")
            assign.click()
            modal=p.locator(".desk-assign")
            group=modal.get_by_role("group",name="前端 负责人")
            expect(btn(group,"ChatCoder")).to_have_attribute("aria-pressed","true")
            btn(modal,"推荐分工").click()
            expect(btn(group,"Codex")).to_have_attribute("aria-pressed","true")
            btn(group,"不指定").click()
            expect(btn(group,"不指定")).to_have_attribute("aria-pressed","true")
            snap("roles")
            btn(modal,"保存分工").click()
            expect(modal).to_have_count(0)
            assert room["roles_config"]["role_owners"].get("inactive_saved_role")=="codex"
            assign.click()
            btn(group,"ChatCoder").click()
            prior=len(row["writes"])
            stale=True
            btn(modal,"保存分工").click()
            expect(modal).to_contain_text("会话或成员有变动")
            assert len(row["writes"])==prior
            p.once("dialog",lambda d:d.accept())
            btn(modal,"取消").click()
            expect(modal).to_have_count(0)
            stale=False
        if not a.before:
            btn(root,"更早的对话").press("Enter")
            for _ in range(24):
                if older_probe["route"] is not None:break
                p.wait_for_timeout(20)
            held=older_probe["route"]
            assert held is not None
            expect(btn(root,"正在读取…")).to_be_disabled()
            btn(root,"全部协作").click()
            btn(root,"打开").press("Enter")
            expect(root.locator("[data-round]")).to_have_count(1)
            expect(btn(root,"更早的对话")).to_be_enabled()
            try:
                held.fulfill(json=dict(more=False,rounds=[dict(round_(1),prompt="过期的旧分页")]),
                    headers={"access-control-allow-origin":"http://local.ui"})
            except Error:
                pass  # Route may already have been canceled by AbortSignal.
            p.wait_for_timeout(150)
            expect(root).not_to_contain_text("过期的旧分页")
            expect(root.locator("[data-round]")).to_have_count(1)
        btn(root,"更早的对话").press("Enter")
        expect(root.locator("[data-round]")).to_have_count(2)
        box=root.locator('textarea[aria-label="协作任务"]')
        box.fill("@chatcoder 看下间距")
        box.press("Control+Enter")
        choice=root.locator(".desk-room-choice")
        expect(choice).to_contain_text("选择密度")
        expect(btn(choice,"提交回答")).to_be_disabled()
        choice.get_by_text("舒适",exact=True).click()
        choice.locator('input[aria-label="附注"]').fill("保持图标基线")
        snap("ask")
        root.locator(".desk-targets").get_by_text("Codex",exact=True).click()
        box.fill("补录按钮")
        btn(root,"加入队列").click()
        expect(btn(root,"立即发送")).to_be_visible()
        expect(box).to_have_value("")
        expect(root.locator("[data-round]")).to_have_count(3)
        snap("queue")
        btn(choice,"提交回答").press("Enter")
        expect(choice).to_have_count(0)
        btn(root,"立即发送").click()
        expect(root.locator("[data-round]")).to_have_count(4)
        expect(btn(root,"立即发送")).to_have_count(0)
        btn(root,"全部协作").click()
        p.once("dialog",lambda d:d.accept())
        btn(root,"归档").click()
        expect(root).to_contain_text("还没有协作")
        btn(root,"已归档").click()
        btn(root,"恢复").click()
        expect(root).to_contain_text("没有已归档协作")
        assert len(row["writes"])==8+int(a.roles)
    except Exception as e:
        row["errors"].append(str(e)[:580])
        p.screenshot(path=str(a.out/f"{width}-failed.png"))
    finally:p.close()
    row["passed"]=not row["errors"] and not row["blocked"]
    print(width,row["passed"],row["errors"][:1],row["blocked"][:1],flush=True)

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--before",action="store_true")
    cli.add_argument("--roles",action="store_true")
    cli.add_argument("--bound",action="store_true")
    cli.add_argument("--widths",type=int,nargs="+",default=[1390,320])
    cli.add_argument("--timeout",type=int,default=5000)
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(exist_ok=False,parents=True)
    def source():
        return dict(graph=N["bind"](a.dist),scripts={Path(f).name:N["digest"](Path(f)) for f in [__file__,I["__file__"],I["T"]["__file__"]]})
    report=dict(source=source(),dark=a.dark,before=a.before,roles=a.roles,passed=False,rows={})
    try:
        with sync_playwright() as pw:
            b=pw.chromium.launch(headless=True)
            for width in a.widths:
                row=report["rows"][width]=dict(passed=False,errors=[],blocked=[],writes=[],snapshots=[],layout={})
                case(b,a,width,row)
            b.close()
        assert source()==report["source"] and all(x["passed"] for x in report["rows"].values())
        if a.before:assert any(b["delta"]<4 for r in report["rows"].values() for b in r["bounds"].values())
        report["passed"]=True
    finally:
        report["shots"]={f.name:N["digest"](f) for f in a.out.glob("*.png")}
        (a.out/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")

