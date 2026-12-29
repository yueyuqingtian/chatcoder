"""窄窗右栏可用性抽测：离线合成流程、仓库清单和空白标签，不执行写入或系统 IPC。"""
from pathlib import Path
import json
import runpy
import sys

# 共用夹具解析 dist 与 out，其余检查开关仅由本脚本消费。
options = set(sys.argv[3:])
if options - {"--dark", "--dock", "--strict", "--clear-flow", "--ordinary"}:
    raise ValueError("unknown panel option")
dock, dark, strict = [key in options for key in ("--dock", "--dark", "--strict")]
del sys.argv[3:]

f = runpy.run_path(str(Path(__file__).resolve().parents[1]/"panels"/"panel_fixture.py"))
stamp = "2026-12-01T09:08:07Z"
long_name = "跨设备阅读位置恢复与书签同步 · 时间线回看" + "LongReview_"*12
review = dict(id=91, session_id=30, kind="program", status="running", title=long_name,
              goal="验证一次宽窄切换和恢复。", rationale="先核对阅读位置。", token_used=13450, token_budget=20000,
              progress=dict(done=1,total=2), rework_total=1, resume_count=1, started_at=stamp, updated_at=stamp,
              graph=dict(flows=[dict(key="review",title="验收书签",depends_on=[],nodes=[])]),
              plan_rev=1,last_seq=4,workspace="",isolation="")
node = dict(run_id=98, kind="review", role="检查", key="proof", id=712,title=long_name,
            status="running",agent_id=None, reason="复核长标题", attempt_no=2, rework_round=1, write_scope=[],
            commands=[], inputs=[], acceptance=[], task="检查",token_used=5, verdict=None,
            output=dict(rounds=[dict(round=1,checks_ok=False,outcome="rework",summary=long_name,issues=[]),
                                dict(round=2,checks_ok=True,outcome="passed",summary="可阅读",user_note="保留原文")]))
sample = dict(run=review, flows=[dict(run=dict(review,id=98,parent_run_id=91,package_key="review",title="验收书签"),
                                  nodes=[dict(node,id=711,kind="implement",key="mark",title="完成记录",
                                              status="done",attempt_no=0,output=None),node])])
path = "src/reader/markers/" + "PositionReader_"*12 + ".tsx"
entry = dict(path=path,code="M",old_path=None)
branch = "sample/" + "bookmarks-and-reading-" * 8
state = dict(f["status"](),clean=False,ahead=4,behind=1,branch=branch,unstaged=[entry],
             untracked=[dict(path=f"notes/书签说明-{i}.md",code="?") for i in range(8)])


def api(method,key,args,req):
    if method != "GET":
        return None
    if key == "/api/sessions/30/workflows":
        return [review]
    if key == "/api/workflows/91":
        return sample
    if key == "/api/workflows/91/nodes/review/proof/attempts":
        return [dict(attempt_no=i,status="failed" if i==1 else "running",mode="fresh",started_at=stamp,
                     reason=long_name) for i in (1,2)]
    if key == "/api/git/repos":
        return [dict(rel="",name="青屿",path=f["root"],is_root=True,branch=branch,detached=False,ahead=4,behind=1,changes=9)]
    if key in ("/api/git/status-all","/api/git/status"):
        return state
    if key == "/api/git/diff":
        return dict(path=path,text="@@ -1 +1 @@\n-先前的位置\n+" + long_name + "\n",truncated=False)


flow_gap = """()=>{
 const card=document.querySelector('.chat-panel .tcard-capsule');
 const area=document.querySelector('.chat-panel .message-flow');
 if(!area||!card||!card.offsetWidth||!area.offsetWidth)return null;
 const ar=area.getBoundingClientRect(),cr=card.getBoundingClientRect();
 let max=0, covered=false;
 for (const text of area.querySelectorAll('.turn-user-text')){
   const range=document.createRange();
   range.selectNodeContents(text);
   for(const r of range.getClientRects()){
     const left=Math.max(ar.left,cr.left,r.left),right=Math.min(ar.right,cr.right,r.right);
     const top=Math.max(ar.top,cr.top,r.top),bottom=Math.min(ar.bottom,cr.bottom,r.bottom);
     if(left<right && top<bottom){
       max=Math.max(max,bottom-top);
       covered ||= card.contains(document.elementFromPoint((left+right)/2,(top+bottom)/2));
     }
   }
 }
 return {covered,overlap:Math.round(max),scrollTop:area.scrollTop,scrollEnd:area.scrollHeight-area.scrollTop-area.clientHeight,
   card:[cr.x,cr.y,cr.width,cr.height].map(Math.round),area:[ar.x,ar.y,ar.width,ar.height].map(Math.round)};
}"""

scan = """panel=>{
 const rect=e=>e.getBoundingClientRect(), round=a=>a.map(Math.round);
 const active=panel.querySelector('.rp-content > [role=tabpanel]:not([aria-hidden=true])');
 if (!active) return {error:'no active panel'};
 const frame=rect(active), root=rect(panel);
 const items=[...panel.querySelectorAll('button,input,textarea,select,[tabindex="0"],[role=tab]')]
  .filter(e=>e.offsetHeight&&e.offsetWidth&&!e.matches(':disabled')&&!e.closest('[inert],[aria-hidden=true]'));
 const missed=[],outside=[],narrow=[],masked=[];
 let visible=0;
 for(const e of items){
  const s=getComputedStyle(e); if(s.visibility=='hidden'||Number(s.opacity)==0||s.pointerEvents=='none')continue;
  const b=rect(e),x=b.left+b.width/2,y=b.top+b.height/2;
  const row=[e.getAttribute('aria-label')||e.innerText?.slice(0,18),String(e.className).slice(0,50),round([b.x,b.y,b.width,b.height])];
  if(x<root.left||x>root.right){outside.push(row);continue}
  if(y<root.top||y>root.bottom)continue;
  if(b.width<12||b.height<12)narrow.push(row);
  const hit=document.elementFromPoint(x,y);
  if(!e.contains(hit)){
   let clipped=false;
   for(let a=e.parentElement;a&&a!==panel;a=a.parentElement){
    const r=rect(a),style=getComputedStyle(a);
    if((style.overflowX!='visible'&&(x<r.left||x>r.right))||(style.overflowY!='visible'&&(y<r.top||y>r.bottom))){
      clipped=true;break;
    }
   }
   (clipped?masked:missed).push([...row,String(hit?.className).slice(0,50)]);
  }
  visible++;
 }
 return {active:active.dataset.panelKey,visible,missed,outside,narrow,masked,
   width:window.innerWidth,rootOverflow:document.documentElement.scrollWidth-innerWidth,
   panelOverflow:panel.scrollWidth-panel.clientWidth,contentOverflow:active.scrollWidth-active.clientWidth,
   rect:round([frame.left,frame.top,frame.width,frame.height])};
}"""
keyboard = """()=>{
 const e=document.activeElement,b=e.getBoundingClientRect(),s=getComputedStyle(e);
 return {name:e.getAttribute('aria-label')||String(e.className).slice(0,45),hasPanel:!!e.closest('.app-pane-right'),
  focus:e.matches(':focus-visible'),hit:e.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)),
  outer:!!e.closest('.rp-tabs [role=tab]'),inner:!!e.closest('.wb-browse-tabs [role=tab]'),
  active:document.querySelector('.rp-content > [role=tabpanel]:not([aria-hidden=true])')?.dataset.panelKey,
  title:e.innerText?.slice(0,24),tag:e.tagName,cls:String(e.className).slice(0,65),ring:s.outlineStyle,
  shadow:s.boxShadow!='none',opacity:s.opacity,overflow:e.scrollWidth-e.clientWidth};
}"""


def run():
    report={}
    with f["open_panel"]("workflow",api,ordinary="--ordinary" in options) as env:
        page, panel, out=env.page,env.panel,env.out
        button=f["button"]
        toggle=page.locator(".wc-slot-panel button").first
        page.emulate_media(reduced_motion="reduce")
        if dark:
            page.add_init_script("localStorage.setItem('chatcoder.theme','dark')")
            page.reload(timeout=90000)
            page.locator('html[data-theme="dark"] .wb-shell').wait_for()
            page.wait_for_timeout(350)
            if not page.locator(".chat-panel .message-flow").count():
                page.locator(".sb-session-title").first.click()
            page.locator(".chat-panel .message-flow:not(.is-positioning)").first.wait_for()
            if toggle.get_attribute("aria-expanded")!="true":
                toggle.click()
            page.wait_for_timeout(300)
            if not panel.locator(".wf-run").count():
                row=panel.get_by_role("tab",name="工作流",exact=True)
                if row.count():
                    row.first.click()
                else:
                    env.show("workflow")
        sizes=(1440,) if dock else (640,860)
        rings=[]

        def size(width):
            if dock:
                width=1440
            page.set_viewport_size(dict(width=width,height=660 if width==640 else 780))
            page.wait_for_timeout(400)
            if toggle.get_attribute("aria-expanded")!="true":
                toggle.click()
            panel.wait_for()
            page.wait_for_timeout(380)

        def save(name, target=None):
            tag=f"{name}-{page.viewport_size['width']}"
            page.mouse.move(2,2)
            page.wait_for_timeout(240)
            row=panel.evaluate(scan)
            row["flow"]=page.evaluate(flow_gap)
            report[tag]=row
            page.screenshot(path=str(out/f"{tag}.png"))
            if target is not None:
                page.keyboard.press("Tab")
                target.first.focus()
                row["keys"]=[]
                for n in range(10):
                    if n:
                        page.keyboard.press("Tab")
                    page.wait_for_timeout(85)
                    item=page.evaluate(keyboard)
                    row["keys"].append(item)
                    if item["hasPanel"] and (item["title"]=="暂停" or item["name"]=="更多"):
                        rings.append(item)
                        page.screenshot(path=str(out/f"{tag}-control-{n}.png"))
                    if item["hasPanel"] and item["ring"]=="none" and not item["shadow"]:
                        page.screenshot(path=str(out/f"{tag}-flat-{n}.png"))
                    if not item["hasPanel"] or not item["hit"]:
                        page.screenshot(path=str(out/f"{tag}-key-{n}.png"))
                        break
            print(tag,row.get("rect"),row.get("contentOverflow"),len(row.get("outside",[])),
                  len(row.get("missed",[])),[x["name"] for x in row.get("keys",[]) if not x["hit"]],flush=True)
            (out/"panels.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")

        size(640)
        wf=panel.locator("[role=tabpanel][data-panel-key=workflow]")
        wf.locator(".wf-run").first.wait_for()
        save("workflow",wf.locator(".wf-run"))
        wf.locator(".wf-run").first.click()
        wf.locator(".wf-detail-title").wait_for()
        wf.locator(".wf-detail-goal summary").click()
        wf.locator(".wf-rounds button").click()
        button(wf,"尝试记录 · 2 次").click()
        wf.locator(".wf-attempt").first.wait_for()
        for w in sizes:
            size(w)
            save("review",button(wf,"返回列表"))
        size(640)
        env.show("git")
        git=panel.locator(".wb-git")
        git.locator(".gp-row-main").first.wait_for()
        save("git",git.locator(".gp-branch-btn"))
        git.locator(".gp-row-main").first.click()
        git.locator(".gp-diff").first.wait_for()
        button(git,"自动换行").click()
        for w in sizes:
            size(w)
            save("changes",git.get_by_label("筛选变更文件",exact=True))
        size(640)
        # 初次扫描时部分 Git 行在可滚视口外，移到末行检查真实可达性。
        last=git.locator(".gp-row-main").last
        last.focus()
        page.wait_for_timeout(300)
        save("git-last",last)
        last.focus()
        reverse=[]
        for i in range(40):
            page.keyboard.press("Shift+Tab")
            page.wait_for_timeout(95)
            item=page.evaluate(keyboard)
            if not item["hit"]:
                page.wait_for_timeout(200)
                item=page.evaluate(keyboard)
            reverse.append(item)
            if not item["hit"]:
                page.screenshot(path=str(out/f"git-reverse-{i}.png"))
            if not item["hasPanel"] or item["name"]=="筛选变更文件":
                break
        (out/"reverse.json").write_text(json.dumps(reverse,ensure_ascii=False,indent=2),encoding="utf8")
        print("reverse",len(reverse),[(i,x["name"]) for i,x in enumerate(reverse) if not x["hit"]])
        size(640)
        env.show("browser")
        tabs=panel.locator(".wb-browse-tabs")
        for _ in range(5):
            button(tabs,"新建标签页").click()
        page.wait_for_timeout(350)
        created=page.evaluate(keyboard)
        print("new page focus",created["name"])
        for w in sizes:
            size(w)
            save("browser",tabs.get_by_role("tab").last)
        size(640)
        focus=[]
        for bar in (tabs, panel.locator(".rp-tabs")):
            for operation in ("Home","End"):
                item=bar.locator('[role=tab][aria-selected="true"]').first
                item.press(operation)
                page.wait_for_timeout(350)
                focus.append(page.evaluate(keyboard))
                index=len(focus)
                save("reveal-"+str(index))
        page.keyboard.press("ArrowLeft")
        page.wait_for_timeout(400)
        focus.append(page.evaluate(keyboard))
        save("reveal-5")
        print("tab targets",[(v["name"],v["hit"],v["ring"]) for v in focus])
        (out/"tabs.json").write_text(json.dumps(focus,ensure_ascii=False,indent=2),encoding="utf8")
        assert all(v["hit"] and v["hasPanel"] for v in focus)
        if "--clear-flow" in options:
            measured=[r["flow"] for r in report.values() if r.get("flow")]
            assert measured and not any(r["covered"] for r in measured), "message text under capsule"
        if strict:
            assert all(x["focus"] and x["inner"] for x in focus[:2]), "inner keyboard focus"
            assert all(x["focus"] and x["outer"] for x in focus[2:]), "outer keyboard focus"
            assert [x["active"] for x in focus[2:]] == ["workflow","browser","git"]
            assert created["name"]=="网址", created
            assert any(x["title"]=="暂停" for x in rings), "pause control missing"
            assert any(x["name"]=="更多" for x in rings), "more control missing"
            assert all(x["ring"]=="solid" and x["hit"] for x in rings), rings
            assert all(not r["rootOverflow"] and r["contentOverflow"]<=1 for r in report.values())
        assert page.locator("webview").count()==0
        assert not any(not item["hit"] for item in reverse), "reverse focus hidden"
        assert not any(m!="GET" for m,_,_ in env.requests)


if __name__ == "__main__":
    run()
