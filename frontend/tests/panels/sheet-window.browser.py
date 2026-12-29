"""大表格只读预览，全部请求由页面合成；不访问本机表格或外部资源。"""
import json
import sys
from playwright.sync_api import expect
from panel_fixture import button, open_panel, root

if not __debug__:
    raise SystemExit("请启用断言")
def pop(key):
    if key in sys.argv:
        sys.argv.remove(key)
        return True
    return False
before=pop("--before")
legacy=pop("--legacy")
ordinary=pop("--ordinary")
dense=pop("--dense")
fallback=pop("--fallback")
sheets=["同步表","月报","空表"]
name="合成统计.xlsx"
requests=[]
def tile(sheet,r,c,sparse):
    cells=[]
    merges=[]
    def cell(i,j,text,style=None):
        cells.append(dict(row=i,col=j,text=text,style=style or {}))
    if sheet=="空表":
        return dict(cells=[],merges=[],widths={},heights={})
    for i in range(r,r+200):
        if c==0:
            cell(i,0,sheet+" "+str(i+1).zfill(6))
            if i%200==2:
                cell(i,1,"",{"backgroundColor":"rgb(100, 170, 210)","borderLeft":"2px solid rgb(20, 80, 120)"})
            if i%200==4:cell(i,2,"文本公式 =2+2")
            if i%200==198:cell(i,1,"合并区 "+str(i+1))
        for j in range(max(3,c),c+(50 if dense else 10)):
            if j%2==1 and not dense:continue
            value="" if j%3==0 else f"小计 {i+1}:{j+1}"
            if value or not sparse:cell(i,j,value)
    if c==0:
        merges.append([r+198,1,r+202,3])
        if r:
            merges.append([r-2,1,r+2,3])
            cell(r-2,1,"合并区 "+str(r-1))
    return dict(cells=cells,merges=merges,widths={0:132} if c==0 else {},heights={r+25:42})

def api(method,path,args,req):
    if method!="GET":return None
    if path in ("/api/preview/children","/api/projects/1/tree"):
        return dict(path=root,children=[dict(name=name,path=root+"/"+name,type="file")])
    if path in ("/api/preview/stat","/api/preview/resource","/api/preview/text"):
        return dict(name=name,path=root+"/"+name,kind="spreadsheet",exists=True,is_dir=False,size=1234,truncated=False)
    if path=="/api/preview/workbook":
        return dict(sheets=[dict(name=label,rows=0 if label=="空表" else 120000,cols=0 if label=="空表" else 2048)
                     for label in sheets],notice="只读数据，未执行公式")
    if path=="/api/preview/region":
        sheet=args["sheet"]
        row,col=int(args["row"]),int(args["col"])
        assert row%200==0 and col%50==0
        requests.append([sheet,row,col,args.get("sparse")])
        return tile(sheet,row,col,not fallback and args.get("sparse")=="true")

with open_panel("files",api,legacy=legacy,ordinary=ordinary) as c:
    p=c.page
    pane=c.panel
    pane.get_by_text(name,exact=True).first.click()
    grid=pane.get_by_role("region",name="只读工作表")
    expect(grid.get_by_text("同步表 000001",exact=True)).to_be_visible(timeout=15000)
    viewers=pane.locator(".resource-sheet")
    if not before:
        expect(viewers).to_have_attribute("data-renderer","legacy" if legacy else "vue")
    expect(grid.get_by_text("文本公式 =2+2",exact=True)).to_be_visible()
    assert grid.locator(".resource-cell").evaluate_all("""els=>els.some(e=>
        !e.textContent&&getComputedStyle(e).backgroundColor==='rgb(100, 170, 210)'&&getComputedStyle(e).borderLeftWidth==='2px')""")
    first=grid.locator(".resource-column").first
    expect(first).to_have_text("A")
    resize=grid.get_by_role("separator",name="调整 A 列宽")
    def width():return first.evaluate("el=>el.getBoundingClientRect().width")
    expect(first).to_have_css("width","132px")
    resize.press("ArrowRight")
    expect(first).to_have_css("width","148px")
    button(viewers,"放大表格").click()
    expect(button(viewers,"110%")).to_be_visible()
    button(viewers,"110%").click()
    expect(first).to_have_css("width","148px")
    pane.screenshot(path=str(c.out/"sheet.png"))
    requests_at_start=len(requests)
    def go(i):
        # 未访问过的远区块还不能得到服务端例外行高；滚动只计此前实际查询过的区块。
        extra=14*len({row for label,row,col,_ in requests if label==sheets[0] and col==0 and row+25<i})
        grid.evaluate("(el,top)=>el.scrollTo(0,top)",i*28+extra)
        expect(grid.get_by_text("同步表 "+str(i+1).zfill(6),exact=True)).to_be_visible(timeout=15000)
    go(200)
    merged=grid.get_by_text("合并区 199",exact=True)
    expect(merged).to_have_count(1)
    expect(merged).to_have_css("width","192px")
    expect(merged).to_have_css("height","112px")
    points=5 if dense else 21
    for block in range(2,points+1):
        go(200*block+58)
    go(115058)
    go(119998)
    expect(grid.get_by_text("同步表 120000",exact=True)).to_be_visible()
    depth=grid.evaluate("el=>el.scrollHeight")
    retained=viewers.get_attribute("data-retained")
    if not before:
        assert retained and int(retained)<=12,retained
        assert all(r[3]=="true" for r in requests)
    mounted=grid.locator(".resource-cell").count()
    pane.screenshot(path=str(c.out/"sheet-tail.png"))
    go(0)
    expect(first).to_have_css("width","148px")
    tabs=viewers.get_by_role("tablist",name="工作表")
    tabs.get_by_role("tab",name=sheets[0]).press("ArrowRight")
    expect(grid.get_by_text("月报 000001",exact=True)).to_be_visible()
    expect(first).to_have_css("width","132px")
    tabs.get_by_role("tab",name=sheets[1]).press("Home")
    expect(grid.get_by_text("同步表 000001",exact=True)).to_be_visible()
    expect(first).to_have_css("width","148px")
    if not before:
        tabs.get_by_role("tab",name=sheets[0]).press("End")
        expect(grid.get_by_text("空白工作表",exact=True)).to_be_visible()
        assert all(q[0]!="空表" for q in requests)
    summary=dict(before=before,legacy=legacy,dense=dense,ordinary=ordinary,fallback=fallback,
        blocks=points,initial=requests_at_start,requests=requests,retained=retained,
        atTail=119999,scrollHeight=depth,rows=120000,cols=2048,mounted=mounted)
    (c.out/"sheet.json").write_text(json.dumps(summary,ensure_ascii=False,indent=2),encoding="utf8")
    print({**summary,"requests":len(requests)})
