"""设置命令索引：菜单译名、页面标题、旧名称和既有关键词。离线浏览器只读普通前端。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
from playwright.sync_api import sync_playwright,expect
import json,re,runpy

if not __debug__:raise SystemExit("不得关闭断言")
HERE=Path(__file__).resolve().parent
COMMON=runpy.run_path(str(HERE/"ordinary-gate.py"))
BASE=runpy.run_path(str(HERE.parent/"workbench.browser.py"))
# 既有设置索引、中文/英文菜单与页头、至少一个既有关键词，不从待测构建回填预期。
ROWS=[
    ["general","常规","常规","General","常规","General","关键词"],
    ["appearance","外观","外观","Appearance","外观","Appearance","面板"],
    ["pets","宠物","宠物","Pets","宠物","Pets","胶囊"],
    ["desktop","电脑操控","电脑操控","Computer Use","电脑操控","Computer Use","recipe"],
    ["models","模型设置","模型管理","Models","模型管理","Model Management","推理"],
    ["memory","记忆","记忆","Memory","记忆","Memory","entries"],
    ["extensions","拓展","拓展","Extensions","拓展","Extensions","slot"],
    ["subagents","智能体","智能体","Agents","智能体","Agents","操控"],
    ["workflows","工作流","工作流","Workflows","工作流","Workflows","运行时"],
    ["collaboration","协作模式","协作模式","Collaboration","协作模式","Collaboration","上下文"],
    ["rules","AI 规则","AI 规则","AI Rules","AI 规则","AI Rules","命令"],
    ["hooks","钩子","钩子","Hooks","钩子","Hooks","回调"],
    ["policy","执行策略","执行策略","Execution Policy","执行策略","Execution Policy","ask"],
    ["scheduled","自动化","自动化","Automations","自动化","Automations","任务"],
    ["usage","使用统计","使用统计","Usage Stats","使用统计","Usage Stats","context"],
    ["index","索引库","索引库","Index Library","索引库","Index Library","代码探索"],
    ["worktrees","工作树","工作树","Worktrees","工作树","Worktrees","git"],
    ["diagnostics","诊断","诊断","Diagnostics","诊断","Diagnostics","checkpoint"],
    ["archive","归档恢复","归档恢复","Archive","归档恢复","Archive","restore"],
    ["about","关于","关于","About","关于","About","信息"],
    ["playground","嗒嗒乐园","嗒嗒乐园","Dada's Playground","嗒嗒乐园","Dada's Playground","playground"],
]
OPTIONS="""rows=>rows.map(el=>({
 id:el.id,label:el.querySelector('.cmd-center-item-label')?.textContent,
 hint:el.querySelector('.cmd-center-item-hint')?.textContent,
 selected:el.getAttribute('aria-selected')==='true'
}))"""


def inspect(browser,a,legacy,en):
    p=browser.new_page(viewport=dict(width=1390,height=820),reduced_motion="reduce",service_workers="block")
    p.set_default_timeout(8000)
    tag=("legacy" if legacy else "vue")+("-en" if en else "-zh")
    errors=[]
    missing=[]
    tested=0
    visited=[]
    def serve(r):
        url=urlsplit(r.request.url)
        if url.hostname!="local.ui" or r.request.method!="GET":
            errors.append("unexpected request");return r.abort()
        if url.path.startswith("/api/"):return r.fulfill(json=BASE["api"](url.path,False))
        item=(a.dist/unquote(url.path.lstrip("/"))).resolve()
        return r.fulfill(path=item) if item.is_relative_to(a.dist) and item.is_file() else r.abort()
    p.route(re.compile("^https?://"),serve)
    p.route_web_socket(re.compile("^wss?://"),lambda ws:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:125]))
    prefs=json.dumps(dict(language="en" if en else "zh",globalFontSize=18))
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(prefs)+");")
    p.goto("https://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.wait_for()
    field=p.locator(".cmd-center input[role=combobox]")
    entries=p.locator(".cmd-center-list [role=option]")
    hint="Settings" if en else "设置"
    def open_search():
        p.keyboard.press("Control+k")
        expect(field).to_be_focused()
        expect(field).to_have_value("")
    def query(word,target):
        field.fill(word)
        options=entries.evaluate_all(OPTIONS)
        hits=[row for row in options if row["label"]==target and row["hint"]==hint]
        return options,hits
    try:
        open_search()
        for key,old,zh,english,title,title_en,alias in ROWS:
            target=english if en else zh
            for word in dict.fromkeys((old,zh,english,title,title_en,alias)):
                options,hits=query(word,target)
                tested+=1
                if len(hits)!=1:missing.append([key,word])
                if key=="models" and word==target:p.screenshot(path=str(a.out/(tag+"-find.png")))
        print(tag,"checked",tested,"misses",len(missing),missing[:6],flush=True)
        if not a.observe:
            assert not missing,missing[:6]
            # 真实按键选择，验证导航和内容落在同一页；git 有两项，走向下键。
            for key,word in [("models","Model Management" if not en else "模型管理"),("worktrees","git"),
                             ("usage","token"),("extensions","slot"),("about","版本")]:
                row=next(r for r in ROWS if r[0]==key)
                wanted=row[3 if en else 2]
                options,hits=query(word,wanted)
                assert len(hits)==1,(key,options)
                for _ in options:
                    if field.get_attribute("aria-activedescendant")==hits[0]["id"]:break
                    field.press("ArrowDown")
                expect(field).to_have_attribute("aria-activedescendant",hits[0]["id"])
                field.press("Enter")
                field.wait_for(state="hidden")
                nav=p.locator(".settings-sidebar .sb-list button.sb-nav-item" if legacy else ".wb-settings button[data-page]")
                expect(nav).to_have_count(21)
                selected=nav.locator("xpath=self::*[@aria-current='page']")
                expect(selected).to_have_text(wanted)
                expect(p.locator(".app-main .ui-page-title").last).to_have_text(row[5 if en else 4])
                p.locator(".settings-loading").wait_for(state="hidden")
                p.wait_for_function("()=>document.querySelector('.app-main .ui-page-cards')?.children.length>0")
                expect(p.locator(".settings-load-problem")).to_have_count(0)
                assert p.evaluate("()=>document.documentElement.scrollWidth<=innerWidth+1")
                visited.append(key)
                if key=="models":p.screenshot(path=str(a.out/(tag+"-models.png")))
                open_search()
            field.press("Escape")
            field.wait_for(state="hidden")
        assert not errors,errors
        return dict(tested=tested,missing=missing,visited=visited)
    except Exception:
        p.screenshot(path=str(a.out/(tag+"-failure.png")))
        print(tag,errors[:3],visited,flush=True)
        raise
    finally:
        p.close()


def stamp(dist):
    files=(HERE/"ordinary-gate.py",Path(__file__).resolve(),HERE.parent/"workbench.browser.py")
    return dict(build=COMMON["manifest"](dist),inputs={f.name:COMMON["digest"](f) for f in files})


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--observe",action="store_true",help="仅作为旧版搜索未命中诊断，不作通过依据")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(parents=True,exist_ok=False)
    before=stamp(a.dist)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        results=[inspect(b,a,legacy,en) for legacy in (False,True) for en in (False,True)]
        b.close()
    assert before==stamp(a.dist)
    shots={p.name:COMMON["digest"](p) for p in sorted(a.out.glob("*.png"))}
    assert len(shots)==(4 if a.observe else 8)
    (a.out/"search.json").write_text(json.dumps(dict(**before,results=results,shots=shots,observe=a.observe),
        ensure_ascii=False,indent=2),encoding="utf8")
