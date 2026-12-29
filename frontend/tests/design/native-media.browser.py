"""纯 Vue 文档预览与翻页：使用隔离 HTTP 响应，禁止外网、业务写入和真实用户数据。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit,parse_qs
from playwright.sync_api import expect,sync_playwright
import json,re,runpy

HERE=Path(__file__).resolve().parent
T=runpy.run_path(str(HERE/"native-tools.browser.py"))
bind,digest=T["bind"],T["digest"]
def exercise(p,a,result,width,guest):
    p.set_default_timeout(7500)
    T["install"](p,a,result)
    steps=result.setdefault("events",{}).setdefault(str(width),[])
    def snap(key):
        p.wait_for_timeout(220)
        p.screenshot(path=str(a.out/(str(width)+"-"+key+".png")))
        steps.append(key)
        print(width,key,flush=True)
    import zipfile,io
    base="D:/isolated-demo/1"
    kinds={"plan.pdf":"pdf","plan.docx":"word","plan.pptx":"presentation","bad.pdf":"pdf"}
    def respond(method,path,q,data):
        if path=="/preview/children":return dict(path=base,children=[
            dict(path=base+"/"+name,name=name,type="file") for name in kinds])
        name=q["path"][0]
        if path=="/preview/resource":
            return dict(name=name,path=base+"/"+name,size=60,kind=kinds[name],mtime_ns=1)
        if path=="/preview/slides":
            slides=[dict(background="#f4f5f6",items=[dict(text=t,x=40,y=60,w=535,h=48,
              color="#282623",font=33,bold=True,align="left")]) for t in ("封面：校对议程","资料清单")]
            return dict(slides=slides,width=640,height=360,media={})
    stream=io.BytesIO()
    with zipfile.ZipFile(stream,"w",compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml",'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels",'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml" Id="rId1"/></Relationships>')
        z.writestr("word/document.xml",'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>样本文档：发版前核对</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="8000" w:h="12000"/><w:pgMar w:top="600" w:left="600" w:bottom="600" w:right="600"/></w:sectPr></w:body></w:document>')
    def pdf():
        lines=["<< /Type /Catalog /Pages 2 0 R >>","<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>"]
        lines.extend('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 450 320] /Resources << /Font << /F1 5 0 R >> >> /Contents %d 0 R >>'%n for n in (6,7))
        lines.append("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
        for n in (1,2):
            page="BT /F1 22 Tf 18 282 Td (Test page %d) Tj ET\n"%n
            lines.append("<< /Length %d >>\nstream\n%sendstream"%(len(page),page))
        out="%PDF-1.4\n"; xref="xref\n0 8\n0000000000 65535 f \n"
        for i,line in enumerate(lines,1):
            xref+="%010d 00000 n \n"%len(out);out+="%d 0 obj\n%s\nendobj\n"%(i,line)
        return (out+xref+"trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n"%len(out)).encode("ascii")
    def source(r):
        q=parse_qs(urlsplit(r.request.url).query)
        headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*","access-control-allow-methods":"GET,OPTIONS"}
        if r.request.method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        assert q["session_id"]==q["project_id"]==["1"],q
        path=q["path"][0]
        content=pdf() if path=="plan.pdf" else stream.getvalue() if path=="plan.docx" else b"invalid"
        return r.fulfill(body=content,content_type="application/pdf" if path.endswith("pdf") else "application/vnd.openxmlformats-officedocument.wordprocessingml.document",headers=headers)
    def font(r):
        sub=urlsplit(r.request.url).path[1:]
        asset=(a.dist/sub).resolve(strict=True)
        assert asset.is_relative_to(a.dist/"pdf-assets")
        return r.fulfill(path=asset)
    p.route("http://local.ui/pdf-assets/**",font)
    p.route(re.compile("^http://127[.]0[.]0[.]1:19991/api/preview/content[?]"),source)

    def handle(r):
        u=urlsplit(r.request.url)
        headers={"access-control-allow-origin":"http://local.ui","access-control-allow-headers":"*",
            "access-control-allow-methods":"GET,POST,OPTIONS,DELETE"}
        method=r.request.method
        if method=="OPTIONS":return r.fulfill(status=204,headers=headers)
        try:
            payload=respond(method,u.path[4:],parse_qs(u.query),r.request.post_data_json)
            if payload is not None:return r.fulfill(json=payload,headers=headers)
        except Exception as ex:result["errors"].append(repr(ex))
        result["blocked"].append([method,u.path])
        r.abort()
    p.route(re.compile("^http://127[.]0[.]0[.]1:19991/api/preview/(?:children|resource|slides)[?]"),handle)
    p.goto("http://local.ui/index.html",timeout=60000)
    p.locator('[data-session-id="1"] .desk-open').click()
    p.locator(".wc-slot-panel button").click()
    p.locator('.rp-launch [data-panel-key="files"]').press("Enter")
    root=p.locator(".ni-frame:not([hidden])")
    expect(root).to_have_count(1)
    p.set_viewport_size(dict(width=width,height=805 if width>720 else 680))
    p.wait_for_timeout(320)

    tree=root.get_by_role("tree",name="项目文件")
    def pick(file):tree.get_by_text(file,exact=True).click()
    def btn(name):return root.get_by_role("button",name=name,exact=True)
    def back():
        p.keyboard.press("Escape");expect(tree).to_be_focused()
    pick("plan.pdf")
    # 对照安装版：原生连续滚动，同一 PDF 的可选文字与缩放不依赖翻页按钮。
    sc=root.locator(".resource-pages-scroll")
    page1=sc.locator('[aria-label="第 1 页"]')
    page2=sc.locator('[aria-label="第 2 页"]')
    expect(page1.locator(".resource-pdf-text")).to_contain_text("Test page 1",timeout=12000)
    expect(page1).to_be_in_viewport()
    snap("pdf-1")
    sc.evaluate("el=>el.scrollTo(0,el.scrollHeight)")
    expect(page2).to_be_in_viewport()
    expect(page2.locator(".resource-pdf-text")).to_contain_text("Test page 2")
    before=page2.bounding_box()["width"]
    btn("放大 PDF").click()
    expect(page2.locator(".resource-pdf-text")).to_contain_text("Test page 2")
    assert page2.bounding_box()["width"]>before
    btn("缩小 PDF").click()
    expect(page2.locator(".resource-pdf-text")).to_contain_text("Test page 2")
    assert abs(page2.bounding_box()["width"]-before)<2
    snap("pdf-2")
    back()
    pick("plan.docx")
    frame=root.locator('iframe[title="Word 文档"]')
    expect(frame).to_have_attribute("sandbox","allow-same-origin")
    expect(frame.content_frame.locator("body")).to_contain_text("样本文档：发版前核对")
    snap("word")
    btn("适应宽度").press("Enter");back()
    pick("plan.pptx")
    slide=root.get_by_label("第 1 张幻灯片",exact=True)
    expect(slide).to_contain_text("封面：校对议程")
    slide.press("ArrowRight")
    expect(root.get_by_label("第 2 张幻灯片",exact=True)).to_contain_text("资料清单")
    expect(btn("下一页")).to_be_disabled()
    snap("slide")
    back()
    pick("bad.pdf")
    expect(root.get_by_role("alert")).to_contain_text("文档不是有效的 PDF")
    snap("error")

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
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
            for w in (1390,320):
                p=b.new_page(viewport=dict(width=1460,height=840),service_workers="block",
                    color_scheme="dark" if w==320 else "light",reduced_motion="reduce" if w==320 else "no-preference")
                exercise(p,a,result,w,w==640)
                assert not result["errors"] and not result["blocked"],(result["errors"],result["blocked"])
                print(w,"ok",flush=True)
                p.close()
            assert signature()==result["source"]
            result["passed"]=True
        except Exception:
            if not p.is_closed():p.screenshot(path=str(a.out/"failure.png"))
            raise
        finally:
            b.close()
            result["shots"]={p.name:digest(p) for p in a.out.glob("*.png")}
            (a.out/"result.json").write_text(json.dumps(result,indent=2,ensure_ascii=False)+"\n",encoding="utf8")
