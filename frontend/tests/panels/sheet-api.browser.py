"""使用后端 ASGI 合成路径原样回执，而非手写工作表 API。无用户文件、无网络。"""
import json,sys
from hashlib import sha256
from pathlib import Path
from playwright.sync_api import expect
from panel_fixture import open_panel,root

if not __debug__:raise SystemExit("请启用断言")
legacy="--legacy" in sys.argv
if legacy:sys.argv.remove("--legacy")
source=Path(sys.argv.pop(sys.argv.index("--fixture")+1))
sys.argv.remove("--fixture")
raw=source.read_bytes()
response=json.loads(raw)
assert set(response)=={"workbook","0","200"}
assert response["workbook"]["sheets"]==[dict(name="同步表",rows=120000,cols=2048)]
name="后端窗口.xlsx"
requests=[]
def api(method,path,args,req):
    if method!="GET":return None
    if path in ("/api/preview/children","/api/projects/1/tree"):
        return dict(path=root,children=[dict(name=name,path=root+"/"+name,type="file")])
    if path in ("/api/preview/stat","/api/preview/resource","/api/preview/text"):
        return dict(name=name,path=root+"/"+name,kind="spreadsheet",exists=True,is_dir=False,size=1234,truncated=False)
    if path=="/api/preview/workbook":return response["workbook"]
    if path=="/api/preview/region":
        assert args.get("sparse")=="true" and args["sheet"]=="同步表",args
        assert args["col"]=="0" and args.get("rows","200")=="200" and args.get("cols","50")=="50",args
        key=args["row"]
        requests.append([key,len(response[key]["cells"])])
        return response[key]

with open_panel("files",api,ordinary=True,legacy=legacy) as c:
    p=c.page
    c.panel.get_by_text(name,exact=True).first.click()
    grid=c.panel.get_by_role("region",name="只读工作表")
    expect(c.panel.locator(".resource-sheet")).to_have_attribute("data-renderer","legacy" if legacy else "vue")
    for text in ["第1行","0","FALSE","=1+2（无缓存结果）"]:
        expect(grid.get_by_text(text,exact=True)).to_be_visible(timeout=12000)
    assert grid.locator(".resource-cell").evaluate_all("""els=>els.some(e=>
        !e.textContent&&getComputedStyle(e).backgroundColor==='rgb(100, 170, 210)')""")
    expect(grid.locator(".resource-column").first).to_have_css("width","168px")
    grid.screenshot(path=str(c.out/"api-start.png"))
    grid.evaluate("el=>el.scrollTo(0,195*28+20)")
    expect(grid.get_by_text("第201行",exact=True)).to_be_visible()
    anchor=grid.get_by_text("合并区 199",exact=True)
    expect(anchor).to_have_count(1)
    expect(anchor).to_have_css("height","112px")
    expect(anchor).to_have_css("width","192px")
    grid.evaluate("el=>el.scrollTo(510,195*28+20)")
    p.wait_for_function("""()=>Array.from(document.querySelectorAll('.resource-cell')).some(
      e=>!e.textContent&&e.offsetWidth===192&&e.offsetHeight===140)""")
    grid.screenshot(path=str(c.out/"api-merged.png"))
    grid.evaluate("el=>el.scrollTo(0,0)")
    expect(grid.get_by_text("第1行",exact=True)).to_be_visible()
    assert requests==[["0",256],["200",252]],requests
    print(json.dumps(dict(legacy=legacy,requests=requests,sha=sha256(raw).hexdigest(),reread=0)))
