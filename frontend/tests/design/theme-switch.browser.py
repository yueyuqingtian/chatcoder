"""主题切换中检查 SVG/标题的首帧颜色与意外过渡数；仅离线模型夹具。"""
from argparse import ArgumentParser
from pathlib import Path
import json, runpy
from playwright.sync_api import sync_playwright

Catalog=runpy.run_path(str(Path(__file__).resolve().parents[1]/"models"/"fixture.py"))["Catalog"]
switch="""async ({scheme,off})=>{
  const html=document.documentElement;
  if(off) html.dataset.motion="off";
  html.dataset.theme=scheme;
  const read=()=>{
    const color=q=>getComputedStyle(document.querySelector(q)).color;
    return [color(".ui-page-symbol"),color(".ui-page-symbol svg"),color(".ui-page-title"),
            color(".wb-settings .sb-nav-icon"),color(".wb-settings .sb-nav-icon svg")];
  };
  const first=read();
  const transitions=document.getAnimations().filter(x=>x.transitionProperty==="color").length;
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  const next=read();
  await new Promise(resolve=>setTimeout(resolve,1100));
  return {first, next, last:read(),transitions};
}"""


def run(dist,out,baseline):
    out.mkdir(exist_ok=True,parents=True)
    stats={}
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        for off in (False, True):
            page=b.new_page(viewport={"width":1380,"height":900},service_workers="block",color_scheme="light",
                            reduced_motion="no-preference" if off else "reduce")
            db=Catalog(dist)
            db.install(page)
            page.goto("http://local.ui/index.html",timeout=90000)
            page.get_by_role("button",name="连接模型",exact=True).click()
            page.locator(".wb-models [data-model]").first.wait_for(timeout=24000)
            page.wait_for_timeout(1000)
            for scheme in ("dark","light"):
                key=("off" if off else "reduce")+"-"+scheme
                row=page.evaluate(switch,{"scheme":scheme,"off":off})
                stats[key]=row
                print(key,row["transitions"],row["first"]==row["last"],flush=True)
                page.screenshot(path=str(out/(key+".png")))
                if not baseline:
                    assert row["first"]==row["next"]==row["last"],row
                    assert row["first"][0]==row["first"][1] and row["first"][3]==row["first"][4],row
                    assert row["transitions"]==0,row
            assert not db.writes and not db.errors and not db.blocked,(db.errors,db.blocked)
            page.close()
        b.close()
    (out/"switch.json").write_text(json.dumps(stats,indent=2),encoding="utf8")


if __name__=="__main__":
    parser=ArgumentParser()
    parser.add_argument("dist",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--baseline",action="store_true")
    a=parser.parse_args()
    run(a.dist,a.out,a.baseline)
