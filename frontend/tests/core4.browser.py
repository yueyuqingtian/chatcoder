"""plan-core4-1228。使用独立构建的 Vue 正式组件走查，拦截所有非本地请求。"""
from pathlib import Path
from urllib.parse import urlsplit, unquote, parse_qs
import sys, re, json
from playwright.sync_api import sync_playwright, expect

out=Path(__file__).resolve().parents[2]/"tmp/core4-1228"
dist=Path((out/"test-dist.txt").read_text(encoding="utf-8"))
stamp="2026-12-01T09:08:07Z"
paths=["src/index.ts","src/配置 文件.ts","src/lib/renderer-utils.ts","src/shell.ts","docs/说明.md"]+[f"pages/settings/选项{i}.vue" for i in range(75)]
files=[dict(path=path,code="M",additions=1,deletions=1) for path in paths]
record=dict(sha="a"*40,short="aaaaaaa",author="示例作者",date=stamp,subject="优化文件预览与路径导航",parents=[],refs=[dict(name="main",kind="head")])
stats=dict(files=files,additions=80,deletions=80)
def patch(path):
    return {"path":path,"text":f"diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n@@ -4 +4 @@\n-const max = 0;\n+const max = {paths.index(path)+1};\n@@ -8 +8 @@\n-old text\n+修订第 {paths.index(path)+1} 项\n","truncated":False,"binary":False,"new":False}

pressed=[]
def api(path,args,method,req):
    if path=="/api/turns/sessions/1/usage":
        return dict(total=78500 if pressed else 902600,context_window=1000000,source="est_after_compact" if pressed else "api_last",avg_cache_hit_rate=67)
    if path=="/api/sessions/1/compact":
        assert method=="POST"
        pressed.append(True)
        return dict(ok=True,summary_message_id=115,post_compact_tokens=78500,context_window=1000000)
    if path=="/api/sessions/1/compactions/sample/messages":
        start=int(args.get("char_offset",0))
        size=int(args.get("page_size",20))
        pg=int(args.get("page",1))
        count=21
        records=[]
        for n in range(count):
            text="核对第 "+str(n+1)+" 条记录"
            if n==0:text="检查工作区的上下文预算"
            if n==1:text="检查文件 src/utils/原文.ts\n"+"正文🧭"*1800+"最后的注释保留"
            records.append(dict(id=n+1,message_id=n+1,session_id=1,compaction_id="sample",turn_id=int(n/3)+1,
                sender_type="agent" if n%2 else "user",msg_type="tool_result" if n%2 else "text",
                text=text,total_chars=len(text),tool_name="fs_read" if n%2 else "",file_paths="src/utils/原文.ts" if n==1 else ""))
        for k,v in [("q","text"),("file","file_paths"),("tool","tool_name"),("sender_type","sender_type")]:
            if args.get(k):records=[item for item in records if args[k] in item[v]]
        if args.get("message_id"):records=[item for item in records if item["id"]==int(args["message_id"])]
        for r in records:
            if args.get("q") and not args.get("message_id"):start=max(0,r["text"].index(args["q"])-80)
            end=start+int(args.get("char_limit",1600))
            r.update(char_offset=start,text=r["text"][start:end],truncated=end<r["total_chars"],
                next_char_offset=end if end<r["total_chars"] else None)
        return dict(items=records[(pg-1)*size:pg*size],total=len(records),page=pg,page_size=size,total_pages=(len(records)+size-1)//size)
    if path=="/api/git/repos":
        return [dict(rel="",name="core",is_root=True,branch="main",detached=False,changes=0)]
    if path=="/api/git/status":
        return dict(branch="main",state="normal",clean=False,staged=[],unstaged=files[:6],untracked=[],conflicts=[],ahead=0,behind=0)
    if path=="/api/git/log":return [record]
    if path=="/api/git/commit":
        global detail_attempt
        detail_attempt+=1
        if detail_attempt==1:return {}
        return dict(record,**stats,merge=False,email="",message="优化文件预览与路径导航\n\n窄栏中保留当前文件的选中位置。")
    if path=="/api/git/branches":
        return dict(local=[dict(name="main",date=stamp,current=True)]+[dict(name=f"work/issue-{i}",date=stamp) for i in range(50)],remote=[])
    if path in ("/api/git/commit/diff","/api/git/diff"):return patch(args["path"])
    if path=="/api/git/stashes":return [dict(ref="stash@{0}",index=0,message="调整工作区文件预览样式",date=stamp,sha="b"*40,branch="main")]
    if path=="/api/git/stash/show":
        assert args["sha"]=="b"*40
        if "path" in args:return patch(args["path"])
        return dict(stats,ref="stash@{0}",index=0,stat="",patch="" if args.get("files_only") else "".join(patch(f)["text"] for f in paths))
    if path=="/api/projects/1/read-file":
        return dict(path="table.csv",content="项目,进度,负责人,更新时间\n"+"\n".join(f"项目{i},完成,小林,12 月 28 日" for i in range(100)),size=1600,truncated=False,language="csv")
    if path=="/api/batch":
        return dict(results=[dict(id=p["id"],ok=False,status=404,error=dict(code="route_unavailable")) for p in req.post_data_json["requests"]])
    if path.startswith("/api/turns/sessions/"):
        if path.endswith("products"):return dict(files=["task-"+path.split("/")[4]+".txt"])
        return []
    raise ValueError((method,path))

def open_view(browser,view,width=320,height=740,theme="light",respond=api):
    global detail_attempt
    detail_attempt=0
    page=browser.new_page(viewport={"width":width,"height":height},service_workers="block")
    if view=="quota":
        page.add_init_script("""const originalSetInterval=window.setInterval.bind(window);
          window.setInterval=(cb,ms,...rest)=>{if(ms===60000)window.__tickQuota=cb;
          return originalSetInterval(cb,ms,...rest);};""")
    errors=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    page.on("console",lambda m:errors.append(m.text[:220]) if m.type=="error" else None)
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui":
            errors.append("外部请求被拦截 "+str(u.hostname))
            return r.abort()
        if u.path.startswith("/api/"):
            args={k:v[-1] for k,v in parse_qs(u.query).items()}
            try: return r.fulfill(json=respond(u.path,args,req.method,req))
            except Exception as e:
                errors.append(str(e))
                return r.abort()
        target=(dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=target) if target.is_relative_to(dist) and target.is_file() else r.abort()
    page.route(re.compile("^https?://"),route)
    page.route_web_socket(re.compile("^wss?://"),lambda s:errors.append("意外的长连接"))
    page.set_default_timeout(5500)
    page.goto(f"https://local.ui/tests/core4.html?view={view}&theme={theme}",timeout=60000)
    # 独立页面仅包含右栏，视口宽度即为面板宽度，无需给主会话留出 420 像素。
    page.add_style_tag(content="#panel.app-pane-right{max-width:100%;border:none;}")
    page.evaluate("async()=>{await document.fonts.ready;return true;}")
    return page,errors

def shot(page,name):
    print("截图",name,flush=True)
    page.mouse.move(2,2)
    page.evaluate("""async()=>{await document.fonts.ready;
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        const work=document.getAnimations().filter(a=>a.playState==="running" && a.effect.getComputedTiming().endTime<=600);
        await Promise.race([Promise.allSettled(work.map(a=>a.finished)),new Promise(ok=>setTimeout(ok,680))]);}""")
    # plan-core4-1228：只在完整截图写入后替换文件，测试中断不能留下一张全空图片。
    import os
    data=page.screenshot(type="png",caret="hide",timeout=10000)
    assert data.startswith(b"\x89PNG") and b"IEND" in data[-12:]
    pending=out/f"{name}.png.part"
    with pending.open("wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    pending.replace(out/f"{name}.png")
    width=page.locator("#panel").evaluate("e=>e.scrollWidth-e.clientWidth")
    assert width<=1,(name,width)

def inspector(browser,view,width,theme):
    pressed.clear()
    page,errors=open_view(browser,view,width,820 if view=="compact" else 740,theme)
    def tab(name):return page.get_by_role("tab",name=re.compile("^"+name+r"(?:\s*\d+)?$"))
    def button(name):return page.get_by_role("button",name=name,exact=True)
    def rows(selector):return page.locator(selector)
    def sticky(selector,container):
        diff=rows(selector).first.evaluate("""(e,c)=>{const box=e.closest(c);box.scrollTop=248;
        return [e.getBoundingClientRect().top-box.getBoundingClientRect().top,box.scrollTop,getComputedStyle(e).backgroundColor]}""",container)
        assert abs(diff[0])<1 and diff[1]>100 and not diff[2].endswith(", 0)"),(selector,diff)
        print("吸顶偏移",selector,diff)
    try:
        if view=="compact":
            button("上下文容量 90%").click()
            expect(button("手动压缩")).to_be_visible()
            shot(page,f"usage-{width}")
            button("手动压缩").click()
            expect(button("上下文容量 8%")).to_be_visible()
            assert len(pressed)==1
            page.keyboard.press("Escape")
            expect(button("手动压缩")).to_be_hidden()
            page.locator(".ncc-head").click()
            expect(page.get_by_text("共 21 条",exact=True)).to_be_visible()
            button("查看压缩摘要").click()
            expect(page.get_by_text("当前进度",exact=True)).to_be_visible()
            shot(page,f"compact-initial-{width}")
            button("下一页").click()
            expect(page.get_by_text("核对第 21 条记录",exact=True)).to_be_visible()
            button("上一页").click()
            button("筛选").click()
            page.get_by_label("按文件筛选").fill("原文.ts")
            expect(page.get_by_text("共 1 条",exact=True)).to_be_visible()
            page.get_by_label("搜索压缩原文").fill("检查文件")
            expect(page.get_by_text("共 1 条",exact=True)).to_be_visible()
            shot(page,f"compact-{width}")
            button("查看全文").click()
            button("下一段").click()
            expect(page.locator(".ncc-originals")).to_contain_text("最后的注释保留")
            button("上一段").click()
            expect(page.locator(".ncc-originals")).to_contain_text("检查文件")
            button("返回列表").click()
            page.get_by_label("搜索压缩原文").fill("最后的注释保留")
            expect(page.locator(".ncc-originals mark")).to_have_text("最后的注释保留")
            assert "�" not in page.locator(".ncc-originals").inner_text()
            button("查看全文").click()
            expect(button("上一段")).to_be_enabled()
            expect(button("下一段")).to_be_disabled()
            expect(page.locator(".ncc-originals mark")).to_be_in_viewport()
            expect(page.locator(".ncc-pages span")).to_have_text("3 / 3")
            shot(page,f"compact-hit-{width}")
            button("上一段").click()
            expect(page.locator(".ncc-pages span")).to_have_text("2 / 3")
            button("上一段").click()
            expect(page.locator(".ncc-pages span")).to_have_text("1 / 3")
            expect(page.locator(".ncc-originals")).to_contain_text("检查文件")
            button("下一段").click()
            expect(page.locator(".ncc-pages span")).to_have_text("2 / 3")
            button("下一段").click()
            expect(page.locator(".ncc-originals mark")).to_have_text("最后的注释保留")
            button("返回列表").click()
            button("清空筛选").click()
            expect(page.get_by_text("共 21 条",exact=True)).to_be_visible()
            shot(page,f"compact-list-{width}")
        elif view=="error":
            expect(page.get_by_role("alert")).to_contain_text("压缩未完成")
            shot(page,f"compact-error-{width}")
        elif view=="git":
            def reverse(selector):
                lines=rows(selector)
                for i in [4,0,1,0]:
                    print(selector,i,flush=True)
                    lines.nth(i).click()
                    card=lines.nth(i).locator("../.." if "row-wrap" in selector else "..").locator(".gp-diff")
                    expect(card).to_contain_text(f"修订第 {i+1} 项")
                    expect(rows(".gp-diff")).to_have_count(1)
                    expect(lines.nth(i)).to_have_attribute("aria-expanded","true")
                if selector==".gp-cv-file":
                    shot(page,f"history-before-{width}")
                    pos=page.evaluate("""()=>[document.querySelector('.gp-cv-nav').getBoundingClientRect().bottom,
                        document.querySelector('.gp-cv-file.is-active').getBoundingClientRect().top,
                        document.querySelector('.gp-diff').getBoundingClientRect().top]""")
                    print("吸顶下沿、文件及差异顶部",pos,flush=True)
                    assert pos[0]<=pos[1]<pos[2]<630,pos
                rows("summary").click()
                button("并排对比").click()
                expect(rows(".gp-diff")).to_have_attribute("data-split","true")
                page.keyboard.press("Escape")
                expect(rows("details[open]")).to_have_count(0)
                rows("summary").click()
                page.mouse.click(3,3)
                expect(rows("details[open]")).to_have_count(0)
            expect(rows(".gp-row-wrap")).to_have_count(6)
            reverse(".gp-row-wrap .gp-row-main")
            tab("历史").click()
            rows(".gp-hist-row").click()
            button("重试").click()
            reverse(".gp-cv-file")
            rows("summary").click()
            button("单栏对比").click()
            page.keyboard.press("Escape")
            shot(page,f"history-{width}")
            sticky(".gp-cv-nav",".gp-history")
            rows(".wb-git-more button").click()
            rows(".gp-cv-file").nth(74).click()
            expect(rows(".gp-diff")).to_contain_text("修订第 75 项")
            shot(page,f"history-last-{width}")
            tab("分支").click()
            expect(rows(".gp-list-row")).to_have_count(51)
            sticky(".gp-group-head",".gp-subview-scroll")
            tab("贮藏").click()
            rows(".gp-stash-toggle").click()
            reverse(".gp-stash-files .gp-cv-file")
            shot(page,f"stash-{width}")
            button("查看全部差异").click()
            expect(rows(".gp-diff")).to_contain_text("修订第 2 项")
            button("刷新贮藏列表").click()
            expect(rows(".wb-git-diff")).to_have_count(0)
        elif view=="csv":
            expect(rows(".ni-delimited th")).to_have_count(4)
            sticky(".ni-delimited th",".ni-scroll")
            shot(page,f"csv-{width}")
        elif view=="workflow":
            rows(".wf-drift-file button").nth(4).click()
            expect(rows(".wf-drift-file").nth(4).locator(".wf-workspace-diff")).to_contain_text("retry")
            rows(".wf-drift-file button").first.click()
            expect(rows(".wf-drift-file").first.locator(".wf-workspace-diff")).to_contain_text("retry")
            button("工作流操作的更多操作").click()
            item=page.get_by_text("放弃…",exact=True)
            expect(item).to_be_visible()
            shot(page,f"review-{width}")
            page.keyboard.press("Escape")
            expect(item).to_be_hidden()
        elif view=="detail":
            button("工作流详情").click()
            detail=rows(".subagent-wf-detail")
            expect(detail).to_be_visible()
            shot(page,f"workflow-{width}")
            assert detail.evaluate("e=>e.getBoundingClientRect().bottom>150 && !e.closest('.wb-agent-top') && e.getBoundingClientRect().right<=innerWidth+1")
            button("尝试记录 · 2 次").click()
            expect(detail).to_contain_text("暂无记录")
            page.keyboard.press("Escape")
            expect(detail).to_be_hidden()
            button("工作流详情").click()
            page.mouse.click(10,670)
            expect(detail).to_be_hidden()
        elif view=="summary":
            expect(rows(".ts-overview")).to_contain_text("上次开发")
            rows(".ts-index [role=tab]").nth(1).click()
            page.evaluate("switchSession(2)")
            expect(rows(".ts-overview")).to_contain_text("本次审阅")
            expect(rows(".ts-panel")).not_to_contain_text("task-1")
        assert not errors,errors
        print(view,width,theme,"通过",flush=True)
    except Exception:
        print("页面诊断",view,errors,page.locator("body").inner_text()[:300],flush=True)
        page.screenshot(path=out/f"failed-{view}.png")
        raise
    finally:page.close()

if __name__=="__main__":
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for view in sys.argv[1:] or ["git","workflow","detail","csv","summary"]:
            for w,theme in [(320,"light"),(442,"dark")]:inspector(browser,view,w,theme)
        browser.close()
