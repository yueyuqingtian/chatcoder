"""普通工作台亮暗两套已安装/本地筛选框：可见占位字、可访问名、键盘回焦。
Naive 的原生 ::placeholder 为透明，实际由同层 span 绘制。使用实拍像素与前景合成互验。
仅复用离线 fixture，不扫描真实清单。"""
from argparse import ArgumentParser
from collections import Counter
from math import floor,ceil
from pathlib import Path
from PIL import Image
import json,runpy
from playwright.sync_api import sync_playwright,expect

HERE=Path(__file__).resolve().parent
S=runpy.run_path(str(HERE/"local-shelf.browser.py"))
R,G=S["R"],S["G"]
PROBE="""node=>{
  const box=node.closest('.n-input'),span=box.querySelector('.n-input__placeholder span');
  if(node.value||!span||span.innerText!==node.placeholder)throw Error('没有空字段的可见占位字');
  const hint=getComputedStyle(span),native=getComputedStyle(node,'::placeholder');
  const range=document.createRange();range.selectNodeContents(span);
  const text=range.getBoundingClientRect(), rect=box.getBoundingClientRect();
  if(!text.width||!text.height||text.left<rect.left||text.right>rect.right+1)throw Error('提示被截断');
  const x=text.x+text.width/2,y=text.y+text.height/2;
  if(!box.contains(document.elementFromPoint(x,y)))throw Error('提示不可达或被遮挡');
  const c=document.createElement("canvas").getContext("2d",{willReadFrequently:true});
  function rgba(color){
    c.clearRect(0,0,1,1);c.fillStyle=color;c.fillRect(0,0,1,1);
    return Array.from(c.getImageData(0,0,1,1).data);
  }
  function over(color,base){
    const a=color[3]/255,b=base[3]/255*(1-a),alpha=a+b;
    return alpha?[...base.slice(0,3).map((x,i)=>(color[i]*a+x*b)/alpha),alpha*255]:[0,0,0,0];
  }
  let fg=rgba(hint.webkitTextFillColor||hint.color),bg=[0,0,0,0],opacity=1;
  for(let n=span;n;n=n.parentElement){
    const s=getComputedStyle(n);
    if(s.visibility!=='visible'||s.backgroundImage!=='none'||s.filter!=='none'||s.mixBlendMode!=='normal')
      throw Error('需要另行分析背景层');
    const bottom=rgba(s.backgroundColor);
    fg=over(fg,bottom);bg=over(bg,bottom);
    fg[3]*=+s.opacity;bg[3]*=+s.opacity;opacity*=+s.opacity;
  }
  const white=[255,255,255,255],nativeInk=rgba(native.webkitTextFillColor||native.color);
  if(nativeInk[3]*native.opacity>0)throw Error('原生和组件提示叠字');
  const color=v=>over(v,white).slice(0,3).map(Math.round);
  return {color:hint.color,fill:hint.webkitTextFillColor,opacity,ua:native.color,uaOpacity:native.opacity,
          fg:color(fg),bg:color(bg),x:text.x,y:text.y,w:text.width,h:text.height,focus:node.matches(':focus-visible')};
}"""


def ratio(a,b):
    def lum(color):
        linear=[v/12.92 if v<=.04045 else ((v+.055)/1.055)**2.4 for v in (x/255 for x in color)]
        return sum(x*y for x,y in zip(linear,[.2126,.7152,.0722]))
    x,y=lum(a),lum(b)
    return (max(x,y)+.05)/(min(x,y)+.05)


def corroborate(file,data):
    # 仅读取原生窗口截图中真实文字矩形。抗锯齿像素不是 WCAG 颜色；不把像素比当规范结果。
    x,y,w,h=(data[k] for k in ("x","y","w","h"))
    with Image.open(file) as im:
        assert 0<=x and 0<=y and x+w<=im.width+1 and y+h<=im.height+1
        px=im.load()
        samples=Counter(px[i,j][:3] for i in range(ceil(x),floor(x+w)) for j in range(ceil(y),floor(y+h)))
    bg=samples.most_common(1)[0][0]
    err=max(abs(i-j) for i,j in zip(bg,data["bg"]))
    best=min(max(abs(i-j) for i,j in zip(k,data["fg"])) for k in samples)
    data.update(ratio=ratio(data["fg"],data["bg"]),pixelBackground=bg,error=err,nearestInk=best)
    assert err<=3 and best<=20,(file,data)


def run(browser,a):
    p,nav,cat,calls=R["prepare"](browser,a)
    p.set_default_timeout(8500)
    cases={}
    try:
        p.evaluate(S["INSTALL"])
        R["enter"](p,nav,a,"extensions")
        section=p.get_by_role("region",name="界面插件")
        button=section.get_by_role("button",name="查看本地清单",exact=True)
        button.press("Enter")
        expect(section.locator("ul.wb-local-readout li")).to_have_count(16)
        for w in [1390,320]:
            p.set_viewport_size(dict(width=w,height=740 if w==320 else 820))
            p.mouse.move(1,1)
            for key,label in [("installed","搜索已安装项"),("local","筛选本地清单")]:
                field=p.get_by_role("textbox",name=label,exact=True)
                expect(field).to_have_count(1)
                button.focus()
                field.scroll_into_view_if_needed()
                for state in ["rest","focus"]:
                    tag=f"{w}-{key}-{state}"
                    if state=="focus":
                        field.focus()
                        p.keyboard.press("Shift+Tab")
                        expect(field).not_to_be_focused()
                        p.keyboard.press("Tab")
                        expect(field).to_be_focused()
                    p.wait_for_timeout(420)
                    row=field.evaluate(PROBE)
                    file=a.out/(tag+".png")
                    p.screenshot(path=str(file))
                    corroborate(file,row)
                    cases[tag]=row
                    print(tag,row["fg"],row["bg"],round(row["ratio"],3),row["opacity"],row["focus"],flush=True)
                    assert row["focus"]==(state=="focus")
        assert p.evaluate("window.callsForShelf")==1
        assert not cat.errors and not cat.blocked and not cat.writes
        return cases
    except Exception:
        p.screenshot(path=str(a.out/"failure.png"))
        raise
    finally:
        p.close()


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--dark",action="store_true")
    cli.add_argument("--compare",choices=["before","after"])
    a=cli.parse_args()
    a.dist=a.dist.resolve(strict=True)
    a.out=a.out.resolve()
    a.legacy=False
    a.reduce=a.dark
    a.font=18 if a.dark else 14
    if not __debug__ or a.out.is_relative_to(a.dist) or (a.dist/"performance.html").exists():
        cli.error("仅接受普通构建和独立输出")
    a.out.mkdir(parents=True,exist_ok=False)
    build=G["manifest"](a.dist)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        rows=run(b,a)
        b.close()
    assert G["manifest"](a.dist)==build and len(rows)==8
    low=[k for k,v in rows.items() if v["ratio"]<4.5]
    (a.out/"hints.json").write_text(json.dumps(dict(build=build,dark=a.dark,
        rows=rows,below=low,compare=a.compare,script=G["digest"](Path(__file__)),
        shots={f.name:G["digest"](f) for f in a.out.glob("*.png")}),ensure_ascii=False,indent=2),encoding="utf8")
    if a.compare=="before":assert set(low)>={"320-installed-rest","320-local-rest"}
    if a.compare=="after":assert not low,low
