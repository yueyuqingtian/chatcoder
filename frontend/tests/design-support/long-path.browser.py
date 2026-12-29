"""普通包：长 Windows 路径经过工具头、读取、行内差异、Markdown、变更卡时不丢字符。
只读合成消息，写入剪贴板的内容仅进入页面内存，不访问文件、系统剪贴板或真实项目。
"""
from argparse import ArgumentParser
from pathlib import Path
from hashlib import sha256
import json
import runpy
import sys


fixture = runpy.run_path(str(Path(__file__).resolve().parents[1]/"message-cards"/"card_fixture.py"))
msg, cards, btn, expect = (fixture[key] for key in ("msg", "cards", "btn", "expect"))
BASE = "D:\\示例 项目\\"
FILE = "Review" * 24 + "_末尾 & #7.ts"
RAW = BASE + "Reader\\第一章-试读\\Chapter\\原稿\\"*21 + FILE
OLD = RAW.replace("末尾", "旧稿")
NORM = RAW.replace("\\", "/")
FENCE = chr(96) * 3
HISTORY = [
    msg(1, "text", "检查路径是否完整。", "user"),
    msg(2, "tool_call", "", tool="fs_read", call_key="read", args=dict(path=RAW)),
    msg(3, "tool_result", "", tool="fs_read", call_key="read", ok=True, output=RAW),
    msg(4, "tool_call", "", tool="fs_write", call_key="edit", args=dict(path=RAW, content=RAW)),
    msg(5, "tool_result", "", tool="fs_write", call_key="edit", ok=True, output="示例变更",
        change_stat=dict(path=RAW, additions=1, deletions=1)),
    msg(6, "text", "原始路径：\n\n"+FENCE+"text\n"+RAW+"\n"+FENCE),
]
changes = [dict(path=RAW, action="modified", additions=1, deletions=1)]
diff_queries = []


def api(path, query):
    if path.endswith("/30001/changes/diff"):
        diff_queries.append(query)
        return dict(before=OLD, after=RAW, additions=1, deletions=1, single_edit=True, truncated=False,
                    lines=[dict(type="del", text=OLD), dict(type="add", text=RAW)])
    if path.endswith("/30001/changes"):
        return changes
    if path.endswith("/latest-change-turn"):
        return {"turn_id":None}


measure = """el=>{
    const s=getComputedStyle(el), r=el.getBoundingClientRect();
    const before=el.scrollLeft;
    el.scrollLeft=el.scrollWidth;
    const distance=el.scrollLeft;
    const parents=[],chain=[];
    for(let p=el.parentElement;p;p=p.parentElement){
      const q=getComputedStyle(p);
      chain.push([String(p.className).slice(0,85),p.clientWidth,p.scrollWidth,q.display,q.minWidth,q.overflowX,
                  q.flex,q.gridTemplateColumns.slice(0,30)]);
      // 工具展开行有刻意的负边距，用于悬停底色；只允许该令牌大小的装饰外延。
      const inset=p.matches('.turn-flow,.tc-node') ? parseFloat(q.getPropertyValue('--action-inset-x'))||0 : 0;
      if(p.matches('.chat-panel,.message-flow,.turn-flow,.tc-output,.tc-node,.md-code-block,.md-body,.app-shell,.wb-shell')
        && (p.scrollWidth>p.clientWidth+1+inset || p.scrollLeft)) parents.push([p.className,p.scrollWidth-p.clientWidth,p.scrollLeft]);
    }
    el.scrollLeft=before;
    return {w:el.clientWidth,total:el.scrollWidth,distance,overflowX:s.overflowX,parents,chain,
      root:document.documentElement.scrollWidth-innerWidth, x:Math.round(r.x),right:Math.round(r.right)};
}"""
select = """el=>{
    const range=document.createRange();
    range.selectNodeContents(el);
    const s=getSelection();
    s.removeAllRanges();
    s.addRange(range);
    const text=s.toString();
    s.removeAllRanges();
    return text;
}"""
capture = """()=>{
    window.offlineCopy=[];
    Object.defineProperty(navigator,'clipboard',{configurable:true,
        value:{writeText:async t=>{window.offlineCopy.push(t)}}});
}"""


def run(args):
    assert (args.dist/"index.html").is_file() and not (args.dist/"performance.html").exists()
    sys.argv[:] = [sys.argv[0], str(args.dist), str(args.out)]
    result = dict(legacy=args.legacy, original=len(RAW), digest=sha256(RAW.encode()).hexdigest(), rows={}, copied={})
    with cards(HISTORY, api) as c:
        p, out = c.page, c.out
        loc = p.locator
        p.evaluate("""localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,codeWordWrap:false}))""")
        p.add_init_script("("+capture+")()")
        p.goto("http://local.ui/index.html"+("?legacy=1" if args.legacy else ""), timeout=90000)
        loc(".sb-session-title").first.click()
        if args.css:
            p.add_style_tag(path=str(args.css))
        loc(".turn-worktime-label").first.click()
        for group in loc(".tc-process-head[aria-expanded=false]").all():
            if group.is_visible():
                group.press("Enter")
        headings=loc(".tc-row").filter(has=loc("button.tc-filelink"))
        expect(headings).to_have_count(2)
        for i in range(2):
            row=headings.nth(i)
            expected=("查看文件 " if i==0 else "查看变更 ")+RAW
            expect(row.locator(".tc-filelink")).to_have_attribute("aria-label", expected)
            expander=row.locator("button[aria-expanded]")
            if expander.get_attribute("aria-expanded")=="false":
                expander.press("Enter")
        selectors = {
            "read": (".tc-output .cv-body", ".cv-line .cv-code"),
            "diff": (".tc-output .tc-diff", ".tc-diff-line.add .cv-code"),
            "code": (".md-code-pre", "code"),
        }
        for container, _ in selectors.values():
            loc(container).first.wait_for()
        assert diff_queries and all(q.get("path")==[RAW] and q.get("call_key")==["edit"] for q in diff_queries)
        expect(loc(".tc-diff-line.del .cv-code")).to_have_text(OLD)
        result["exactDiffRequests"]=len(diff_queries)
        notes=[]
        result["headings"]={}
        result["navigation"]={}

        def save():
            (out/"long-path.json").write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf8")

        def read_clip(label, source):
            p.wait_for_function("window.offlineCopy.length>0")
            copied=p.evaluate("window.offlineCopy.shift()")
            result["copied"][label]=dict(exact=copied==source,length=len(copied))
            if copied!=source:
                notes.append((label,"copy mismatch",len(copied),repr(copied[-18:])))
            save()

        def check(key, width, wrapped=False):
            # 自动避位不能靠脚本先手动合上侧栏：旧、新两个入口都从宽窗原样缩小。
            nav=loc(".nav-cluster .sb-nav-arrow[aria-expanded]").first
            p.set_viewport_size(dict(width=width, height=880))
            p.wait_for_timeout(350)
            expanded=nav.get_attribute("aria-expanded")
            result["navigation"][key]=expanded
            if width<640 and expanded!="false":
                notes.append((key,"left navigation not automatically collapsed",expanded))
            state=result["rows"][key]={}
            headers=result["headings"][key]=[]
            for i in range(2):
                row=headings.nth(i)
                row.scroll_into_view_if_needed()
                if wrapped:
                    # 过长换行内容可超出一屏；先用真实滚轮从底部向上阅读，让跟随底部暂停。
                    flow=loc(".chat-panel .message-flow").first
                    flow.hover()
                    delta=row.evaluate("""e=>{
                      const f=e.closest('.message-flow').getBoundingClientRect(),r=e.getBoundingClientRect();
                      return Math.floor(r.y-f.y-f.height/2);
                    }""")
                    p.mouse.wheel(0,delta)
                    p.wait_for_timeout(180)
                    p.screenshot(path=str(out/(key+"-heading-"+str(i)+".png")))
                h=row.evaluate("""r=>[...r.querySelectorAll('button')].map(b=>{
                  const rect=b.getBoundingClientRect();
                  const jump=r.closest(".message-flow-outer")?.querySelector(".flow-scroll-bottom-btn");
                  const j=jump?.getBoundingClientRect();
                  const overlap=j && Math.min(rect.right,j.right)-Math.max(rect.x,j.x)>1
                    && Math.min(rect.bottom,j.bottom)-Math.max(rect.y,j.y)>1;
                  return {x:rect.x,y:rect.y,right:rect.right,w:rect.width,h:rect.height,
                    overlap:!!overlap,jump:j?[j.x,j.y,j.width,j.height]:null,
                    jumpHit:!!j && jump.contains(document.elementFromPoint(j.x+j.width/2,j.y+j.height/2)),
                    owner:document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)?.tagName,
                    hit:b.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2))}
                })""")
                headers.append(h)
                if wrapped and i==1 and not args.before:
                    jump=h[-1].get("jump") if h else None
                    if not jump or min(jump[2:])<24 or not h[-1]["jumpHit"]:
                        notes.append((key,"inaccessible jump-to-latest",h))
                if len(h)<2 or not all(a["x"]>=0 and a["right"]<=width+1 and a["hit"] and not a["overlap"] and a["w"]>=24 and a["h"]>=24 for a in h):
                    notes.append((key,"inaccessible tool heading",h))
            for name, (selector, source) in selectors.items():
                view=loc(selector).first
                view.scroll_into_view_if_needed()
                data=state[name]=view.evaluate(measure)
                selected=view.locator(source).first.evaluate(select)
                data["exactSelection"]=selected==RAW or (name=="code" and selected==RAW+"\n")
                data["selectionLength"]=len(selected)
                valid=data["w"]>0 and data["right"]<=width+1 and data["x"]>=0 and data["root"]<=1 and not data["parents"] and data["exactSelection"]
                if wrapped:
                    valid=valid and data["distance"]<=1
                else:
                    valid=valid and data["distance"]>100 and data["overflowX"] in ["auto","scroll"]
                if not args.diagnose:
                    del data["chain"]
                if not valid:
                    notes.append((key,name,{k:v for k,v in data.items() if k!="chain"}))
                if width in (390,640) and not wrapped:
                    p.screenshot(path=str(out/(key+"-"+name+".png")))
            print(key, "root", [d["root"] for d in state.values()], "scroll", [d["distance"] for d in state.values()],
                  "selected", [d["exactSelection"] for d in state.values()], flush=True)
            save()

        for w in (1360, 640, 390, 320):
            check("nowrap-"+str(w), w)
        block=loc(".md-code-block").first
        btn(block,"复制代码").click()
        source=block.locator(".md-code-pre").text_content()
        assert source in (RAW,RAW+"\n")
        read_clip("markdown",source)
        btn(block,"开启自动换行").click()
        check("wrapped-390",390,True)
        btn(block,"关闭自动换行").click()
        check("restored-640",640)
        files=loc(".tcc-card").first
        if btn(files,"展开本轮文件变更").count():
            btn(files,"展开本轮文件变更").click()
        switch=files.locator(".tcc-split-caret").first
        switch.wait_for()
        for name,label,expected in [("absolute","复制绝对路径",NORM), ("original","复制原始路径",RAW)]:
            switch.press("Enter")
            action=p.get_by_text(label,exact=True)
            if name=="original" and args.before:
                result["originalAvailable"]=action.count()>0
                p.keyboard.press("Escape")
                break
            action.click()
            read_clip(name,expected)
        check("restored-1360",1360)
        if result["navigation"]["nowrap-1360"]!=result["navigation"]["restored-1360"]:
            notes.append(("restore","left navigation preference changed"))
        result["leftover"]=p.evaluate("window.offlineCopy.length")
        result["issues"]=notes
        save()
        print("copy",result["copied"],"issues",len(notes),flush=True)
        assert not result["leftover"] and not notes,notes[:2]


if __name__ == "__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--diagnose",action="store_true")
    cli.add_argument("--css",type=Path, help="仅供本地问题诊断；验收禁用。")
    cli.add_argument("--legacy",action="store_true")
    cli.add_argument("--before",action="store_true")
    run(cli.parse_args())
