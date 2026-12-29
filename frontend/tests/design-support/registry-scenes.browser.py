"""规则、钩子、索引、工作树、已装扩展：真实导航，合成 GET 和旧入口同场。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from playwright.sync_api import expect, sync_playwright
import json, re, runpy

HERE=Path(__file__).resolve().parent
OLD=runpy.run_path(str(HERE/"old-scenes.browser.py"))
S=OLD["A"]
G=OLD["G"]
ROOT={"rules":".wb-rules .wr-source","hooks":".wb-hooks li[data-hook]","index":".wb-index .wi-row",
      "worktrees":".wb-worktrees .wt-item","extensions":".wb-installed [data-entry]"}
PROJECTS=[dict(id=i,path="D:/projects/"+path,name=label,archived=False,pinned=False,rules_docs=None,auto_scan_rules=False)
          for i,(path,label) in enumerate([("harbor","海港 · 工作台"),("notes","晴窗手记"),
                ("studio/asset-library/"+"a-long-name"*6,"动效素材库"),("sample","本地示例")],1)]
ORIGINS=[dict(source=k,label=t,enabled=i!=2) for i,(k,t) in enumerate(
         [("agents","AGENTS.md"),("claude","CLAUDE.md"),("cursor","Cursor"),("trae","Trae")])]
HOOKS=[dict(id=i,event="post_tool_use" if i%3 else "pre_tool_use",enabled=i%3!=1,
            matcher="资料预览" if i==1 else "文件检查"+str(i),hook_type="command" if i%2==0 else "prompt",
            prompt="完成后列出本次修改了哪些内容。",command="（仅作界面展示，不运行）") for i in range(1,35)]
TREES={p["id"]:[dict(id=p["id"]*100+j,parent_project_id=p["id"],parent_path=p["path"],
         name="夜间模式" if not j else "窄屏布局 "+str(j),path=p["path"]+"/tree-"+str(j),
         dirty=j in (0,12),branch="feature/dark" if not j else "fix/layout/"+str(j),ahead=2,behind=j)
         for j in range(14 if p["id"]==1 else 1)] for p in PROJECTS}
INDEX=[dict(workspace=p["path"],name=p["name"],enabled=i<3,exists=i!=2,
            status=["ready","parsing","error","off"][i],files=238,symbols=2670,last_updated=1797436800,
            progress=38 if i==1 else 0,error=None,files_total=210,files_scanned=81) for i,p in enumerate(PROJECTS)]
SKILLS=[dict(id=i,name="sample"+str(i),display_name=("阅读计划","批注归档","工作树导览","提取表格")[i-1]
            if i<5 else "预览工具 "+str(i),description="按主题整理项目文档，保留段落出处。",
            is_active=i%4!=1,source="custom",auto_load=i%2==0,meta=None) for i in range(1,35)]
CATALOG={
    "/api/projects":PROJECTS,
    "/api/hooks":HOOKS,
    "/api/skills":SKILLS,
    "/api/mcp-servers":[dict(id=17,name="database",display_name="本地数据库",is_active=False,transport="stdio",
        description="读取本地测试数据。",source="builtin",meta=None)],
    "/api/microapps":dict(apps=[dict(appId="calc",name="换算器",version="1.0.0",source="local")]),
    "/api/symbol-index/workspaces":dict(workspaces=INDEX),
    "/api/symbol-index/search":dict(hits=[dict(name="createNote",kind="function",file_path="src/note.ts",line_start=31,line_end=38)]),
    "/api/settings/ai-rules":dict(project_path=PROJECTS[0]["path"],global_rules="默认使用简体中文。修改前先阅读项目说明。",
        workdir_rules="保留修改记录。单个文件不超过 800 行。",sources=ORIGINS),
    "/api/settings/ai-rules/scan":[dict(path=PROJECTS[0]["path"]+"/"+row["label"],source=row["source"],exists=True)
                                  for row in ORIGINS[:2]],
    **{"/api/projects/"+str(i)+"/worktrees":t for i,t in TREES.items()},
}
SCAN="""() => {
 const root=document.querySelector('.app-main .ui-page');
 const selectors='.wb-hooks,.wb-hooks li,.wb-rules,.wr-area,.wr-source,.wb-index,.wi-row,.wb-worktrees,.wt-item,.wt-acts,.wb-installed,.inst-scroll,.wb-extension,.wb-installed-filter,.wb-installed-item,.scope-rail,.wb-installed-count,.n-pagination';
 const visible=e=>e.clientWidth>0 && e.clientHeight>0;
 const groups=[...root.querySelectorAll(selectors)].filter(visible);
 const labels=[...root.querySelectorAll('button,summary')].filter(visible);
 const first=q=>{const e=root.querySelector(q);return e?Math.round(e.getBoundingClientRect().top):null;};
 return {
  viewport:document.documentElement.scrollWidth-innerWidth,main:root.scrollWidth-root.clientWidth,
  theme:document.documentElement.dataset.theme,height:root.scrollHeight,width:root.clientWidth,
  title:root.querySelector('h1')?.innerText,buttons:labels.length,
  small:labels.filter(e=>e.offsetHeight<24).map(e=>[e.innerText.slice(0,26),e.offsetHeight]),
  bad:groups.filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.scrollWidth-e.clientWidth]),
  start:first('.wr-source,[data-hook],.wi-row,.wt-item,[data-entry]'),
  lookup:first('input[aria-label=检索符号]'),query:first('input[aria-label=搜索已安装项]'),
  alerts:[...root.querySelectorAll('[role=alert]')].map(e=>e.innerText.slice(0,50))
 };
}"""


def prepare(b,a):
    p=b.new_page(viewport=dict(width=1390,height=820),service_workers="block",timezone_id="Asia/Shanghai",
                 color_scheme="dark" if a.dark else "light",reduced_motion="reduce" if a.reduce else "no-preference")
    log=[]
    calls=[]
    cat=S["prepare"](p,a.dist,log)
    def get(r):
        u=urlsplit(r.request.url)
        if u.netloc=="local.ui" and r.request.method=="GET" and u.path in CATALOG:
            calls.append((u.path,parse_qs(u.query)))
            return r.fulfill(json=CATALOG[u.path])
        return r.fallback()
    p.route(re.compile("^https?://"),get)
    cfg=dict(language="zh",globalFontSize=a.font)
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(json.dumps(cfg))+");")
    p.add_init_script("window.anim=[];window.addEventListener('animationstart',e=>window.anim.push(e.animationName))")
    p.goto("https://local.ui/index.html"+("?legacy=1" if a.legacy else ""),timeout=90000)
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
    nav=p.locator(".settings-sidebar .sb-list button.sb-nav-item" if a.legacy else ".wb-settings button[data-page]")
    expect(nav).to_have_count(21)
    return p,nav,cat,calls


def enter(p,nav,a,key):
    p.set_viewport_size(dict(width=1390,height=820))
    if a.legacy:
        labels=nav.all_inner_texts()
        btn=nav.nth(next(i for i,v in enumerate(labels) if re.fullmatch(OLD["NAMES"][key],v.strip())))
    else:
        btn=p.locator(f'.wb-settings button[data-page="{key}"]')
    btn.click()
    expect(btn).to_have_attribute("aria-current","page")
    p.locator(".app-main .ui-page").last.wait_for()
    if not a.legacy:p.locator(ROOT[key]).first.wait_for()
    p.mouse.move(1,1)
    p.wait_for_timeout(500)


def snap(p,a,key,save):
    p.wait_for_timeout(300)
    info=p.evaluate(SCAN)
    print(key,info["title"],info["buttons"],info["bad"][:3],info["small"][:2],flush=True)
    p.screenshot(path=str(a.out/(key+".png")))
    save[key]=info
    if not a.before and not a.legacy:
        assert info["title"] and info["viewport"]<=1 and info["main"]<=1 and not info["bad"],info


def run(b,a):
    p,nav,cat,calls=prepare(b,a)
    save={}
    try:
        for key in a.pages:
            enter(p,nav,a,key)
            for width in (1390,850,390,320):
                p.set_viewport_size(dict(width=width,height=820 if width>390 else 740))
                snap(p,a,key+"-"+str(width),save)
            assert not cat.errors and not cat.writes and not cat.blocked,(cat.errors,cat.blocked)
        assert len(save)==len(a.pages)*4
        return dict(scenes=save,api=sorted(set(path for path,_ in calls)))
    except Exception:
        print(nav.all_inner_texts(),cat.errors,cat.blocked,calls[-3:],flush=True)
        p.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:p.close()


def main(check=run,extra=None):
    ap=ArgumentParser()
    ap.add_argument("dist",type=Path)
    ap.add_argument("out",type=Path)
    ap.add_argument("--pages",nargs="+",choices=list(ROOT),default=list(ROOT))
    ap.add_argument("--legacy",action="store_true")
    ap.add_argument("--before",action="store_true")
    ap.add_argument("--font",type=int,default=14,choices=(14,18))
    ap.add_argument("--dark",action="store_true")
    ap.add_argument("--reduce",action="store_true")
    a=ap.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.qa=False
    if not __debug__ or a.out.resolve().is_relative_to(a.dist):ap.error("需保留断言及使用独立输出")
    a.out.mkdir(exist_ok=False,parents=True)
    before=S["stamp"](a)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        result=check(b,a)
        b.close()
    assert S["stamp"](a)==before
    for f in (Path(__file__),HERE/"old-scenes.browser.py",extra):
        if f:before["inputs"][f.name]=G["digest"](f)
    shots={f.name:G["digest"](f) for f in sorted(a.out.glob("*.png"))}
    (a.out/"scenes.json").write_text(json.dumps(dict(**before,legacy=a.legacy,prior=a.before,shots=shots,
        mode=[a.font,a.dark,a.reduce],**result),indent=2,ensure_ascii=False),encoding="utf8")


if __name__=="__main__":main()
