"""Load only the generated, hash-pinned local comparison book and exercise every selector."""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
import json,re
from playwright.sync_api import expect,sync_playwright

def verify(label,expected,out):
    assert __debug__ and re.fullmatch("[a-z0-9-]{1,24}",label)
    root=Path(__file__).resolve().parents[3]/"tmp_workbench_1216_designsys"
    folder=root/("dec17-native-book-"+label)
    home=folder/"index.html"
    assert home.is_file() and home.resolve()==home
    html=home.read_bytes()
    assert sha256(html).hexdigest()==expected
    data=json.loads(html.decode().split("<script>const proof=",1)[1].split(";\n",1)[0])
    assert data["count"]==148 and len(data["cases"])==21 and data["version"]==label
    out=out.absolute()
    assert out.parent==root and out.resolve()==out
    out.mkdir(exist_ok=False)
    files={home.as_uri().casefold()}
    for scene in data["cases"]:
        for slot in scene["views"]:
            for img in slot["pair"]:
                assert re.fullmatch(r"proof/(legacy|vue)-[a-z]+-\d{3,4}\.png",img["url"])
                path=folder/img["url"]
                assert path.resolve()==path and sha256(path.read_bytes()).hexdigest()==img["sha"]
                files.add(path.as_uri().casefold())
    assert len(files)==149
    result={"passed":False,"html":expected,"files":len(files),"errors":[],"pages":{}}
    errors=result["errors"]
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        try:
            p=b.new_page(viewport=dict(width=1512,height=900),service_workers="block")
            p.set_default_timeout(5000)
            def guard(r):
                if r.request.url.casefold() in files:return r.continue_()
                errors.append(r.request.url)
                r.abort()
            p.route("**/*",guard)
            p.on("pageerror",lambda e:errors.append(str(e)[:150]))
            p.goto(home.as_uri())
            for scene in data["cases"]:
                key=scene["key"]
                p.locator('button[data-route="'+key+'"]').click()
                expect(p.locator("#name")).to_have_text(scene["title"])
                result["pages"][key]=[]
                for slot in scene["views"]:
                    p.locator('button[data-w="'+str(slot["width"])+'"]').click()
                    for i,selector in enumerate(("#old img","#new img")):
                        image=p.locator(selector)
                        expect(image).to_have_attribute("src",slot["pair"][i]["url"])
                        dims=image.evaluate("async img=>{await img.decode();return [img.naturalWidth,img.naturalHeight]}")
                        assert dims==[slot["width"],slot["height"]],(key,dims)
                    result["pages"][key].append(slot["width"])
            p.locator("#prev").press("Enter")
            p.locator("#overlay").click()
            p.locator("#reveal").press("ArrowRight")
            p.locator("#pair").click()
            p.locator("#old").click()
            p.locator("#other").click()
            expect(p.locator("#full")).to_have_attribute("src",re.compile("^proof/vue-"))
            p.keyboard.press("Escape")
            p.set_viewport_size(dict(width=390,height=750))
            p.locator("#catalog").click()
            p.locator("#query").fill("appearance")
            p.locator('[data-route="appearance"]').click()
            expect(p.locator("#name")).to_have_text("外观")
            assert p.evaluate("()=>document.documentElement.scrollWidth<=innerWidth+1")
            p.screenshot(path=str(out/"mobile.png"))
            p.set_viewport_size(dict(width=1512,height=900))
            p.locator('[data-w="1390"]').click()
            p.locator("#new img").evaluate("img=>img.decode()")
            p.screenshot(path=str(out/"desktop.png"))
            assert not errors,errors
            result["passed"]=True
        finally:
            b.close()
            (out/"receipt.json").write_text(json.dumps(result,indent=2,ensure_ascii=False),encoding="utf-8")
        print("OK",expected,len(result["pages"]),sum(len(x)*2 for x in result["pages"].values()))

if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("label")
    cli.add_argument("expected")
    cli.add_argument("out",type=Path)
    b=cli.parse_args()
    verify(b.label,b.expected,b.out)
