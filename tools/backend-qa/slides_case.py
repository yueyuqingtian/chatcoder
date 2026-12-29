"""静态演示文稿：读取顺序、局部布局、内嵌图、非本地关系忽略、损坏/上限处理。"""
from io import BytesIO
from urllib.parse import urlencode
import warnings
from zipfile import ZipFile, ZIP_DEFLATED

from PIL import Image

P="http://schemas.openxmlformats.org/presentationml/2006/main"
A="http://schemas.openxmlformats.org/drawingml/2006/main"
R="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS=f'xmlns:p="{P}" xmlns:a="{A}" xmlns:r="{R}"'


def deck(path,kind):
    def pair(key,destination,external=False):
        extra=' TargetMode="External"' if external else ""
        return f'<Relationship Id="{key}" Target="{destination}"{extra}/>'
    def rel(*items):
        return "<Relationships>"+"".join(items)+"</Relationships>"
    with ZipFile(path,"w",compression=ZIP_DEFLATED) as z:
        count=201 if kind=="long" else (0 if kind=="empty" else 2)
        order="".join(f'<p:sldId id="{j+255}" r:id="page{j}"/>' for j in range(count,0,-1))
        z.writestr("ppt/presentation.xml",
            f'<p:presentation {NS}><p:sldIdLst>{order}</p:sldIdLst><p:sldSz cx="12000000" cy="6400000"/></p:presentation>')
        z.writestr("ppt/_rels/presentation.xml.rels",rel(pair("page1","slides/slide1.xml"),pair("page2","slides/slide2.xml")))
        placeholder='<p:nvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>'
        frame='<a:xfrm><a:off x="570" y="900"/><a:ext cx="45000" cy="11000"/></a:xfrm>'
        z.writestr("ppt/slideLayouts/main.xml",f'<p:sldLayout {NS}><p:sp>{placeholder}<p:spPr>{frame}</p:spPr></p:sp></p:sldLayout>')
        for i in (1,2):
            raw=f"""<p:sld {NS}><p:cSld>
              <p:bg><p:bgPr><a:solidFill><a:srgbClr val="b4c4dd"/></a:solidFill></p:bgPr></p:bg>
              <p:spTree><p:sp>{placeholder}<p:spPr><a:solidFill><a:srgbClr val="112233"/></a:solidFill></p:spPr>
                <p:txBody><a:p><a:pPr algn="ctr"/><a:r><a:rPr b="true" sz="2800"/><a:t>合成 {i}</a:t></a:r></a:p></p:txBody>
              </p:sp><p:pic><p:blipFill><a:blip r:embed="img"/></p:blipFill></p:pic>
             </p:spTree></p:cSld></p:sld>"""
            if kind=="broken":raw="<incomplete"
            if kind=="oversize":raw=" "*(2*1024*1024+1)
            z.writestr(f"ppt/slides/slide{i}.xml",raw)
            image=pair("img","../media/sample.png") if i==2 else pair("img","https://qa.invalid/ignored.png",True)
            z.writestr(f"ppt/slides/_rels/slide{i}.xml.rels",rel(image,pair("layout","../slideLayouts/main.xml")))
        tiny=BytesIO()
        Image.new("RGB",(2,2),"#207754").save(tiny,format="PNG")
        z.writestr("ppt/media/sample.png",tiny.getvalue())
        if kind=="duplicate":
            with warnings.catch_warnings():
                warnings.simplefilter("ignore",UserWarning)
                z.writestr("ppt/media/sample.png",tiny.getvalue())


def seed(root):
    assert root.name=="diff" and root.parent.name.startswith("chatcoder-synthetic-")
    folder=root/"uploads"/"1234567890abcdef"
    assert folder.resolve().is_relative_to(root)
    for kind in ("sample","broken","duplicate","oversize","long","empty"):
        deck(folder/(kind+".pptx"),kind)
    (folder/"show.ppsx").write_bytes((folder/"sample.pptx").read_bytes())
    (folder/"bad.pptx").write_bytes(b"bad")


async def verify(req):
    async def read(name):
        return await req("GET","preview/slides?"+urlencode({"file_id":"1234567890abcdef","filename":name,"source":"upload"}),reps=0)
    for name in ("sample.pptx","show.ppsx"):
        result=await read(name)
        first,second=result["slides"]
        assert [s["items"][0]["text"] for s in [first,second]]==["合成 2","合成 1"]
        assert first["items"][0]["x"]==570 and first["items"][0]["bold"]
        assert first["items"][0]["align"]=="center" and first["background"]=="#b4c4dd"
        assert len(second["items"])==1 and result["media"][first["items"][1]["image"]].startswith("data:image/png;base64,")
        assert "qa.invalid" not in str(result)
    for name in ("qa.txt","broken.pptx","duplicate.pptx","oversize.pptx","long.pptx","empty.pptx","bad.pptx"):
        await read(name)
