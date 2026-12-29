"""小窗普通入口：核对发送键和快捷示例真的落在容器里，不能被首页空态裁去右侧。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
import runpy

from playwright.sync_api import sync_playwright


api = runpy.run_path(str(Path(__file__).resolve().parents[1]/"workbench.browser.py"))["api"]
read = """() => {
 const q=s=>document.querySelector(s);
 const r=e=>e.getBoundingClientRect();
 const b=r(q('.es-home')), c=r(q('.es-composer')), editor=r(q('.es-composer .cc-toolbar'));
 const mismatches=[];
 const controls=[...document.querySelectorAll('.es-starters button,.es-composer .cc-toolbar button')]
  .filter(e=>e.getClientRects().length && getComputedStyle(e).visibility==='visible').map(e=>{
   const z=r(e), other=document.elementFromPoint(z.left+z.width/2,z.top+z.height/2);
   const row={name:(e.getAttribute('aria-label')||e.className).slice(0,32),x:z.left,y:z.top,
     w:z.width,h:z.height,right:z.right,bottom:z.bottom,hit:e.contains(other),disabled:e.disabled,
     toolbar:!!e.closest('.cc-toolbar'),starter:!!e.closest('.es-starters'),send:e.matches('.cc-send')};
   if(!row.disabled&&!row.hit||z.left<c.left-1||z.right>c.right+1||z.bottom>c.bottom+1||z.top<c.top-1
     ||z.width<23.9||z.height<23.9||row.starter&&(e.scrollWidth-e.clientWidth>1||e.scrollHeight-e.clientHeight>1))mismatches.push(row.name);
   return row;
 });
 const collisions=[];
 for (const [i,a] of controls.entries())for (const v of controls.slice(i+1)){
   if(Math.min(a.right,v.right)-Math.max(a.x,v.x)>1&&Math.min(a.bottom,v.bottom)-Math.max(a.y,v.y)>1)
     collisions.push([a.name,v.name]);
 }
 const measure=selector=>{
   const e=q(selector);
   if(!e)return null;
   const z=r(e);
   return {x:z.x,w:z.width,right:z.right,overflow:e.scrollWidth-e.clientWidth};
 };
 return {root:document.documentElement.scrollWidth-innerWidth, controls, collisions,mismatches,
   edge:b.right, editor:editor.right, home:measure('.es-home'), composer:measure('.es-composer'),
   box:measure('.es-composer .composer'), starter:measure('.es-starters'), hero:measure('.es-hero'),
   activity:measure('.es-usage'), prompt:measure('.es-composer .composer-main'), fields:q('.es-composer textarea').value.length,
   active:document.activeElement===q('.es-composer textarea'), fit:q('.es-composer .cc-toolbar').dataset.fit};
}"""


def case(browser, args, name, lang, size, result):
    dist, out = args.dist.resolve(), args.out
    p=browser.new_page(viewport=dict(width=320,height=740), service_workers="block",
                       color_scheme="dark" if lang=="en" else "light", reduced_motion="reduce")
    errors=[]
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        if u.hostname!="local.ui" or req.method!="GET":
            errors.append((req.method,u.path))
            return r.abort()
        if u.path.startswith("/api/"):
            return r.fulfill(json=api(u.path,True))
        file=(dist/unquote(u.path.lstrip("/"))).resolve()
        return r.fulfill(path=file) if file.is_relative_to(dist) and file.is_file() else r.abort()
    p.route(re.compile(r"^https?://"),route)
    p.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:180]))
    p.set_default_timeout(10000)
    config=json.dumps(dict(language=lang,globalFontSize=size))
    p.add_init_script("localStorage.setItem('chatcoder.ui-prefs',"+json.dumps(config)+");")
    p.goto("http://local.ui/index.html", timeout=90000)
    if args.css:p.add_style_tag(path=str(args.css))
    p.locator(".es-composer textarea").first.wait_for()
    buttons=p.locator(".es-starters button")
    buttons.last.wait_for()
    for width,h in ((320,740),(343,660),(390,710),(480,720),(510,660),(640,660)):
        p.set_viewport_size(dict(width=width,height=h))
        p.wait_for_timeout(340)
        key=f"{name}-{width}"
        row=result[key]=p.evaluate(read)
        row["errors"]=errors[:]
        print(key, row["edge"], row["mismatches"],row["collisions"],row["composer"]["overflow"],row["hero"]["overflow"],flush=True)
        if width in (320,390) or row["mismatches"] or row["collisions"]:
            p.screenshot(path=str(out/(key+".png")))
        (out/"compact.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
        if width==320 and not row["mismatches"]:
            buttons.last.click()
            p.wait_for_function("document.activeElement.matches('.es-composer textarea')&&document.activeElement.value.length>0")
            result[key+"-draft"]=dict(**p.evaluate(read),errors=errors[:])
            p.screenshot(path=str(out/(key+"-draft.png")))
    assert not errors,errors
    p.close()


def main(args):
    assert (args.dist/"index.html").exists() and not (args.dist/"performance.html").exists()
    args.out.mkdir(exist_ok=True,parents=True)
    result={}
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        for spec in [("default","zh",14),("large","zh",18),("english","en",18)]:
            case(b,args,*spec,result)
        b.close()
    for key,data in result.items():
        assert data["root"]<=1 and not data["errors"] and not data["mismatches"] and not data["collisions"],key
        assert all(data[s]["overflow"]<=1 for s in ("home","composer","hero","starter","box")),key
        if data["activity"] and data["activity"]["w"]:
            assert all(abs(data["activity"][k]-data["prompt"][k])<=1/32 for k in ("x","right")),(key,data["prompt"],data["activity"])
        assert sum(c["starter"] for c in data["controls"])==3,key
        send=[c for c in data["controls"] if c["send"]]
        assert len(send)==1 and send[0]["w"]>=32 and send[0]["right"]<=data["edge"]-6,key
        if key.endswith("-draft"):assert data["fields"] and data["active"],key


if __name__ == "__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--css",type=Path,help="仅用于诊断，普通版本验收不可传入。")
    main(parser.parse_args())
