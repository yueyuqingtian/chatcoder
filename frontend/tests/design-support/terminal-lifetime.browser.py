"""合成终端宿主。只打开空面板并模拟异步回执；没有系统终端、命令、磁盘读写或 IPC。"""
from pathlib import Path
from playwright.sync_api import expect
import json,runpy,sys

if not __debug__: raise SystemExit("不得关闭断言")
HERE=Path(__file__).resolve().parent
panels=runpy.run_path(str(HERE.parent/"panels/panel_fixture.py"))
common=runpy.run_path(str(HERE/"ordinary-gate.py"))
FAKE="""()=>{
 if(window.chatcoderAPI)throw Error("需要空浏览器，禁止真实桌面宿主");
 const data=new Set(), exits=new Set(), wait=[];
 const record={requests:[],released:[],fits:[],writes:0};
 const register=set=>cb=>{set.add(cb);return()=>set.delete(cb)};
 window.chatcoderAPI={
   ptySpawn:({cols,rows})=>{
     record.requests.push([cols,rows]);
     if(record.requests.length===2 || window.holdReject) return Promise.reject(new Error("启动暂不可用"));
     return new Promise(resolve=>wait.push(resolve));
   },
   ptyWrite:()=>record.writes++,ptyKill:id=>record.released.push(id),
   ptyResize:(id,x,y)=>record.fits.push([id,x,y]),onPtyData:register(data),onPtyExit:register(exits)
 };
 window.probe={
   state:()=>({...record,subscribers:[data.size,exits.size],pending:wait.length}),
   exit:id=>exits.forEach(f=>f(id,0)),deny:()=>wait.shift()({id:0,error:"无法绑定当前目录"}),
   give:id=>wait.shift()({id}), print:(id,text)=>data.forEach(f=>f(id,text)),
 };
}"""


def exercise(legacy,observe):
    key="legacy" if legacy else "current"
    with panels["open_panel"]("files",lambda *_:None,ordinary=True,legacy=legacy) as c:
        page=c.page
        page.evaluate(FAKE)
        state=lambda:page.evaluate("()=>window.probe.state()")
        tabs=c.panel.locator('.rp-tabs [data-panel-key="terminal"][role=tab]')
        def close():
            tabs.last.locator(".rp-tab-close").press("Enter")
            expect(tabs).to_have_count(0)
            page.wait_for_timeout(250)
        c.show("terminal")
        page.wait_for_function("()=>probe.state().pending===1")
        close()
        page.evaluate("()=>probe.give(7001)")
        page.wait_for_timeout(250)
        late=state()
        page.evaluate("()=>window.holdReject=true")
        c.show("terminal")
        error=c.panel.locator(".terminal-error-msg")
        expect(error).to_contain_text("启动暂不可用")
        page.wait_for_timeout(250)
        rejected=state()
        c.panel.screenshot(path=str(c.out/f"{key}-retry.png"))
        print(key,"late",late,"rejected",rejected,flush=True)
        if not observe:
            assert late["released"]==[7001] and late["subscribers"]==[0,0],late
            assert len(rejected["requests"])==2 and rejected["subscribers"]==[1,1],rejected
        page.evaluate("()=>window.holdReject=false")
        c.panel.locator(".terminal-error-overlay").get_by_role("button",name="重试").click()
        page.wait_for_function("()=>probe.state().pending===1")
        # 启动期间先改变高度，回执后应立刻反映当前尺寸。
        page.set_viewport_size({"width":1220,"height":700})
        page.wait_for_timeout(450)
        page.evaluate("()=>probe.give(7002)")
        pending_fit=state()
        expect(error).to_have_count(0)
        terminal=c.panel.locator(".terminal-wrap .xterm-rows")
        expect(terminal).to_have_count(1)
        page.evaluate("()=>{probe.print(7001,'other');probe.print(7002,'Reading');}")
        expect(terminal).to_contain_text("Reading")
        expect(terminal).not_to_contain_text("other")
        page.set_viewport_size({"width":1220,"height":820})
        page.wait_for_timeout(450)
        c.panel.screenshot(path=str(c.out/f"{key}-live.png"))
        active=state()
        close()
        final=state()
        print(key,"final",final,flush=True)
        assert active["subscribers"]==[1,1] and final["subscribers"]==[0,0]
        assert not final["pending"] and not final["writes"]
        assert all(x>0 and y>0 for x,y in final["requests"])
        assert active["fits"] and all(id==7002 and x>0 and y>0 for id,x,y in final["fits"])
        if not observe:assert len(final["requests"])==3 and final["released"]==[7001,7002]
        if not observe:
            assert pending_fit["fits"] and pending_fit["fits"][-1][2]!=pending_fit["requests"][-1][1]
            assert all(a!=b for a,b in zip(final["fits"],final["fits"][1:]))
        # 旧版宿主的正常拒绝是返回零；再手动重试、自然退出后不再接受同实例数据。
        c.show("terminal")
        page.wait_for_function("()=>probe.state().pending===1")
        page.evaluate("()=>probe.deny()")
        expect(error).to_contain_text("无法绑定当前目录")
        if not observe:expect(c.panel.locator('.terminal-error-overlay[role="alert"]')).to_have_count(1)
        c.panel.locator(".terminal-error-overlay").get_by_role("button",name="重试").press("Enter")
        page.wait_for_function("()=>probe.state().pending===1")
        page.evaluate("()=>{probe.give(7003)}")
        page.evaluate("()=>{probe.print(7003,'Complete');probe.exit(7003);probe.print(7003,'stale')}")
        expect(terminal).to_contain_text("Complete")
        page.wait_for_timeout(250)
        stale=bool(terminal.filter(has_text="stale").count())
        close()
        done=state()
        assert not done["pending"] and not done["writes"] and done["subscribers"]==[0,0]
        if not observe:
            assert not stale and done["released"]==[7001,7002] and len(done["requests"])==5
        print(key,"natural",done,"stale",stale,flush=True)
        return dict(late=late,rejected=rejected,pending=pending_fit,final=final,natural=done,stale=stale)


def stamp(dist):
    inputs=[Path(__file__).resolve(),HERE/"ordinary-gate.py",HERE.parent/"panels/panel_fixture.py",
            HERE.parent/"sessions.browser.py",HERE.parent/"workbench.browser.py"]
    return dict(build=common["manifest"](dist),inputs={p.name:common["digest"](p) for p in inputs})


if __name__=="__main__":
    observe="--observe" in sys.argv
    if observe:sys.argv.remove("--observe")
    dist,out=map(Path,sys.argv[1:])
    assert not out.exists() and not out.resolve().is_relative_to(dist.resolve())
    before=stamp(dist)
    results={key:exercise(key=="legacy",observe) for key in ["current","legacy"]}
    assert stamp(dist)==before
    shots={p.name:common["digest"](p) for p in out.glob("*.png")}
    assert len(shots)==4
    (out/"terminal.json").write_text(json.dumps(dict(**before,observe=observe,results=results,shots=shots),
        ensure_ascii=False,indent=2),encoding="utf8")
