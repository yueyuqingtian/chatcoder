"""用真实 Chromium 可访问树筛查可操作但没有名称的控件，再用键盘确认。
所有内容是内存数据。仅对当前可见项记录对比，颜色估值须结合截图人工核对。
不根据 DOM 的 aria-label 是否存在判断有无名称，也不把镜像按钮的个数当问题个数。
"""
from argparse import ArgumentParser
from pathlib import Path
from datetime import datetime,timezone
from urllib.parse import urlsplit
import runpy,json,re
from playwright.sync_api import sync_playwright,expect

HERE=Path(__file__).resolve().parent
CASE=runpy.run_path(str(HERE/"section-guide.browser.py"))
SET,OPS,REG,G=(CASE[k] for k in ["SET","OPS","REG","G"])
INTERACTIVE={"button","switch","link","combobox","textbox","searchbox","spinbutton","checkbox","tab",
             "radio","slider","menuitem","menuitemradio","menuitemcheckbox","treeitem","option"}
# DOM 节点和原生 AX 节点用 Chromium backendNodeId 关联；查询只读，不给界面注入 ID。
FIND="""function(){
  const e=this;
  if(!e.closest?.(".app-main .ui-page")||e.closest("[inert],[hidden]"))return null;
  const r=e.getBoundingClientRect(),s=getComputedStyle(e);
  if(!r.width||!r.height||s.visibility==="hidden"||s.display==="none")return null;
  const css=(n)=>[n.tagName?.toLowerCase(),...Array.from(n.classList||[]).slice(0,3)].join(".");
  const labels=[];
  for(let i=e;i&&labels.length<5;i=i.parentElement)labels.unshift(css(i));
  const path=[];
  for(let i=e;i?.parentElement;i=i.parentElement)
      path.unshift(":nth-child("+(Array.prototype.indexOf.call(i.parentElement.children,i)+1)+")");
  const candidate=e.tabIndex>=0?e:e.querySelector("button,input,textarea,[tabindex='0']");
  const hit=x=>x&&e.contains(x);
  return {kind:labels.join(" > "),selector:"html>"+path.join(">"),tag:e.tagName,nameHint:e.getAttribute("title"),
    hint:e.getAttribute("placeholder"),tab:candidate?.tabIndex??-1,clue:e.parentElement?.textContent.trim().slice(0,68),
    w:Math.round(r.width),h:Math.round(r.height),onscreen:!!hit(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
}"""
PREVIOUS="""e=>{
  const group=document.querySelectorAll(".app-main button,.app-main input,.app-main textarea,.app-main select,.app-main a[href],.app-main [tabindex]");
  const all=Array.from(group).filter(x=>x.tabIndex>=0&&!x.closest("[inert],[hidden]")&&!x.matches(":disabled")
    &&x.getClientRects().length&&getComputedStyle(x).visibility==="visible");
  const i=all.findIndex(x=>e===x||e.contains(x));
  if(i<0)return null;
  const target=i>0?all[i-1]:all[i+1];
  if(!target)return null;
  target.focus();
  return target===document.activeElement?(i>0?"Tab":"Shift+Tab"):null;
}"""
FOCUS="""e=>{
  const focused=document.activeElement;
  if(!e.contains(focused))return {reached:false};
  const r=focused.getBoundingClientRect(),c=getComputedStyle(focused);
  return {reached:true,visible:focused.matches(":focus-visible"),x:r.x,y:r.y,w:r.width,h:r.height,
    hit:e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),
    outline:c.outlineStyle+" "+c.outlineWidth};
}"""


def missing(cdp):
    all_nodes=cdp.send("Accessibility.getFullAXTree")["nodes"]
    names={}
    recognized=0
    for item in all_nodes:
        role=item.get("role",{}).get("value","")
        if item.get("ignored") or role not in INTERACTIVE|{"generic","group"}:continue
        props={k["name"]:k["value"].get("value") for k in item.get("properties",[])}
        if props.get("disabled") or props.get("hidden"):continue
        if role in {"generic","group"} and not props.get("focusable"):continue
        name=item.get("name",{}).get("value","")
        token=item.get("backendDOMNodeId")
        if not token:continue
        if str(name).strip() and role not in {"generic","group"}:
            recognized+=1
            continue
        names[token]=(role,bool(props.get("focusable")),str(name).strip())
    results=[]
    group="support-audit"
    try:
        for token,(role,focusable,axname) in names.items():
            node=cdp.send("DOM.resolveNode",{"backendNodeId":token,"objectGroup":group})
            payload=cdp.send("Runtime.callFunctionOn",{"objectId":node["object"]["objectId"],
                "functionDeclaration":FIND,"returnByValue":True})
            if payload.get("exceptionDetails"):raise RuntimeError("无法核对 Chromium 节点")
            row=payload["result"].get("value")
            if row and (role not in {"generic","group"} or row["tab"]>=0):
                results.append(dict(role=role,focusable=focusable,axName=axname,**row))
        assert recognized>0,"未观测到有名称的交互控件，不能当作全过"
        return results,recognized
    finally:
        cdp.send("Runtime.releaseObjectGroup",{"objectGroup":group})


def keyboard(p,rows,key,out):
    chosen=set()
    attempts={}
    count=0
    for row in rows:
        clue=row["kind"]
        if clue in chosen or row["tab"]<0 or len(chosen)>=8 or attempts.get(clue,0)>=2:continue
        attempts[clue]=attempts.get(clue,0)+1
        e=p.locator(row["selector"])
        if e.count()!=1:continue
        stroke=e.evaluate(PREVIOUS)
        if not stroke:continue
        p.keyboard.press(stroke)
        p.wait_for_timeout(120)
        focus=row["keyboard"]=e.evaluate(FOCUS)
        if not focus["reached"]:continue
        count+=1
        chosen.add(clue)
        row["capture"]=key+"-key-"+str(count)+".png"
        p.screenshot(path=str(out/row["capture"]))
    return count


def contrast(p):
    # 只记录可见且点击中心未被上层遮住的文字。颜色来自 CSS 层叠，不代表渐变、背景图或抗锯齿。
    return p.locator(".app-main .ui-page").last.evaluate("""host=>{
      const c=document.createElement("canvas").getContext("2d",{willReadFrequently:true});
      const read=()=>Array.from(c.getImageData(0,0,1,1).data).slice(0,3);
      const paint=x=>{c.fillStyle=x;c.fillRect(0,0,1,1)};
      const hex=x=>"#"+x.map(k=>k.toString(16).padStart(2,"0")).join("");
      const lum=x=>x.map(k=>k/255).map(n=>n<=.04045?n/12.92:((n+.055)/1.055)**2.4)
        .reduce((n,x,i)=>n+x*[.2126,.7152,.0722][i],0);
      const seen=new Set(), out=[];
      const walker=document.createTreeWalker(host,NodeFilter.SHOW_TEXT);
      while(walker.nextNode()){
        const text=walker.currentNode.textContent.trim();
        if(!text)continue;
        const n=walker.currentNode.parentElement;
        if(!n||n.closest("svg,script,style,[disabled],[inert],[hidden],[aria-disabled=true],.n-button--disabled"))continue;
        const r=document.createRange();
        r.selectNodeContents(walker.currentNode);
        const box=Array.from(r.getClientRects()).find(rect=>{
          const x=rect.x+rect.width/2,y=rect.y+rect.height/2;
          return rect.width>2&&rect.height>3&&n.contains(document.elementFromPoint(x,y));
        });
        if(!box)continue;
        const styles=[];
        for(let q=n;q;q=q.parentElement)styles.push(getComputedStyle(q));
        if(styles.some(s=>+s.opacity<.999||s.backgroundImage!=="none"||s.visibility!=="visible"))continue;
        paint("#ffffff");
        for(const style of [...styles].reverse())paint(style.backgroundColor);
        const bg=read(), style=styles[0];
        paint(style.color);
        const fg=read(), low=Math.min(lum(bg),lum(fg)), high=Math.max(lum(bg),lum(fg));
        const ratio=(high+.05)/(low+.05),size=parseFloat(style.fontSize);
        if(ratio>=(size>=24 || (size>=18.667&&+style.fontWeight>=700)?3:4.5))continue;
        const key=n.tagName+"."+(n.className||"")+" "+hex(fg)+" "+hex(bg);
        if(seen.has(key))continue;
        seen.add(key);
        out.push({text:text.slice(0,44),className:n.className,fg:hex(fg),bg:hex(bg),size,
          ratio:+ratio.toFixed(2),x:Math.round(box.x),y:Math.round(box.y)});
      }
      return out;
    }""")


def audit(browser,a,selected,database,entries):
    p=browser.new_page(viewport=dict(width=1390,height=820),service_workers="block",
        color_scheme="dark" if a.dark else "light",reduced_motion="reduce",timezone_id="Asia/Shanghai")
    p.set_default_timeout(9000)
    p.clock.install(time=datetime(2026,12,17,1,tzinfo=timezone.utc))
    fixture=SET["prepare"](p,a.dist,[])
    def route(r):
        u=urlsplit(r.request.url)
        if u.hostname=="local.ui" and r.request.method=="GET" and u.path in database:
            return r.fulfill(json=database[u.path])
        return r.fallback()
    p.route(re.compile(r"^https?://"),route)
    prefs=json.dumps(dict(language="en" if a.en else "zh",globalFontSize=18 if a.dark else 14))
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(prefs)+")")
    p.goto("https://local.ui/index.html",timeout=75000)
    cdp=p.context.new_cdp_session(p)
    cdp.send("DOM.enable")
    cdp.send("Accessibility.enable")
    try:
        p.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
        expect(p.locator(".wb-settings button[data-page]")).to_have_count(21)
        for key in selected:
            p.set_viewport_size(dict(width=1390,height=820))
            nav=p.locator(f'.wb-settings button[data-page="{key}"]')
            nav.click()
            expect(nav).to_have_attribute("aria-current","page")
            p.locator(".settings-loading").wait_for(state="hidden")
            if key=="subagents":
                p.locator(".app-main").get_by_text(SET["TEAM"][0]["display_name"],exact=True).first.wait_for()
            else:p.locator(CASE["ROOT"][key]).first.wait_for()
            p.mouse.move(2,2)
            for w in a.widths:
                ident=key+"-"+str(w)
                p.set_viewport_size(dict(width=w,height=740 if w<=390 else 820))
                p.wait_for_timeout(500)
                body=p.locator(".app-main .ui-page")
                expect(body).to_have_count(1)
                expect(body).to_be_visible()
                available=body.locator("button:not(:disabled),input:not(:disabled),textarea:not(:disabled),[role=switch]").count()
                assert available>0,(ident,"无有效样本")
                rows,known=missing(cdp)
                records=contrast(p) if a.tone else []
                if records:p.screenshot(path=str(a.out/(ident+"-contrast.png")))
                count=keyboard(p,rows,ident,a.out)
                entries[ident]=dict(empty=[r for r in rows if not r['axName']],
                    genericNamed=[r for r in rows if r['axName']],keyExamples=count,tone=records,
                    pageControlNodes=available,windowNamedAxCount=known)
                print(ident,"candidates",len(rows),"key",count,"tone",len(records),flush=True)
        assert not fixture.errors and not fixture.blocked and not fixture.writes,(fixture.errors,fixture.blocked,fixture.writes)
    except Exception:
        p.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:
        cdp.detach()
        p.close()


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--en",action="store_true")
    cli.add_argument("--tone",action="store_true",help="当前视窗的低对比候选，不能代替人工检查")
    cli.add_argument("--pages",nargs="+",choices=SET["KEYS"],default=SET["KEYS"])
    cli.add_argument("--widths",type=int,nargs="+",choices=[320,390,850,1390],default=[1390,320])
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    if not __debug__ or a.out.is_relative_to(a.dist) or (a.dist/"performance.html").exists():
        cli.error("仅接受启用断言的普通入口和独立输出")
    a.out.mkdir(parents=True,exist_ok=False)
    initial=G["manifest"](a.dist)
    entries={}
    complete=False
    try:
        with sync_playwright() as pw:
            browser=pw.chromium.launch(headless=True)
            for names,data in ((SET["KEYS"][:3],{}),(OPS["ROOTS"],OPS["BASE"]),(REG["ROOT"],REG["CATALOG"])):
                group=[key for key in names if key in a.pages]
                if group:audit(browser,a,group,data,entries)
            browser.close()
        assert G["manifest"](a.dist)==initial
        assert len(entries)==len(set(a.pages))*len(set(a.widths))
        complete=True
    finally:
        (a.out/"observations.json").write_text(json.dumps(dict(build=initial,script=G["digest"](Path(__file__)),
            complete=complete,dark=a.dark,english=a.en,rows=entries,
            shots={f.name:G["digest"](f) for f in a.out.glob("*.png")}),
            ensure_ascii=False,indent=2),encoding="utf8")
