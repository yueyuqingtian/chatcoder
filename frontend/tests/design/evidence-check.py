"""离线审稿页走查。只读指定审稿本，不允许网络、表单或导航到其他目录。"""
from pathlib import Path
from argparse import ArgumentParser
from hashlib import sha256
from playwright.sync_api import sync_playwright,expect
import json
import re


ROOT=Path(__file__).resolve().parents[3]/"tmp_workbench_1216_designsys"


def key(file):
    return sha256(file.read_bytes()).hexdigest()


def run(args):
    if not __debug__ or not re.fullmatch("[a-z0-9-]{1,32}",args.label):raise ValueError(args.label)
    tour=args.journey
    count=19 if tour else 21
    folder=ROOT/(("dec17-tour-" if tour else "dec17-book-")+args.label)
    dest=ROOT/(("dec17-tour-proof-" if tour else "dec17-proof-")+args.label)
    entry=folder/"index.html"
    assert entry.resolve()==entry and key(entry)==args.sha.lower()
    dest.mkdir(exist_ok=False)
    report={"entry":key(entry),"images":0,"errors":[],"passed":False}
    errors=report["errors"]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        p=browser.new_page(viewport={"width":1280,"height":860},locale="zh-CN",service_workers="block")
        p.set_default_timeout(4200)
        p.route(re.compile("^https?://"),lambda r:(errors.append("network"),r.abort()))
        p.on("pageerror",lambda e:errors.append(str(e)[:120]))
        p.on("console",lambda m:errors.append(m.text[:145]) if m.type=="error" else None)
        try:
            p.goto(entry.as_uri())
            expect(p.locator("nav button")).to_have_count(count)
            def capture(tag):
                assert p.evaluate("document.documentElement.scrollWidth-innerWidth")<=1
                p.evaluate("Promise.all([...document.querySelectorAll('.board img')].map(i=>i.decode()))")
                p.screenshot(path=str(dest/(tag+".png")))
            pairs=p.evaluate("proof.cases.flatMap(c=>c.views.flatMap(v=>v.pair.map(i=>({...i,w:v.width,h:v.height}))))")
            assert len(pairs)==len(set(x["url"] for x in pairs))==(80 if tour else 148)
            for x in pairs:
                assert re.fullmatch(r"proof/(legacy|vue)-[a-z]+-[0-9]+\.png",x["url"])
                image=folder/x["url"]
                assert image.resolve()==image and key(image)==x["sha"]
            report["images"]=len(pairs)
            # 每张图还须能被实际审阅页读取；文件哈希正确不足以证明链接可用。
            assert p.evaluate("""async rows=>{
              for(const row of rows){
                const image=new Image();
                image.src=row.url;
                await image.decode();
                if(image.naturalWidth!==row.w||image.naturalHeight!==row.h)return false;
              }
              return true;
            }""",pairs)
            capture("wide")
            p.locator("button[data-route=reuse]" if tour else "button[data-route=usage]").click()
            p.locator(".sizes [data-w='320']").click()
            capture("pair-320")
            p.locator("#overlay").click()
            p.locator("#reveal").press("ArrowLeft")
            expect(p.locator("#reveal")).to_have_value("49")
            p.locator("#new").click(position={"x":250,"y":150})
            expect(p.locator("#zoomtitle")).to_contain_text("默认入口")
            p.locator("#other").click()
            expect(p.locator("#zoomtitle")).to_contain_text("兼容入口")
            p.keyboard.press("Escape")
            expect(p.locator("dialog")).not_to_be_visible()
            p.keyboard.press("/")
            p.locator("#query").fill("导入技能" if tour else "工作树")
            p.keyboard.press("Enter")
            expect(p.locator("#name")).to_have_text("导入技能" if tour else "工作树")
            p.keyboard.press("Escape")
            expect(p.locator("nav button:visible")).to_have_count(count)
            p.keyboard.press("Escape")
            expect(p.locator("button[data-route=skill]" if tour else "button[data-route=worktrees]")).to_be_focused()
            p.keyboard.press("ArrowLeft")
            expect(p.locator("#name")).to_have_text("导入插件" if tour else "索引库")
            p.set_viewport_size(dict(width=320,height=680))
            p.reload()
            p.locator("#catalog").click()
            p.locator("button[data-route=mini]" if tour else "button[data-route=models]").click()
            expect(p.locator("#boundary")).to_be_visible()
            capture("phone")
            p.locator("#pair").click()
            p.locator("#next").click()
            capture("phone-pair")
            p.set_viewport_size(dict(width=840,height=670))
            p.locator("#overlay").click()
            p.locator(".sizes [data-w='1360']" if tour else ".sizes [data-w='1390']").click()
            capture("tablet")
            assert not errors and key(entry)==report["entry"]
            report["passed"]=True
            print(report,flush=True)
        except Exception:
            p.screenshot(path=str(dest/"failure.png"))
            print("errors",errors[:2])
            raise
        finally:
            browser.close()
            report["shots"]={f.name:key(f) for f in dest.glob("*.png")}
            (dest/"receipt.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("label")
    cli.add_argument("--sha",required=True)
    cli.add_argument("--journey",action="store_true")
    run(cli.parse_args())
