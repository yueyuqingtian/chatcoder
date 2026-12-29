"""plan-20261216-letterpress：协作设置和协作房间，仅离线合成页面和数据。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy,time
from playwright.sync_api import sync_playwright

api=runpy.run_path(str(Path(__file__).resolve().parents[1]/"workbench.browser.py"))["api"]
agents=["codex","antigravity","chatcoder"]
models=["North · 工程","East · 设计","West · 复核"]
projects=[dict(id=19,name="青屿工作区",path="D:/sample/site",archived=False),
          dict(id=20,name="纸舟阅读器",path="D:/sample/reader",archived=False)]
roles=[dict(id=i,key=k,name=n,description=t,responsibilities=t,system_prompt="",
            color=c,can_plan=i==1,is_builtin=True)
       for i,(k,n,t,c) in enumerate([("planner","统筹","拆解与验收","info"),("backend","后端","数据与接口","neutral"),
                                   ("frontend","前端","交互与界面","accent"),("reviewer","审查","检查边界","success")],1)]
root="/api/collaboration"
rooms_path=root+"/rooms"


def sample_room():
    return dict(id=73,title="让阅读器记住上次停留的位置",project=19,updated=int(time.time()),
        members=[dict(agent=k,model=k+"-sample",name=models[i],effort="medium",window=128000)
                 for i,k in enumerate(agents)],running=False,waiting=False,archived=False,pinned=False,
        default_mode="relay",queued=0,rounds=[],queue=[],contexts={})


def open_room(browser,dist,records,dark=False,width=1380,height=900,*,delay=0,deny=False,
              sync_mode=True,offline=(),workspace=True,role_list=None,delivery=None,legacy=False):
    dist=Path(dist).resolve()
    assert (dist/"index.html").is_file()
    errors,calls=[],[]
    rooms=records[:]
    stale=0
    page=browser.new_page(viewport={"width":width,"height":height},service_workers="block",
        color_scheme="dark" if dark else "light",reduced_motion="reduce" if dark else "no-preference")
    page.set_default_timeout(11000)
    def route(req):
        nonlocal stale
        u=urlsplit(req.request.url)
        p,method=u.path,req.request.method
        if u.hostname!="local.ui":
            errors.append("unexpected host "+u.hostname)
            return req.abort()
        if p.startswith("/api/"):
            calls.append({"method":method,"path":p,"query":u.query})
        # plan-fix21-1 让工作区走单接口兼容分支，其他未声明的写请求仍然视为失败。
        if method=="POST" and p=="/api/batch":return req.fulfill(status=404,json={})
        if method!="GET":
            if p==rooms_path and method=="POST":
                body=req.request.post_data_json
                calls[-1]["body"]=body
                if deny:return req.fulfill(status=403,json={"detail":"演示项目无法创建协作。"})
                if delivery=="before":return req.fulfill(status=503,json={"detail":"暂时离线。"})
                record=sample_room()
                record.update(body)
                record.update(title=body.get("title") or "新协作",id=max([r["id"] for r in rooms]+[72])+1)
                record["members"]=[dict(x,name=models[agents.index(x["agent"])]) for x in body["members"]]
                rooms.insert(0,record)
                if delivery=="lost":return req.abort("connectionreset")
                if delivery=="stale":stale=1
                return req.fulfill(json=record)
            errors.append(method+" "+p)
            return req.abort()
        if p=="/api/projects":return req.fulfill(json=projects if workspace else [])
        if p=="/api/settings/global":return req.fulfill(json={"collab_default_mode":"relay"})
        if p==rooms_path:
            if stale:
                stale-=1
                return req.fulfill(json=[])
            return req.fulfill(json=[{k:v for k,v in room.items() if k not in ("rounds","queue")} for room in rooms])
        if p.startswith(rooms_path+"/"):
            suffix=p[len(rooms_path)+1:].split("/")
            row=next((x for x in rooms if str(x["id"])==suffix[0]),None)
            if not row:return req.fulfill(status=404,json={"detail":"无此条目"})
            turns=row.get("rounds",[])
            if len(suffix)==1:return req.fulfill(json={"more":False,"rounds":turns,"queue":row.get("queue",[])})
            if suffix[1]=="outline":
                return req.fulfill(json=[{k:v for k,v in r.items() if k in ("id","prompt","started","resources")} for r in turns])
            if suffix[1]=="handoff":
                return req.fulfill(json={"handoff_rounds":4,"handoff_max_chars":8000,"include_tools":False,
                    "system_prompt":"","contexts":{},"shared_rounds":[]})
            return req.fulfill(json=[])
        if p.startswith(root+"/agents/"):
            agent=p.split("/")[-1]
            if delay:time.sleep(delay/1000)
            ready=agent not in offline
            options=[dict(id=agent+"-sample",name=models[agents.index(agent)],efforts=["low","medium","high"],
                          default="medium",window=128000)] if ready else []
            return req.fulfill(json=dict(agent=agent,models=options,installed=ready,error="" if ready else "暂未连接。"))
        if p==root+"/roles":return req.fulfill(json=roles if role_list is None else role_list)
        if p.startswith("/api/"):return req.fulfill(json=api(p,workspace))
        item=(dist/unquote(p.lstrip("/"))).resolve()
        if not item.is_file() or not item.is_relative_to(dist):return req.abort()
        return req.fulfill(path=item)

    page.route(re.compile(r"^https?://"),route)
    page.route_web_socket(re.compile(r"^wss?://"),lambda ws:None)
    page.on("pageerror",lambda e:errors.append(str(e)[:250]))
    if sync_mode:
        page.add_init_script("localStorage.setItem('cc.collaboration.mode','true');")
    if rooms:page.add_init_script("localStorage.setItem('cc.collaboration.room','"+str(rooms[0]["id"])+"');")
    if dark:page.add_init_script("localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18}));")
    page.goto("http://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    return page,errors,calls


viewport=[(1380,900),(860,780),(718,760),(640,660)]
probe="""(el)=>{
 const title=document.querySelector('.co-head-title');
 const controls=Array.from(el.querySelectorAll('button,[role=button],.co-head-mode,.co-head-title>b'))
  .filter(e=>e.clientWidth&&e.clientHeight&&getComputedStyle(e).visibility!=='hidden');
 const collisions=[];
 for(let i=0;i<controls.length;i++)for(let j=0;j<i;j++){
  const a=controls[i],b=controls[j];
  if(a.contains(b)||b.contains(a))continue;
  const x=a.getBoundingClientRect(),y=b.getBoundingClientRect();
  if(Math.min(x.right,y.right)-Math.max(x.x,y.x)>1&&Math.min(x.bottom,y.bottom)-Math.max(x.y,y.y)>1)
    collisions.push([a.className,b.className]);
 }
 return {overflow:el.scrollWidth-el.clientWidth,collisions,controls:controls.length,title:title?.querySelector("b")?.clientWidth};
}"""


def enter(page):
    page.locator('button[aria-haspopup="menu"]').filter(has_text="常规").first.click()
    page.locator(".mode-switch-option").filter(has_text="协作").click()
    page.locator(".co-setup").wait_for()


def walkthrough(browser,dist,out,dark,baseline):
    totals={}
    for key,old_pick,title in [("relay","双端接力审查","创建接力会话"),("orchestrated","规划 + 角色分工",
                                                       "创建规划编排会话" if baseline else "创建编排会话")]:
        page,errors,calls=open_room(browser,dist,[],dark,640,660,sync_mode=False)
        page.evaluate("""() => { window.testActions=[]; document.addEventListener('click',e=>{
          if (!e.isTrusted) return;
          const el=e.target.closest('button,[role=menuitemradio]');
          if(el) testActions.push(el.getAttribute('aria-label')||el.textContent.trim().slice(0,28));
        },true); }""")
        enter(page)
        root=page.locator(".co-setup")
        button=lambda text:root.get_by_role("button",name=text,exact=True)
        submit=button(title)
        if baseline:button(old_pick).click()
        else:
            root.get_by_text("建议组合，可调整",exact=True).wait_for()
            if key=="orchestrated":button("规划编排").click()
        page.wait_for_timeout(500)
        before=submit.evaluate("""e=>({bottom:e.getBoundingClientRect().bottom,visible:e.getBoundingClientRect().bottom<=innerHeight,
                              scroll:document.querySelector('.co-start').scrollHeight})""")
        if not baseline:assert before["visible"],(key,before)
        assert not any(c["method"]!="GET" for c in calls)
        page.screenshot(path=str(out/(key+"-ready.png")))
        submit.click()
        page.locator(".co-head-members").wait_for()
        page.wait_for_timeout(540)
        writes=[c for c in calls if c["method"]!="GET"]
        assert len(writes)==1 and writes[0]["path"]==rooms_path,writes
        payload=writes[0]["body"]
        assert payload["project"]==19 and payload["default_mode"]==key,payload
        assert len(payload["members"])==(2 if key=="relay" else 3)
        page.screenshot(path=str(out/(key+"-entered.png")))
        measured=page.evaluate("testActions")
        totals[key]={"actions":len(measured),"labels":measured,"before":before,"payload":payload}
        if not baseline:
            composer=page.get_by_label("任务内容",exact=True)
            composer.fill("保留书签格式  ")
            page.get_by_role("button",name="多方案架构并行对比",exact=True).click()
            assert composer.input_value().startswith("保留书签格式  "+chr(10)*2+"请")
            assert composer.evaluate("e=>document.activeElement===e")
            mode="顺序接力" if key=="relay" else "规划编排"
            page.get_by_label("当前协作模式："+mode+"，点击切换",exact=True).wait_for()
            page.wait_for_timeout(240)
            assert len([c for c in calls if c["method"]!="GET"])==1,calls
        assert len(measured)==(4 if baseline or key=="orchestrated" else 3),measured
        assert not errors,errors[:2]
        page.close()
    return totals


def challenge(browser,dist,out,dark):
    page,errors,calls=open_room(browser,dist,[],dark,640,660,delay=180,deny=True)
    root=page.locator(".co-launch")
    button=lambda text:root.get_by_role("button",name=text,exact=True)
    root.get_by_text("建议组合，可调整",exact=True).wait_for()
    label=root.get_by_label("会话名称",exact=True)
    label.fill("检查离线阅读与跨页书签")
    for name in ["并行对照","顺序接力","规划编排"]:
        target=button(name)
        page.keyboard.press("Tab")
        target.focus()
        assert target.evaluate("e=>e.matches(':focus-visible')")
        page.keyboard.press("Enter")
        assert target.get_attribute("aria-pressed")=="true"
    assert root.locator(".co-order-pill").count()==3
    button("角色与分工").click()
    owners=root.get_by_role("group",name="前端 负责人")
    linked=owners.get_by_role("button",name="ChatCoder",exact=True)
    linked.click()
    assert linked.get_attribute("aria-pressed")=="true"
    page.screenshot(path=str(out/"roles-640.png"))
    button("收起分工").click()
    button("成员与模型").click()
    assert root.locator(".co-source").count()==3
    page.screenshot(path=str(out/"participants-640.png"))
    button("收起成员设置").click()
    button("创建编排会话").click()
    page.get_by_role("alert").filter(has_text="无法创建").first.wait_for()
    assert label.input_value()=="检查离线阅读与跨页书签"
    writes=[x for x in calls if x["method"]!="GET"]
    assert len(writes)==1 and writes[0]["body"]["roles_config"]["role_owners"]["frontend"]=="chatcoder"
    page.screenshot(path=str(out/"denied-640.png"))
    assert not errors,errors[:2]
    page.close()
    page,errors,calls=open_room(browser,dist,[],dark,640,660,offline=agents)
    setup=page.locator(".co-launch")
    setup.get_by_text("0 / 3 可用",exact=True).wait_for()
    assert setup.get_by_role("button",name="请先选择成员").is_disabled()
    page.screenshot(path=str(out/"offline-640.png"))
    assert not errors and not any(c["method"]!="GET" for c in calls)
    page.close()


def run(dist,out,dark,baseline):
    out.mkdir(exist_ok=True,parents=True)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        checks={}
        for key,data in [("setup",[]),("active",[sample_room()])]:
            page,errors,calls=open_room(b,dist,data,dark)
            page.wait_for_timeout(1450)
            for w,h in viewport:
                page.set_viewport_size({"width":w,"height":h})
                page.wait_for_timeout(340)
                if key=="setup":
                    el=page.locator(".co-setup")
                else:el=page.locator(".co-head").first
                info=el.evaluate(probe)
                checks[f"{key}-{w}"]=info
                page.screenshot(path=str(out/f"{key}-{w}.png"))
                if not baseline:
                    assert info["overflow"]<=1 and not info["collisions"],(w,key,info)
                    if key=="active":
                        assert info["title"]>=42,(w,info)
                        if w==640:
                            assert page.locator(".co-empty").evaluate("""e=>{
                                const r=e.getBoundingClientRect(),s=e.closest('.co-flow').getBoundingClientRect();
                                return e.scrollWidth<=e.clientWidth+1 && r.left-s.left>=12 && s.right-r.right>=12;
                            }"""), (key,w)
                            entry=page.locator(".co-head-members")
                            entry.click()
                            page.get_by_text("Codex · 账号与额度",exact=True).wait_for()
                            assert page.locator(".co-menu-caption b").inner_text()==data[0]["title"]
                            assert page.locator(".co-member-menu").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
                            page.screenshot(path=str(out/"member-menu-640.png"))
                            page.keyboard.press("Escape")
                            page.get_by_text("Codex · 账号与额度",exact=True).wait_for(state="hidden")
            page.close()
            assert not errors,errors[:2]
        (out/"layout.json").write_text(json.dumps(checks,ensure_ascii=False,indent=2),encoding="utf8")
        paths=walkthrough(b,dist,out,dark,baseline)
        (out/"paths.json").write_text(json.dumps(paths,ensure_ascii=False,indent=2),encoding="utf8")
        print(checks,flush=True)
        if not baseline:challenge(b,dist,out,dark)
        b.close()


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--dark",action="store_true")
    p.add_argument("--baseline",action="store_true")
    a=p.parse_args()
    run(a.dist,a.out,a.dark,a.baseline)
