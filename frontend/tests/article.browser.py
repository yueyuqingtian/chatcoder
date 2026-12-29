"""Vue 原生富文本与既有完整解析器，跨两种宽度、流中和持久历史逐项比较。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
import json
import re
from playwright.sync_api import sync_playwright

SAMPLE = [
    "单行 **强调**，其中还有 *斜体* 和 ~~修订~~。",
    "中文，English: `git status` / **下一步**。",
    "## 标题 **加粗**\n\n这里是 *说明*。\n\n- **准备**\n- `npm test`",
    "1. 一项\n2. 二项\n   - 下一级\n   - **再来**",
    "测试 **标记 _嵌套_ 加粗**。\n\n---\n\n*下一段*。",
    "转义内容：&amp; &lt; &gt; &quot; &copy;。",
    "第一行  \n第二行 **粗体**\n第三行。",
    "## 当前\n\n- 列表\n\n- 松散项目\n\n正确。",
    "多个分段：\n\n"+"\n\n".join("阶段 "+str(i)+"：**动态** 和 `代码`。" for i in range(16)),
    "状态码：**200**。\n\n"+"多个长字符串。"*90,
]
PROJECTION="""async ()=>{
  await document.fonts.ready;
  await new Promise(cb=>requestAnimationFrame(()=>requestAnimationFrame(cb)));
  const a=document.querySelector('article .md-body'),b=document.querySelector('aside .md-body');
  const show=n=>[n.tagName,n.className,n.textContent,[...n.children].map(show)];
  return {native:a.dataset.textRenderer==='vue-rich',equal:JSON.stringify(show(a))===JSON.stringify(show(b)),
    copied:a.innerText===b.innerText,delta:Math.abs(a.getBoundingClientRect().height-b.getBoundingClientRect().height),
    nodes:a.querySelectorAll('*').length};
}"""

def run(dist,out):
    out.mkdir(exist_ok=True,parents=True)
    results,errors,unexpected=[],[],[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={"width":1200,"height":860},service_workers="block")
        def route(req):
            url=urlsplit(req.request.url)
            file=(dist/unquote(url.path.lstrip("/"))).resolve()
            if url.hostname!="local.ui" or not file.is_file() or not file.is_relative_to(dist):
                unexpected.append(url.path[:65])
                return req.abort()
            req.fulfill(path=file)
        page.route(re.compile(r"^https?://"),route)
        page.route_web_socket(re.compile(r"^wss?://"),lambda ws:errors.append("意外连接"))
        page.on("pageerror",lambda e:errors.append(str(e)[:150]))
        page.set_default_timeout(8000)
        page.goto("https://local.ui/performance.html?formatted=1&streamproof=1",timeout=90000)
        text=page.get_by_role("textbox",name="测试输入")
        for live in (True,False):
            if not live:
                page.get_by_role("button",name="结束输出").click()
            for width in (640,1200):
                page.set_viewport_size({"width":width,"height":860})
                for i,source in enumerate(SAMPLE):
                    text.fill(source)
                    if live:
                        n=len(source.encode("utf-16-le"))//2
                        page.wait_for_function("""n=>['article','aside'].every(k=>
                          document.querySelector(k+' .md-body')?.dataset.renderedLength==String(n))""",arg=n)
                    else:
                        page.wait_for_function("()=>!document.querySelector('[data-rich-state]')")
                    result=page.evaluate(PROJECTION)
                    assert all(result[k] for k in ("native","equal","copied")) and result["delta"]<1.1,(live,width,i,result)
                    results.append(dict(live=live,width=width,index=i,**result))
            if live:
                text.fill("**保留节点**\n\n末尾：_等待_")
                first=page.locator("article .md-strong").first
                first.wait_for()
                handle=first.element_handle()
                text.fill("**保留节点**\n\n末尾：_等待_，现在 **好了**。")
                page.locator("article").get_by_text("好了",exact=True).wait_for()
                assert handle.evaluate("e=>e===document.querySelector('article .md-strong')") is True
        fallback=[
            ("普通文字\n\n$x^2$",".katex"),
            ("\u003cspan\u003e字面量\u003c/span\u003e\n\n**保留**",".md-strong"),
            ("- [x] 已完成","input[type=checkbox]"),
            ("```js\nconst value=43\n```",".hljs-keyword"),
            ("|列|列|\n|---|---|\n|甲|乙|","table"),
            ("> 引用","blockquote"),
            ("[示例](https://example.invalid)","a"),
        ]
        for source,selector in fallback:
            text.fill(source)
            page.locator("article .md-body "+selector).first.wait_for(state="attached")
            assert not page.locator('article [data-text-renderer="vue-rich"]').count()
        browser.close()
    report={"checks":results,"retainedPrefix":True,"protected":len(fallback),"errors":errors,"unexpected":unexpected}
    (out/"article.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
    print(len(results),"组 DOM、文本及盒模型等价；保留稳定前缀，",len(fallback),"组专用路径")
    assert not errors and not unexpected,report

if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("out",type=Path)
    args=p.parse_args()
    run(args.dist.resolve(),args.out.resolve())
