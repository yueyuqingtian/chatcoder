"""隔离实图：协作、工作流、自动化。仅内存 GET 应答。禁止真实来源、后台调用与写入。"""
import argparse,json,re,runpy
from pathlib import Path
from datetime import datetime,timezone
from urllib.parse import urlsplit
from playwright.sync_api import expect,sync_playwright

HERE=Path(__file__).resolve().parent
S=runpy.run_path(str(HERE/"setting-scenes.browser.py"))
COMMON=S["COMMON"]
FLOW_NAMES=("迭代回顾","需求核对","文档修订","阅读项目结构","界面评审","发布准备")
PROGRAMS=[dict(key="sample-"+str(i),name=name,source="preset" if i<=2 else "user",enabled=True,
    description="整理目标与分工，复核结果后汇总。",plan={"title":name,"flows":[dict(key="flow-1",
    title="梳理与核对",isolation="shared",nodes=[dict(key="step-1",title="阅读说明",kind="execute"),
    dict(key="step-2",title="核对清单",kind="execute")])]}) for i,name in enumerate(FLOW_NAMES,1)]
JOBS=[
    ("每天整理待办","0 9 * * *","ok",True,"09:00"),("每周项目回顾","0 16 * * 5","ok",True,"16:00"),
    ("复核文档变化","0 11 * * 1-5","failed",True,"11:00"),("月度归档提醒","0 8 1 * *","skipped",False,"08:00"),
    ("收集界面反馈","30 15 * * 3","ok",True,"15:30")]
TASKS=[dict(id=i,session_id=i,name=name,prompt="整理待办事项与未完成的任务。",cron=cron,enabled=active,
            last_status=status,missed_policy="skip",last_error="上次未能提交，请检查目标会话。" if status=="failed" else None,
            last_run_at="2026-12-15T01:00:00Z",next_run_at="2026-12-18T"+hm+":00+08:00" if active else None)
    for i,(name,cron,status,active,hm) in enumerate(JOBS,1)]
BASE={"/api/workflows/pool":{"global":{"in_use":2,"limit":5},"queued":3,"programs":{"running":4,"paused":0}},
      "/api/settings/global":{"workflow_enabled":True,"workflow_max_concurrent_global":5,
                            "workflow_max_concurrent_per_session":0,"workflow_token_budget_per_run":170000,
                            "collab_default_mode":"relay","collab_handoff_include_tools":False,"collab_member_timeout_sec":0},
      "/api/workflows/templates":PROGRAMS,"/api/scheduled-tasks":TASKS}
ROOTS={"workflows":".wb-flow-settings","scheduled":".wb-schedule","collaboration":".wb-collaboration"}
SCAN="""()=>{const host=document.querySelector('.app-main .ui-page');
 const bad=[...host.querySelectorAll(
   '.wb-flow-settings,.flow-row,.flow-tabs,.wb-schedule,.wa-times,.wa-commands,.wb-collaboration,.wb-setting-actions,.wb-setting-row,.wb-collab-section,.wb-flow-templates'
 )].filter(e=>e.offsetWidth&&e.scrollWidth-e.clientWidth>1).map(e=>[e.className,e.scrollWidth-e.clientWidth]);
 return {bad,viewport:document.documentElement.scrollWidth-innerWidth,main:host.scrollWidth-host.clientWidth,
  theme:document.documentElement.dataset.theme,height:host.scrollHeight,width:host.clientWidth,
  controls:[...host.querySelectorAll('button,[role=switch],input')].filter(e=>e.clientWidth>0&&e.clientHeight>0).length,
  title:host.querySelector('h1')?.innerText,errors:[...host.querySelectorAll('[role=alert]')].map(e=>e.innerText)};
}"""


def prepare(b,a):
    p=b.new_page(viewport=dict(width=1390,height=820),service_workers="block",timezone_id="Asia/Shanghai",
          color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.reduce else "no-preference")
    p.clock.install(time=datetime(2026,12,17,1,tzinfo=timezone.utc))
    hits=[]
    cat=S["prepare"](p,a.dist,hits)
    def intercept(r):
        u=urlsplit(r.request.url)
        if u.hostname!="local.ui" or r.request.method!="GET":return r.fallback()
        if u.path in BASE:
            hits.append(u.path)
            return r.fulfill(json=BASE[u.path])
        return r.fallback()
    p.route(re.compile("^https?://"),intercept)
    cfg=dict(language="zh",globalFontSize=a.font)
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(json.dumps(cfg))+");")
    p.goto("https://local.ui/index.html",timeout=90000)
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    return p,cat,hits


def run(a,b):
    p,cat,hits=prepare(b,a)
    result={}
    try:
        for key in a.pages:
            p.set_viewport_size(dict(width=1390,height=820))
            nav=p.locator(f'.wb-settings button[data-page="{key}"]')
            nav.click()
            expect(nav).to_have_attribute("aria-current","page")
            p.locator(ROOTS[key]).wait_for()
            p.mouse.move(1,1)
            p.wait_for_timeout(410)
            for width in (1390,850,390,320):
                p.set_viewport_size(dict(width=width,height=820 if width>390 else 740))
                p.wait_for_timeout(290)
                name=key+"-"+str(width)
                result[name]=info=p.evaluate(SCAN)
                print(name,info["title"],info["controls"],info["bad"][:3],info["errors"],flush=True)
                p.screenshot(path=str(a.out/(name+".png")))
                if not a.before:
                    assert info["viewport"]<=1 and info["main"]<=1 and not info["bad"] and info["title"]
                    assert info["theme"]==("dark" if a.dark else "light") and not info["errors"]
            assert not cat.errors and not cat.blocked and not cat.writes
        return result
    except Exception:
        print(cat.errors,cat.blocked,hits[-9:],flush=True)
        p.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:p.close()


def stamp(a):
    s=S["stamp"](a)
    s["inputs"][Path(__file__).name]=COMMON["digest"](Path(__file__))
    return s


if __name__=="__main__":
    ap=argparse.ArgumentParser()
    ap.add_argument("dist",type=Path)
    ap.add_argument("out",type=Path)
    ap.add_argument("--pages",nargs="+",choices=sorted(ROOTS),default=list(ROOTS))
    ap.add_argument("--dark",action="store_true")
    ap.add_argument("--reduce",action="store_true")
    ap.add_argument("--before",action="store_true")
    ap.add_argument("--font",type=int,default=14,choices=(14,18))
    ap.add_argument("--qa",action="store_true")
    a=ap.parse_args()
    a.dist=a.dist.resolve(strict=True)
    if not __debug__ or a.out.resolve().is_relative_to(a.dist):ap.error("请保留断言并使用独立目录")
    a.out.mkdir(exist_ok=False,parents=True)
    before=stamp(a)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        reads=run(a,b)
        b.close()
    assert stamp(a)==before
    images={f.name:COMMON["digest"](f) for f in sorted(a.out.glob("*.png"))}
    assert len(images)==4*len(a.pages)
    (a.out/"scenes.json").write_text(json.dumps(dict(**before,readings=reads,shots=images,
        before=a.before,mode=[a.font,a.dark,a.reduce]),indent=2,ensure_ascii=False),encoding="utf8")
