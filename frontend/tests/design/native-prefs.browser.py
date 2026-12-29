"""离线合成外观偏好：仅虚拟 IPC、local.ui，绝不打开既有用户档案。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import expect,sync_playwright
import json,re,runpy

HERE=Path(__file__).resolve().parent
T=runpy.run_path(str(HERE/"native-tools.browser.py"))
bind,digest=T["bind"],T["digest"]

READ="""()=>{
  const d=document.documentElement,s=getComputedStyle(d);
  return {values:[d.dataset.world,d.dataset.codeWrap,...["--ui-font-size","--chat-line-height","--content-max-w","--sidebar-icon"]
    .map(k=>s.getPropertyValue(k))],calls:qaCalls,writes:qaWrites,local:JSON.parse(localStorage.getItem("chatcoder.ui-prefs")),
    savedAt:localStorage.getItem("chatcoder.ui-prefs.saved-at")};
}"""
SAMPLE="""
;(()=>{
  const key="chatcoder.ui-prefs", at=key+".saved-at";
  const local={language:"zh",chatLineHeight:1.75,contentMaxWidth:950,sidebarIconSize:18,
    globalFontSize:16,codeWordWrap:true,fixtureUnknown:"local-only"};
  const prefs={language:"en",globalFontSize:17,contentMaxWidth:1150,sidebarIconSize:20,
    chatLineHeight:1.95,codeWordWrap:false,fixtureUnknown:"backup-only",uiFontFamily:"system"};
  if(caseId==="invalid"){
    Object.assign(local,{chatLineHeight:-8,contentMaxWidth:8,sidebarIconSize:999});
  }
  if(!sessionStorage.first){
    localStorage.setItem(key,JSON.stringify(local));localStorage.setItem("chatcoder.world","forest");
    localStorage.setItem(at,"100");sessionStorage.first="1";
  }
  window.qaCalls=0;window.qaWrites=[];
  if(caseId!=="web")window.chatcoderAPI.getNativeCapabilities=async()=>({
    isolated:true,protocols:[],git:false,checkModels:false,textUploads:false
  });
  window.chatcoderAPI.getUiPrefs=()=>{
    qaCalls++;
    if(caseId==="broken")throw Error("Unreadable backup");
    const savedAt={newer:200,invalid:"201",older:80,equal:100,web:250}[caseId];
    return JSON.parse(sessionStorage.restore||"null")||{savedAt,prefs};
  };
  window.chatcoderAPI.setUiPrefs=value=>{
    qaWrites.push(value);sessionStorage.restore=JSON.stringify(value);
  };
})();
"""
def exercise(p,a,result,case):
    p.set_default_timeout(8000)
    T["install"].__globals__["MOCK"]=T["MOCK"]+"\n;const caseId="+json.dumps(case)+";\n"+SAMPLE
    T["install"](p,a,result)
    p.goto("http://local.ui/index.html",timeout=60000)
    shell=p.locator(".wb-shell[data-native-shell=vue]")
    expect(shell).to_be_visible()
    old=["forest","on","16px","1.75","950px","18px"]
    expected=["forest","off","17px","1.95","1150px","20px"] if case=="newer" else old
    if case=="invalid":expected=["forest","on","16px","1.62","860px","16px"]
    state=p.evaluate(READ)
    record=result.setdefault("events",{}).setdefault(case,dict(start=state))
    print(case,"start",state["values"],state["calls"],flush=True)
    assert not state["writes"],"startup must not send data to IPC"
    assert state["local"]["language"]=="zh" and state["local"]["fixtureUnknown"]=="local-only"
    if not a.before:
        assert state["values"]==expected,state
        assert state["calls"]==(0 if case=="web" else 1)
    if case!="newer":return
    p.locator('.sb-user-settings:not(.sb-archived-toggle)').first.press("Enter")
    p.locator('.wb-settings button[data-page=appearance]').press("Enter")
    root=p.locator(".wb-appearance")
    expect(root).to_be_visible()
    world=root.locator('[data-world-id="forest"]')
    expect(world).to_have_attribute("aria-checked","true")
    world.press("End")
    expect(root.locator('[data-world-id="sakura"]')).to_be_focused()
    p.screenshot(path=str(a.out/"world.png"))
    slider=root.locator('[data-pref=sidebarIconSize] [role=slider]')
    slider.press("ArrowRight")
    p.wait_for_timeout(240)
    changed=p.evaluate(READ);record["changed"]=changed
    print(case,"adjust",changed["values"],len(changed["writes"]),flush=True)
    p.screenshot(path=str(a.out/"slider.png"))
    if not a.before:
        assert changed["values"]==["sakura","off","17px","1.95","1150px","21px"]
        assert changed["calls"]==1 and changed["writes"]
        last=changed["writes"][-1]
        assert last["savedAt"]>200 and int(changed["savedAt"])==last["savedAt"]
        assert last["prefs"]["sidebarIconSize"]==21
        assert not {"language","fixtureUnknown"}&set(last["prefs"])
        assert changed["local"]["fixtureUnknown"]=="local-only"
    p.evaluate("""()=>{
      const k='chatcoder.ui-prefs';
      localStorage.setItem(k,JSON.stringify({language:"zh",globalFontSize:13,fixtureUnknown:"local-only"}));
      localStorage.setItem(k+".saved-at","150")
    }""")
    p.reload(timeout=60000)
    expect(shell).to_be_visible()
    after=p.evaluate(READ);record["reopen"]=after
    print(case,"reopen",after["values"],flush=True)
    if not a.before:
        assert after["values"]==changed["values"] and not after["writes"]
        assert after["calls"]==1 and after["local"]["language"]=="zh"
    else:
        assert state["values"]==old and state["calls"]==0 and not changed["writes"]
        assert after["values"]!=changed["values"]

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--before",action="store_true")
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    assert __debug__ and not a.out.resolve().is_relative_to(a.dist)
    a.out.mkdir(parents=True,exist_ok=False)
    def signature():
        return dict(build=bind(a.dist),driver=digest(Path(__file__)),fixture=digest(Path(T["__file__"])))
    result=dict(passed=False,errors=[],blocked=[],reads=[],source=signature())
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        try:
            for w in ("newer","older","equal","invalid","broken","web"):
                p=b.new_page(viewport=dict(width=1460,height=840),service_workers="block",
                    color_scheme="light",reduced_motion="no-preference")
                exercise(p,a,result,w)
                assert not result["errors"] and not result["blocked"],(result["errors"],result["blocked"])
                print(w,"ok",flush=True)
                p.close()
            assert signature()==result["source"]
            result["reproduced"]=a.before
            result["passed"]=not a.before
        except Exception:
            if not p.is_closed():p.screenshot(path=str(a.out/"failure.png"))
            raise
        finally:
            b.close()
            result["shots"]={p.name:digest(p) for p in a.out.glob("*.png")}
            (a.out/"result.json").write_text(json.dumps(result,indent=2,ensure_ascii=False)+"\n",encoding="utf8")
