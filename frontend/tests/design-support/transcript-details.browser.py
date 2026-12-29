"""消息原生入口的文件/子任务/提问视觉回归。只读合成卡片，不执行任何按钮回调。"""
from argparse import ArgumentParser
from pathlib import Path
from datetime import datetime,timezone,timedelta
import json
import sys

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"message-cards"))
from card_fixture import cards,btn,msg,turn,expect

role="版本回归与多语言排版文档检查顾问 · 第二次确认"
long_task="核对所有章节的阅读位置恢复与多账号同步，补齐宽窄无障碍检查清单"
failure="无法取得分析步骤。"+"请核对示例的输入和离线准备是否齐全。"*10
prompt="可以使用 **简明 `标题`** 吗？\n<em>不解析标签</em>\nA. 保留默认\nB. 缩短标题，后续再分析。"
filename="阅读章节导航_超长命名_"+("CrossPlatformIndex"*5)+"_重启验证末尾.theme.vue"
files=[dict(path="src/sample/%04d.ts"%i,action="deleted" if i==1 else "modified",additions=3,deletions=2)
       for i in range(1007)]
files[-1]["path"]="src/示例/"+"嵌套目录/"*16+filename
history=[msg(1,"text","整理目录，检查样稿。","user")]
snapshots,issues={},{}


def spawn(key,ok,result,title):
    n=len(history)+1
    history.append(msg(n,"tool_call","",call_key=key,tool="spawn_subagent",args={"task_title":title}))
    history.append(msg(n+1,"tool_result","",call_key=key,tool="spawn_subagent",ok=ok,output=result))


spawn("call-a",True,"Subagent #42 started","探索："+long_task)
spawn("call-b",True,"Subagent #43 started","等待同组成员，准备第二阶段检查")
spawn("call-c",False,failure,"未派发的合成任务")
history.append(msg(len(history)+1,"text","[子会话汇报]「校对图文阅读」提问（question_id=sample）："+prompt,
    "system",subsession_report=True,subsession_id=499,question_id="sample",
    mailbox={"kind":"subsession_question","source_session_id":499,"question_id":"sample"}))
history.extend([
    msg(len(history)+1,"text","另外，对照这份文件清单。","user",value=2),
    msg(len(history)+2,"text","变更清单已生成。",value=2),
])
now=datetime.now(timezone.utc).isoformat()
test_turns=[dict(turn(),started_at=(datetime.now(timezone.utc)-timedelta(seconds=28)).isoformat(),completed_at=now),
           dict(turn(2),started_at=now,completed_at=now)]


def extra(path,query):
    if path.endswith("/30002/changes"):return files
    if path.endswith("/latest-change-turn"):return {"turn_id":None}
    if path=="/api/turns/sessions/30/subagents":
        return [dict(agent_id=n,name=name,status=status,turn_id=30001,turn_status="completed",
                     spawn_message_id=300000+call,message_count=1,subagent_profile_name=role)
                for n,name,status,call in ((42,long_task,"running",2),(43,"等待同组成员","pending",4))]


style="""e=>{
 const s=getComputedStyle(e),r=e.getBoundingClientRect(),cap=n=>{
   const q=getComputedStyle(n);
   return {outline:q.outlineStyle,width:q.outlineWidth,shadow:q.boxShadow,border:q.borderColor,opacity:q.opacity};
 };
 return {w:Math.round(r.width),h:Math.round(r.height),x:Math.round(r.left),y:Math.round(r.top),
  scrollW:e.scrollWidth,clientW:e.clientWidth,focus:e.matches(':focus-visible'),
  hit:e.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)),
  current:e===document.activeElement,scheme:document.documentElement.dataset.theme,
  outline:s.outlineStyle,line:s.lineHeight,font:s.fontSize,ink:s.color,weight:s.fontWeight,
  style:cap(e),edge:[...e.querySelectorAll('.n-input__border,.n-input__state-border')].map(cap)};
}"""


def run(args):
    # 共用不可联网夹具只接收最初的 dist/out，差异仅由本测试看见。
    sys.argv[:]=[sys.argv[0],str(args.dist),str(args.out)]
    txt=history if args.scene=="cards" else [msg(1,"text","对照一千余个文件变更。","user"),msg(2,"text","变更清单已生成。")]
    def case_api(path,query):
        return extra(path,query) if args.scene=="cards" else files if path.endswith("/30001/changes") else {"turn_id":None} if path.endswith("/latest-change-turn") else None
    with cards(txt,case_api,test_turns if args.scene=="cards" else [turn()]) as c:
        p=c.page
        if args.theme=="dark" or args.large:
            p.evaluate("""cfg=>{
              localStorage.setItem('chatcoder.theme',cfg.theme);
              localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:cfg.size}));
            }""",dict(theme=args.theme,size=18 if args.large else 14))
            p.reload(wait_until="domcontentloaded")
            p.locator(".sb-session-title").first.click()
        def size(w,h):
            p.set_viewport_size(dict(width=w,height=h))
            p.wait_for_timeout(190)

        def save(name,lectures,shot=False):
            states={k:node.evaluate(style) for k,node in lectures.items()}
            snapshots[name]=states
            if shot:p.screenshot(path=str(c.out/(name+".png")))
            print(name,[(k,s["h"],s["clientW"],s["hit"]) for k,s in states.items()],flush=True)
            (c.out/"transcript.json").write_text(json.dumps(dict(rows=snapshots,issues=issues),ensure_ascii=False,indent=2),encoding="utf8")
            return states

        if args.scene=="cards":
            work=p.locator("[data-extra=agent]")
            p.locator(".chat-panel .message-flow").evaluate("e=>e.scrollTop=0")
            p.wait_for_timeout(400)
            if not work.count():
                band=p.locator(".turn-worktime-label").first
                if band.is_visible():band.click()
                for item in p.locator(".tc-process-head[aria-expanded=false]").all():
                    if item.is_visible():item.click()
            q=p.locator("[data-extra=question]")
            q.wait_for()
            expect(work).to_have_count(3)
            expect(work.last).to_contain_text("派发失败")
            expect(work.first).to_contain_text(role)
            expect(work.nth(1)).to_contain_text("待开始")
            for w,h in ((1440,900),(960,640),(640,660),(430,620)):
                size(w,h)
                if args.hover:
                    # 真实向上滚动明确进入回看；只调用定位 API 会保持跟随，被下一次吸底带走。
                    p.locator(".message-flow").first.hover()
                    p.mouse.wheel(0,-740)
                    p.wait_for_timeout(260)
                work.first.scroll_into_view_if_needed()
                if args.hover:
                    work.first.hover()
                    p.wait_for_timeout(240)
                    assert work.first.evaluate('e=>e.matches(":hover")'),w
                save("agent-"+str(w),{"running":work.first,"wait":work.nth(1),"failure":work.last,
                                      "role":work.first.locator(".sa-role-pill"),"status":work.first.locator(".sa-state")},
                                     shot=True)
                if args.strict and not work.first.locator(".sa-role-pill").is_visible():
                    issues["agent-role-"+str(w)]="角色标识消失"
                if not work.first.evaluate("e=>e.scrollWidth<=e.clientWidth+1"):
                    issues["agent-"+str(w)]="卡片横向裁切"
            size(640,660)
            q.press("Enter")
            expect(q).to_have_attribute("aria-expanded","true")
            expect(p.locator(".tc-sq-body strong code")).to_have_text("标题")
            expect(p.locator(".tc-sq-body em")).to_have_count(0)
            expect(p.locator(".tc-sq-body")).to_contain_text("B. 缩短标题")
            q.scroll_into_view_if_needed()
            save("question-open",{"question":q,"copy":p.locator(".tc-sq-body")},True)
            if args.strict:
                assert q.evaluate("e=>e===document.activeElement && getComputedStyle(e).outlineStyle==='solid'")
                assert p.locator(".tc-sq-body").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
            p.keyboard.press("Tab")
            jump=btn(p,"前往子会话")
            if not jump.evaluate("e=>e===document.activeElement"):issues["question-tab"]="未到下级入口"
            p.keyboard.press("Shift+Tab")
            if not q.evaluate("e=>e===document.activeElement"):issues["question-reverse"]="没回提问按钮"
            p.keyboard.press("Space")
            expect(q).to_have_attribute("aria-expanded","false")
            # 折叠开始即禁用命中与辅助阅读，动画终了才卸载。检查真实卸载，不把第一帧误判成失败。
            assert q.evaluate("""e=>{
                const body=e.closest(".tc-sq")?.querySelector(".tc-sq-body");
                return !body||Boolean(body.closest(".tc-collapse[aria-hidden=true] .tc-collapse-inner[inert]"));
            }""")
            expect(p.locator(".tc-sq-body")).to_have_count(0,timeout=1500)
            expect(q).to_be_focused()
            save("question-closed",{"question":q},True)

        else:
            metrics=p.locator(".tcc-card")
            head=btn(metrics,"展开本轮文件变更")
            size(640,660)
            head.press("Enter")
            shell=p.locator("[data-extra=files]")
            table=shell.locator(".tcc-row")
            expect(table).to_have_count(5)
            expect(metrics.locator(".tcc-count")).to_have_text("1007 个文件已更改")
            expect(metrics.locator(".tcc-head .tcc-add")).to_have_text("+3021")
            expect(metrics.locator(".tcc-head .tcc-del")).to_have_text("-2014")
            expect(btn(metrics,"撤销")).to_be_disabled()
            expect(btn(table.nth(1),"打开")).to_have_count(0)
            save("totals",{"total":metrics.locator(".tcc-count"),"delta":metrics.locator(".tcc-head .tcc-stat"),
                           "undo":btn(metrics,"撤销"),"row":table.first},True)
            switch=btn(table.first,"选择打开方式：0000.ts")
            switch.press("Enter")
            expect(p.get_by_text("复制相对路径",exact=True)).to_be_visible()
            p.keyboard.press("Escape")
            expect(p.get_by_text("复制相对路径",exact=True)).not_to_be_visible()
            if not switch.evaluate("e=>e===document.activeElement"):issues["file-action-menu"]="关闭未回相邻操作键"
            more=btn(shell,"展开其余 1002 个文件")
            more.press("Enter")
            expect(table).to_have_count(20)
            search=p.get_by_role("textbox",name="筛选本轮变更")
            search.fill("重启验证末尾")
            expect(table).to_have_count(1)
            search.scroll_into_view_if_needed()
            search.focus()
            focusfield=save("file-search-focus",{"field":shell.locator(".n-input"),"input":search,
                                                 "row":table.first},True)
            if args.strict:
                f=focusfield["field"]
                assert f["style"]["outline"]=="solid" and f["style"]["width"]=="2px"
                assert all(v["shadow"]=="none" and v["border"]=="rgba(0, 0, 0, 0)" for v in f["edge"]),f
            name=table.first.locator(".tcc-name")
            expect(name).to_have_text(filename)
            path=btn(table.first,"查看文件："+filename)
            p.keyboard.press("Tab")
            if path.evaluate("e=>e!==document.activeElement"):path.focus()
            p.wait_for_timeout(520)
            note=p.get_by_text(files[-1]["path"],exact=True)
            if not note.is_visible():issues["path-note"]="完整路径的聚焦提示不可见"
            save("full-path",{"path":path,"label":name},True)
            p.keyboard.press("Escape")
            expect(note).not_to_be_visible()
            if not path.evaluate("e=>e===document.activeElement"):issues["path-dismiss"]="收提示时焦点丢失"
            for w,h in ((960,640),(640,660),(430,620)):
                size(w,h)
                expect(name).to_have_text(filename)
                states=save("file-"+str(w),{"path":path,"label":name,"row":table.first,
                                           "shell":shell},True)
                if states["shell"]["scrollW"]>states["shell"]["clientW"]+1:issues["file-"+str(w)]="文件列表横溢"
                tail=path.locator(".wb-file-name-tail")
                if args.strict:
                    expect(tail).to_have_text(filename[-12:])
                    assert tail.evaluate("""e=>{
                      const b=e.getBoundingClientRect(),n=e.firstChild, r=document.createRange();
                      r.setStart(n,n.length-4);r.setEnd(n,n.length);
                      const ink=r.getBoundingClientRect();
                      return ink.width>0&&ink.left>=b.left-1&&ink.right<=b.right+1;
                    }"""),"扩展名尾部被切"
            btn(shell,"收起").press("Enter")
            expect(table).to_have_count(5)
            head=btn(metrics,"收起本轮文件变更")
            head.press("Enter")
            expect(table).to_have_count(0)
            head=btn(metrics,"展开本轮文件变更")
            if not head.evaluate("e=>e===document.activeElement"):issues["file-collapse"]="收起焦点失去"
        (c.out/"transcript.json").write_text(json.dumps(dict(rows=snapshots,issues=issues),ensure_ascii=False,indent=2),encoding="utf8")
        print("result",len(snapshots),issues,flush=True)
        if args.strict:assert not issues,issues


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--theme",choices=("light","dark"),default="light")
    p.add_argument("--large",action="store_true")
    p.add_argument("--scene",choices=["cards","files"],default="cards")
    p.add_argument("--strict",action="store_true")
    p.add_argument("--hover",action="store_true",help="各宽度让鼠标真正悬停在第一张子代理卡片，检查箭头末端不横溢")
    run(p.parse_args())
