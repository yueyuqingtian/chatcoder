"""只生成临时预览资源；BIFF8 使用仓库自带的合成样式样本。"""
from pathlib import Path
from urllib.parse import urlencode
import shutil


def seed(root):
    assert root.name=="diff" and root.parent.name.startswith("chatcoder-synthetic-")
    folder=root/"uploads"/"1234567890abcdef"
    assert folder.resolve().is_relative_to(root)
    (folder/"sample.csv").write_text('姓名,备注\n示例,"两行\n文字"\n末行,1,2',encoding="utf-8-sig",newline="")
    (folder/"tabs.tsv").write_text("列一\t列二\na\tb",encoding="utf-16",newline="")
    (folder/"broken.xlsx").write_bytes(b"broken file")
    shutil.copyfile(Path(__file__).resolve().parents[2]/"server/tests/fixtures/preview-styles.xls",folder/"legacy.xls")
    import openpyxl
    from openpyxl.styles import Alignment, Border,Font,PatternFill,Side
    from datetime import datetime
    book=openpyxl.Workbook()
    sheet=book.active
    sheet.title="数据"
    sheet["A1"]="合并标题"
    sheet.merge_cells("A1:C2")
    sheet["A1"].font=Font(bold=True,color="FF112233")
    sheet["A1"].fill=PatternFill("solid",fgColor="FFFFEEAA")
    sheet["B202"]=.125
    sheet["B202"].number_format="0.0%"
    sheet["C203"]="=1+2"
    sheet["A204"]=datetime(2024,1,1,15,16,2)
    sheet["B204"]=True
    sheet["A205"]=45292
    sheet["A205"].number_format="yyyy-mm-dd"
    sheet["B205"]=.5
    sheet["B205"].number_format="hh:mm"
    sheet["C204"]=12345.5
    sheet["C204"].number_format='"$"#,##0.00'
    sheet["C204"].alignment=Alignment(horizontal="right",vertical="bottom",wrap_text=True)
    sheet["C204"].border=Border(top=Side(style="thin",color="123456"))
    sheet.column_dimensions["C"].width=24
    sheet.row_dimensions[204].height=36
    book.create_sheet("下一张")
    book.save(folder/"table.xlsx")


async def verify(req):
    async def read(filename,sheet=None,**extra):
        values={"file_id":"1234567890abcdef","filename":filename,"source":"upload"}
        values.update(extra)
        if sheet is not None:
            values["sheet"]=sheet
        route="workbook" if sheet is None else "region"
        return await req("GET","preview/"+route+"?"+urlencode(values),reps=0)
    assert (await read("sample.csv"))["sheets"]==[{"name":"sample","rows":3,"cols":3}]
    assert (await read("sample.csv","sample",row=1,col=1,rows=1))["cells"][0]["text"]=="两行\n文字"
    await read("tabs.tsv")
    await read("tabs.tsv","tabs")
    for filename in ("broken.xlsx","qa.txt"):
        await read(filename)
    for filename,title in [("table.xlsx","数据"),("legacy.xls","样式")]:
        meta=await read(filename)
        assert meta["sheets"][0]["rows"]>200
        first=await read(filename,title,row=1,col=1,rows=2,cols=2)
        assert first["merges"]==[[0,0,2,3]]
        anchor=first["cells"][0]
        assert anchor["row"]==anchor["col"]==0 and anchor["style"]["fontWeight"]=="bold"
        second=await read(filename,title,row=200)
        if filename.endswith(".xlsx"):
            assert anchor["style"]["backgroundColor"]=="#FFEEAA"
            assert any(c["text"]=="12.5%" for c in second["cells"])
            assert {"2024-01-01 00:00:00","12:00:00"}<={c["text"] for c in second["cells"]}
            assert any("无缓存结果" in c["text"] for c in second["cells"])
        else:
            assert any(c["text"]=="第 202 行" for c in second["cells"])
        await read(filename,"未知")
    await read("table.xlsx","下一张")
    await read("table.xlsx","数据",row=999999,col=12000)
    for args in [{"row":-1},{"col":"x"},{"rows":201},{"cols":0}]:
        await read("sample.csv","sample",**args)
