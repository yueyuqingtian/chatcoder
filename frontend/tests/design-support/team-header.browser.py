"""普通包：英文 Team 工作区在极窄窗口的菜单命中、抽屉、草稿与焦点。无网络及真实项目。"""
from argparse import ArgumentParser
from pathlib import Path
import json
import runpy

from playwright.sync_api import sync_playwright


fixture = runpy.run_path(str(Path(__file__).resolve().parents[1] / "design" / "room.browser.py"))
probe = """() => {
  const visible = q => [...document.querySelectorAll(q)].filter(el => {
    const s=getComputedStyle(el);
    return !el.closest('[inert]') && el.getClientRects().length && s.visibility==='visible' && +s.opacity>0
  });
  const box = el => {
    const {x,y,right,bottom,width:w,height:h} = el.getBoundingClientRect();
    return {x,y,w,h,right,bottom, label:el.getAttribute('aria-label') || el.className,
      disabled:el.matches(':disabled'), hit:el.contains(document.elementFromPoint(x+w/2,y+h/2))}
  };
  const open = document.querySelector('.nav-cluster .sb-nav-arrow[aria-expanded]')?.getAttribute("aria-expanded")==="true";
  const buttons = visible('.nav-cluster button,.win-cluster button,.titlebar button'+(open?'':',.co-head button')).map(box);
  const misses = buttons.filter(b => b.x<0 || b.y<0 || b.right>innerWidth+1 || b.w<24 || b.h<24
    || (!b.disabled&&!b.hit));
  const overlaps=[];
  for (const [i,a] of buttons.entries()) for (const b of buttons.slice(i+1)) {
    if (Math.min(a.right,b.right)-Math.max(a.x,b.x)>1 && Math.min(a.bottom,b.bottom)-Math.max(a.y,b.y)>1)
      overlaps.push([a.label,b.label]);
  }
  const mode = visible('.nav-cluster > .btn strong')[0];
  const root = document.documentElement;
  const title = document.querySelector(".co-head-title>b");
  const head = document.querySelector(".co-head");
  return {buttons, misses, overlaps, mode:mode?.innerText, modeX:mode?.getBoundingClientRect().x,
    headOverflow:head.scrollWidth-head.clientWidth, title:title?.clientWidth || 0,
    active:visible('.co-head button').length,
    navBottom:visible('.nav-cluster')[0]?.getBoundingClientRect().bottom,
    scrims:visible('.wb-scrim').map(el=>el.getBoundingClientRect().top),
    overflow:root.scrollWidth-innerWidth, theme:root.dataset.theme, lang:root.lang,
    language:root.dataset.lang, font:getComputedStyle(root).fontSize};
}"""


def check(browser, args, dark, result):
    view = "dark" if dark else "light"
    page, errors, calls = fixture["open_room"](browser, args.dist, [fixture["sample_room"]()], width=390, height=740)
    loc = page.locator
    draft = loc(".co-composer textarea").first
    draft.wait_for()
    page.emulate_media(color_scheme=view, reduced_motion="reduce" if dark else "no-preference")
    page.evaluate("""localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language:'en'}))""")
    page.reload(timeout=90000)
    draft.wait_for()
    if args.css:
        page.add_style_tag(path=str(args.css))
    seed = "Confirm the reading position before publishing."
    draft.fill(seed)
    switch = loc('.nav-cluster > .btn')
    drawer = loc('.nav-cluster .sb-nav-arrow[aria-expanded]')
    menu = loc('.mode-switch-menu')
    options = menu.locator('[role=menuitemradio]')

    def snapshot(key):
        page.wait_for_timeout(290)
        page.screenshot(path=str(args.out / (key + ".png")))
        return page.evaluate(probe)

    if args.layout:
        for width in (320, 343, 390, 399, 400, 420, 440, 475, 500, 526, 550, 575, 600, 620, 640, 675, 718, 860):
            page.set_viewport_size(dict(width=width, height=740))
            key = f"{view}-{width}"
            if drawer.get_attribute("aria-expanded") == "true":
                drawer.click()
            data = snapshot(key)
            result[key] = dict(workspace=data, errors=errors[:], writes=sum(r["method"] != "GET" for r in calls))
            print(key, "title", data["title"], "overflow", data["headOverflow"], "misses",
                  [m["label"] for m in data["misses"]], "overlaps", data["overlaps"], flush=True)
            (args.out/"team-header.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
        page.close()
        return
    for width in [320, 390]:
        page.set_viewport_size(dict(width=width, height=740))
        key = f"{view}-{width}"
        if drawer.get_attribute("aria-expanded") == "true":
            drawer.click()
        frame = result[key] = dict(workspace=snapshot(key))
        switch.focus()
        page.keyboard.press("Enter")
        menu.wait_for()
        frame["menu"] = options.evaluate_all("""es=>es.map(e=>{
          const r=e.getBoundingClientRect();
          return {title:e.querySelector("strong").innerText, checked:e.getAttribute("aria-checked"),
            within:r.x>=0 && r.right<=innerWidth+1 && r.height>=24,
            hit:e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}
        })""")
        page.screenshot(path=str(args.out / (key + "-menu.png")))
        page.keyboard.press("Escape")
        menu.wait_for(state="hidden")
        page.wait_for_timeout(180)
        frame["focusRestored"] = switch.evaluate("e=>document.activeElement===e")
        switch.click()
        options.last.click()
        menu.wait_for(state="hidden")
        members = loc(".co-head-members")
        members.click()
        popup = loc(".co-member-menu")
        popup.wait_for()
        page.wait_for_timeout(190)
        frame["memberMenu"]=popup.evaluate("""e=>{
          const r=e.getBoundingClientRect();
          return {left:r.left, right:r.right, overflow:e.scrollWidth-e.clientWidth,
            height:r.height, keyboard:!!e.contains(document.activeElement)};
        }""")
        page.screenshot(path=str(args.out / (key + "-members.png")))
        page.keyboard.press("Escape")
        popup.wait_for(state="hidden")
        page.wait_for_timeout(150)
        frame["memberFocus"] = members.evaluate("e=>document.activeElement===e")
        drawer.click()
        frame["drawer"] = snapshot(key + "-drawer")
        assert drawer.get_attribute("aria-expanded") == "true", key
        page.keyboard.press("Escape")
        page.wait_for_timeout(290)
        frame["drawerClosed"] = drawer.get_attribute("aria-expanded") == "false"
        if not frame["drawerClosed"]:
            drawer.click()
        frame["draft"] = draft.input_value() == seed
        frame["writes"] = sum(r["method"] != "GET" for r in calls)
        frame["errors"] = errors[:]
        (args.out/"team-header.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
        print(key, frame["workspace"]["lang"], frame["workspace"]["font"], frame["workspace"]["misses"],
              frame["drawer"]["misses"], frame["drawerClosed"], "draft", frame["draft"], flush=True)
    page.close()


def main(args):
    assert (args.dist / "index.html").is_file() and not (args.dist / "performance.html").exists()
    args.out.mkdir(parents=True, exist_ok=True)
    result = {}
    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True)
        for dark in [False, True]:
            check(b, args, dark, result)
        b.close()
    for key, row in result.items():
        assert not row["errors"] and not row["writes"], key
        data = row["workspace"]
        assert data["title"] >= 42 and data["headOverflow"] <= 1 and data["active"] >= 3, key
        assert not data["misses"] and not data["overlaps"] and data["overflow"] <= 1, key
        if args.layout:
            continue
        member = row["memberMenu"]
        assert member["left"] >= 0 and member["right"] <= int(key.split("-")[-1])+1, key
        assert member["overflow"] <= 1 and member["height"] >= 100 and row["memberFocus"], key
        assert row["focusRestored"] and row["drawerClosed"] and row["draft"], key
        assert [b["title"] for b in row["menu"]] == ["Chat", "Team"], key
        assert [b["checked"] for b in row["menu"]] == ["false", "true"], key
        assert all(b["within"] and b["hit"] for b in row["menu"]), key
        for stage in ("workspace", "drawer"):
            data = row[stage]
            assert not data["misses"] and not data["overlaps"] and data["overflow"] <= 1, (key, stage)
            assert data["font"] == "18px" and data["language"] == "en", key
            if args.document_lang:
                assert data["lang"] == "en", key
            assert data["mode"] == "Team" and data["modeX"] >= 12, key
            assert all(top >= data["navBottom"]-1 for top in data["scrims"]), key


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--layout", action="store_true")
    parser.add_argument("--css", type=Path, help="仅用于诊断预览；正式回归禁止传入临时 CSS。")
    parser.add_argument("--document-lang", action="store_true")
    main(parser.parse_args())
