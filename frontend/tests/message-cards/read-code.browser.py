"""只读合成文件回放，浏览器内拦截复制，不执行工具、访问文件或连接真实服务。"""
from card_fixture import msg, cards, expect
from hashlib import sha256
from pathlib import Path
import json,re,sys

def flag(key):
    if key not in sys.argv:
        return False
    sys.argv.remove(key)
    return True

legacy=flag("--legacy")
before=flag("--before")
english=flag("--english")
fit=flag("--fit")
native=not legacy and not before
mode="legacy" if legacy else "before" if before else "en" if english else "native"
count=2049
if "--rows" in sys.argv:
    idx=sys.argv.index("--rows")
    count=int(sys.argv[idx+1])
    del sys.argv[idx:idx+2]
assert 17<=count<=60000
if count<=256 and native:mode+="-compact"
assert not (Path(sys.argv[1])/"performance.html").exists()
start=101
end=start+count-1
total=end+900
name="Reader.ts"
path="D:\\未连接的项目\\小组 A\\"+"第一章-示意目录\\"*15+name

def line(index):
    return 'const p%05d = "<em>示意 %05d & 路径</em>";'%(index,index)

source=[line(i) for i in range(start,end+1)]
raw="\n".join([f"文件: {path} (共 {total} 行)"]+
    [f"{i:6d}→{row}" for i,row in enumerate(source,start)]+
    [f"（显示第 {start}-{end} 行，共 {total} 行；继续读取请用 offset={end+1}）",""])
history=[
    msg(1,"text","浏览示例代码。","user"),
    msg(2,"tool_call","",tool="fs_read",call_key="read",args=dict(path=path)),
    msg(3,"tool_result","",tool="fs_read",call_key="read",ok=True,output=raw),
    msg(4,"text","已打开示例片段。"),
]
result=dict(mode=mode,count=count,start=start,end=end,rawSHA256=sha256(raw.encode()).hexdigest())

with cards(history) as c:
    p,out=c.page,c.out
    p.set_default_timeout(18000)
    p.evaluate("""prefs=>localStorage.setItem('chatcoder.ui-prefs',JSON.stringify(prefs))""",
        dict(globalFontSize=18,codeWordWrap=False,language="en" if english else "zh"))
    p.add_init_script("""window.copied=[];Object.defineProperty(navigator,'clipboard',{configurable:true,
        value:{writeText:async text=>window.copied.push(text)}})""")
    p.goto("http://local.ui/index.html"+("?legacy=1" if legacy else ""),timeout=90000)
    loc=p.locator
    loc(".sb-session-title").first.click()
    loc(".turn-worktime-label").first.click()
    for group in loc(".tc-process-head[aria-expanded=false]").all():
        if group.is_visible():
            group.press("Enter")
    row=loc(".tc-row").filter(has=loc("button.tc-filelink"))
    expect(row).to_have_count(1)
    trigger=row.locator("button[aria-expanded]")
    if trigger.get_attribute("aria-expanded")=="false":
        trigger.press("Enter")
    card=loc(".tc-output > .cv")
    body=card.locator(".cv-body")
    fold=card.locator(".tc-clamp-fold")
    numbers=card.locator(".cv-line .cv-ln")
    text=card.locator(".cv-line .cv-code")
    expect(card).to_have_count(1)
    expect(card.locator(".cv-name")).to_have_text(name)
    expect(card.locator(".cv-meta")).to_contain_text(str(total))
    expect(text).to_have_count(16)
    expect(text.first).to_have_text(source[0])
    expect(text.last).to_have_text(source[-1])
    expect(numbers.first).to_have_text(str(start))
    expect(numbers.last).to_have_text(str(end))
    expect(card.locator(".cv-code em")).to_have_count(0)
    assert (card.get_attribute("data-reading")=="vue")==native
    result["collapsed"]=text.count()
    def exact_copy():
        card.locator(".tc-clamp-foot button").press("Enter")
        p.wait_for_function("window.copied.length===1")
        value=p.evaluate("window.copied.shift()")
        assert value==raw,(len(value),len(raw))
    exact_copy()
    fold.press("Enter")
    if not native:
        expect(text).to_have_count(count)
        result["expanded"]=text.count()
        expect(text.nth(min(152,count-1))).to_have_text(source[min(152,count-1)])
    elif count<=256:
        expect(text).to_have_count(count)
        expect(text.nth(13)).to_have_text(source[13])
        expect(numbers.nth(13)).to_have_text(str(start+13))
        expect(card.locator("[data-read-pages]")).to_have_count(0)
        result["expanded"]=text.count()
        exact_copy()
        fold.press("Enter")
        expect(text).to_have_count(16)
        expect(fold).to_be_focused()
        result["copies"]=2
    else:
        pager=card.locator("[data-read-pages]")
        expect(pager).to_be_visible()
        expect(text).to_have_count(128)
        result["expanded"]=text.count()
        expect(text.first).to_have_text(source[0])
        expect(text.last).to_have_text(source[127])
        expect(text.first.locator(".hljs-keyword")).to_have_text("const")
        # 翻页不滚动整个会话；只将局部阅读面带回该页顶部。
        body.evaluate("el=>{el.scrollTop=el.scrollHeight}")
        advance=pager.locator("[data-next]")
        advance.press("Enter")
        expect(numbers.first).to_have_text(str(start+128))
        expect(text.first).to_have_text(source[128])
        assert body.evaluate("el=>el.scrollTop")<1
        advance.press("End")
        expect(numbers.last).to_have_text(str(end))
        expect(text.last).to_have_text(source[-1])
        expect(advance).to_have_attribute("aria-disabled","true")
        advance.press("Enter")
        expect(numbers.last).to_have_text(str(end))
        advance.press("Home")
        expect(numbers.first).to_have_text(str(start))
        advance.press("ArrowRight")
        expect(numbers.first).to_have_text(str(start+128))
        for width in (720,390,1360):
            p.set_viewport_size(dict(width=width,height=820))
            p.wait_for_timeout(240)
            info=card.evaluate("""el=>{
              const tools=el.querySelector('[data-read-pages]');
              const r=tools.getBoundingClientRect();
              return {fold:el.scrollWidth-el.clientWidth,tools:tools.scrollWidth-tools.clientWidth,
                page:document.documentElement.scrollWidth-innerWidth,min:Math.min(...[...tools.querySelectorAll('button')].map(b=>b.getBoundingClientRect().height)),
                width:r.width}
            }""")
            if width==390:
                card.screenshot(path=str(out/("page-"+mode+".png")))
                clipped=card.evaluate("""el=>[...el.querySelectorAll('.cv-name,.cv-meta')].map(cell=>cell.scrollWidth-cell.clientWidth)""")
                result["headerClipped"]=clipped
                if fit:assert clipped==[0,0],clipped
            result.setdefault("widths",{})[width]=info
            assert max(info["fold"],info["tools"],info["page"])<=1 and info["min"]>=23.5,info
        wrap=card.locator(".cv-head button.md-code-action-btn")
        wrap.press("Enter")
        expect(wrap).to_have_attribute("aria-pressed","true")
        expect(numbers.first).to_have_text(str(start+128))
        expect(body).to_have_class(re.compile(r".*\bis-wrapped\b.*"))
        exact_copy()
        pager.locator("[data-continuous]").press("Enter")
        expect(card.locator(".cv-continuous")).to_be_visible()
        assert card.locator(".cv-continuous").text_content()=="\n".join(source)
        result["continuousNodes"]=card.locator(".cv-continuous *").count()
        assert result["continuousNodes"]<=2
        pager.locator("[data-continuous]").press("Enter")
        expect(numbers.first).to_have_text(str(start+128))
        pager.locator("[data-close]").press("Enter")
        expect(fold).to_be_focused()
        expect(text).to_have_count(16)
        exact_copy()
        result["copies"]=3
        card.screenshot(path=str(out/("read-"+mode+".png")))
    print(result,flush=True)
(out/("read-"+mode+".json")).write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding="utf8")
