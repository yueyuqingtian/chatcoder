"""设置视觉前后复核，使用完全相同的合成目录、模型、成员和规则；禁止真实连接与写入。"""
from argparse import ArgumentParser
from pathlib import Path
import json,re,runpy
from urllib.parse import urlsplit
from playwright.sync_api import expect,sync_playwright

HERE=Path(__file__).resolve().parent
TESTS=HERE.parent
COMMON=runpy.run_path(str(HERE/"ordinary-gate.py"))
M=runpy.run_path(str(TESTS/"models"/"fixture.py"))
KEYS=("models","subagents","policy","workflows","collaboration","extensions","hooks","rules","scheduled","index","worktrees")
NAMES=["青屿工作区","北辰推理","回声实验室","松间对话","远帆·离线开发"]
MODELS=["云帆 · 通用助手","长文审校","逻辑推理","图文问答","多语翻译","前端原型","资料整理","工作流规划","代码解读"]
MEMBERS=[("探索员","查阅项目结构，标记相关模块和调用链。"),("方案评审","对照目标核查方案，列出约束和风险。"),
         ("产品设计","梳理页面层级，检查布局与键盘体验。"),("质量检查","复核改动，记录关键路径的回归结果。"),
         ("文档助手","整理修改说明，补齐必要的示例。"),("数据分析","解释统计口径，标注结论与原始数据。")]
TEAM=[dict(id=i,name="member_"+str(i),display_name=name,execution_mode="readonly",is_active=i!=5,builtin=i<=2,
      revision=3,description=desc,model_id=None,reasoning_effort=None,system_prompt=None,default_prompt="请先梳理目标。",
      runtime_rules="模拟运行条件",preview=dict(standard=desc,ta3=desc)) for i,(name,desc) in enumerate(MEMBERS,1)]
RULES=[dict(id=i,session_id=42 if i==2 else None,command_pattern=label,decision="ask",
       justification=None,tool_name=None) for i,label in enumerate(["同步文档目录","生成预览文件","归档项目记录","整理图片资源"],1)]


def prepare(p,dist,log):
    catalog=M["Catalog"](dist)
    catalog.providers=[M["provider"](i,name,i!=5) for i,name in enumerate(NAMES,1)]
    catalog.rows={i:[M["model"](i*100+j,i,name) for j,name in enumerate(MODELS[:n],1)]
                  for i,n in enumerate([9,3,5,2,0],1)}
    for item in catalog.providers:item["model_count"]=len(catalog.rows[item["id"]])
    def serve(r):
        url=urlsplit(r.request.url)
        path=url.path
        if url.netloc!="local.ui" or r.request.method!="GET":return catalog.block(r)
        if path.startswith("/api/"):log.append(path)
        if path=="/api/settings/global":return r.fulfill(json={"max_concurrent_subagents":4})
        if path=="/api/subagents":return r.fulfill(json=TEAM)
        if path.startswith("/api/subagents/"):return r.fulfill(json=TEAM[int(path.rsplit("/",1)[1])-1])
        if path=="/api/exec-policy":return r.fulfill(json=RULES)
        if path=="/api/permission-profiles":
            return r.fulfill(json=[dict(name="reader",display_name="项目阅读",kind="readonly",
                description="可查看文档与目录",tools=["browse"],hint="阅读",builtin=False)])
        if path=="/api/exec-policy/tools":
            return r.fulfill(json=[dict(name="browse",group="core",risk_level="low",description="示例目录")])
        return catalog.route(r)
    p.route(re.compile("^https?://"),serve)
    p.route_web_socket(re.compile("^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:catalog.errors.append(str(e)[:130]))
    p.set_default_timeout(10000)
    return catalog


AUDIT="""()=>{const main=document.querySelector('.app-main .ui-page');
 const visible=e=>e.clientWidth>0 && e.clientHeight>0;
 const labels=Array.from(main.querySelectorAll('button,[role=switch],input')).filter(visible);
 const groups=[...main.querySelectorAll('.wb-models,.wb-model-detail,.wb-model-list,.wb-suppliers,.wb-model-item,.wb-setting-actions,.ui-page-cards')]
   .filter(visible).filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.scrollWidth-e.clientWidth]);
 const title=main.querySelector('h1')?.innerText.trim();
 return {page:title,w:Math.round(main.clientWidth),viewport:document.documentElement.scrollWidth-innerWidth,
   scroll:main.scrollWidth-main.clientWidth,groups,buttons:labels.length,small:labels.filter(e=>e.offsetHeight<24&&e.tagName==='BUTTON').length,
   layer:main.querySelector('.ui-page-cards')?.innerText.trim().length||0,
   visible:main.querySelector('[data-model]')?.getBoundingClientRect().top||null,
   pending:!!main.querySelector('.settings-load-problem,[role=alert]')};
}"""


def capture(a,b):
    log=[]
    p=b.new_page(viewport=dict(width=1390,height=820),service_workers="block",
                 color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.reduce else "no-preference")
    cat=prepare(p,a.dist,log)
    prefs=dict(language="zh",globalFontSize=a.font)
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(json.dumps(prefs))+");")
    p.goto("https://local.ui/index.html",timeout=90000)
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    nav=p.locator(".wb-settings button[data-page]")
    expect(nav).to_have_count(21)
    readings={}
    try:
        for key in a.pages:
            p.set_viewport_size(dict(width=1390,height=820))
            entry=p.locator(f'.wb-settings button[data-page="{key}"]')
            entry.click()
            expect(entry).to_have_attribute("aria-current","page")
            p.locator(".settings-loading").wait_for(state="hidden")
            p.wait_for_function("()=>document.fonts.status==='loaded' && document.querySelector('.app-main .ui-page-cards')?.children.length>0")
            if key=="models":p.locator(".wb-models [data-model]").first.wait_for()
            if key=="subagents":p.locator(".app-main").get_by_text(TEAM[0]["display_name"],exact=True).first.wait_for()
            p.mouse.move(2,2)
            p.wait_for_timeout(460)
            for width in (1390,850,390,320):
                p.set_viewport_size(dict(width=width,height=820 if width>390 else 740))
                p.wait_for_timeout(330)
                sample=key+"-"+str(width)
                p.screenshot(path=str(a.out/(sample+".png")))
                readings[sample]=info=p.evaluate(AUDIT)
                print(sample,info["w"],info["buttons"],info["small"],info["groups"][:2],flush=True)
                if not a.before:
                    assert info["viewport"]<=1 and info["scroll"]<=1 and not info["groups"] and info["layer"] and info["page"]
            assert not cat.errors and not cat.blocked and not cat.writes,(cat.errors,cat.blocked)
        return readings
    except Exception:
        print("error",cat.errors,cat.blocked,log[-5:],flush=True)
        p.screenshot(path=str(a.out/"failed.png"))
        raise
    finally:p.close()


def stamp(a):
    paths=(Path(__file__),HERE/"ordinary-gate.py",TESTS/"models/fixture.py",TESTS/"workbench.browser.py")
    if a.qa:
        assert (a.dist/"performance.html").is_file()
        build=dict(qaOnly=True,index=COMMON["digest"](a.dist/"index.html"))
    else:build=COMMON["manifest"](a.dist)
    return dict(build=build,inputs={f.name:COMMON["digest"](f) for f in paths})


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--qa",action="store_true")
    cli.add_argument("--before",action="store_true")
    cli.add_argument("--reduce",action="store_true")
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--font",type=int,choices=[14,16,18],default=14)
    cli.add_argument("--pages",choices=KEYS,nargs="+",default=list(KEYS[:3]))
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    if not __debug__ or a.out.resolve().is_relative_to(a.dist):cli.error("单独测试路径并保留断言")
    a.out.mkdir(exist_ok=False,parents=True)
    snapshot=stamp(a)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        readings=capture(a,b)
        b.close()
    assert stamp(a)==snapshot
    shots={f.name:COMMON["digest"](f) for f in sorted(a.out.glob("*.png"))}
    assert len(shots)==4*len(a.pages)
    (a.out/"scenes.json").write_text(json.dumps(dict(**snapshot,shots=shots,readings=readings,old=a.before,
        pages=a.pages,font=a.font,darkPreference=a.dark,reduced=a.reduce),indent=2,ensure_ascii=False),encoding="utf8")
