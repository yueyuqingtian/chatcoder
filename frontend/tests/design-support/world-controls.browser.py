"""六世界 × 明暗，隔离上下文持久偏好、真实合包；不连接服务，不发送任务。"""
from argparse import ArgumentParser
from pathlib import Path
from datetime import datetime, timezone
import json
import runpy

from playwright.sync_api import sync_playwright

source = runpy.run_path(str(Path(__file__).resolve().with_name("neutral-surfaces.browser.py")))
worlds = ["graphite", "forest", "campfire", "breeze", "tide", "sakura"]
long_text = "读完一章以后，请帮我把书签留在原处。\n" + "SailingNorth_"*128 + "\n" + "按段落编号保存。"*2400 + "回来。"

# 使用浏览器 sRGB 解析器把 color-mix/oklab 等归一化，不创建和替换页面 DOM。
probe = """e=>{
 const c=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
 const rgb=(c1)=>{c.clearRect(0,0,1,1);c.fillStyle=c1;c.fillRect(0,0,1,1);return Array.from(c.getImageData(0,0,1,1).data)};
 const hex=(d)=>'#'+d.slice(0,3).map(k=>k.toString(16).padStart(2,'0')).join('').toUpperCase();
 const lum=(d)=>d.slice(0,3).map(k=>k/255).map(x=>x<=0.04045?x/12.92:((x+0.055)/1.055)**2.4)
    .reduce((sum,x,i)=>sum+x*[.2126,.7152,.0722][i],0);
 const ratio=(a,b)=>Math.round(100*(.05+Math.max(lum(a),lum(b)))/(.05+Math.min(lum(a),lum(b))))/100;
 const styles=[]; for(let a=e;a;a=a.parentElement)styles.push(getComputedStyle(a));
 const s=styles[0], rect=e.getBoundingClientRect();
 c.fillStyle='white';c.fillRect(0,0,1,1);
 for(const style of styles.slice().reverse()){c.fillStyle=style.backgroundColor;c.fillRect(0,0,1,1)}
 const bg=Array.from(c.getImageData(0,0,1,1).data);
 c.fillStyle=s.color;c.fillRect(0,0,1,1);
 const fg=Array.from(c.getImageData(0,0,1,1).data);
 const outline=s.outlineStyle!='none' ? hex(rgb(s.outlineColor))+' '+s.outlineWidth : '';
 const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
 const composer=e.closest('.composer-main');
 const parentHook = e.closest('.sb-session');
 const host = composer || parentHook;
 const hostStyle = host && getComputedStyle(host);
 const hostRing = hostStyle && [hostStyle.borderTopColor,hostStyle.outline,hostStyle.boxShadow];
 const token=(name)=>{const value=s.getPropertyValue(name);return value?hex(rgb(value)):null};
 const intention={solid:token('--world-solid'),over:token('--world-over'),mark:token('--world-mark')};
 const ringContrast=outline?ratio(rgb(s.outlineColor),bg):null;
 return {fg:hex(fg),bg:hex(bg),contrast:ratio(fg,bg),outline,shadow:s.boxShadow,ringContrast,intention,hostRing,
   size:[rect.x,rect.y,rect.width,rect.height].map(Math.round),ink:hex(rgb(s.getPropertyValue('--wb-ink'))),
   accent:hex(rgb(s.getPropertyValue('--accent'))),composer:composer?getComputedStyle(composer).borderTopColor:null,
   focus:e.matches(':focus-visible'),hover:e.matches(':hover'),hit:e.contains(hit),overflow:e.scrollWidth-e.clientWidth};
}"""


def run(args):
    dist, out = args.dist.resolve(), args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    report, issues = {}, []
    if args.recent:
        now = datetime.now(timezone.utc).isoformat()
        for session in source["suite"]["sessions"]:
            session.update(created_at=now, last_activity_at=now)
    selector = {"chat": ".sb-session-title[aria-current=page]", "room": ".co-row-hit[aria-current=page]"}
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for scene in args.scenes or ["room", "chat"]:
            if scene == "chat":
                page, errors, calls = source["chat"](browser, dist, None)
            else:
                record = source["states"]["record"]("relay")
                record.update(updated=record["updated"]*1000, title="阅读器书签回看")
                record["queue"][0]["prompt"] = long_text
                page, errors, calls = source["room"]["open_room"](browser, dist, [record], False, 1440, 900)
            page.emulate_media(reduced_motion="reduce")
            page.set_default_timeout(9000)
            loc = page.locator

            def states(target, tab_from=None):
                target = target.first
                page.mouse.move(3, 3)
                page.evaluate("document.activeElement?.blur()")
                target.scroll_into_view_if_needed()
                idle = target.evaluate(probe)
                target.hover()
                over = target.evaluate(probe)
                page.mouse.move(3, 3)
                visited = []
                if tab_from is None:
                    page.keyboard.press("Tab")
                    target.focus()
                else:
                    tab_from.focus()
                    for _ in range(30):
                        page.keyboard.press("Tab")
                        active = target.evaluate("""e=>{
                            const a=document.activeElement,b=a.getBoundingClientRect();
                            return {reached:a===e,cls:String(a.className).slice(0,90),
                                    hit:a.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2))};
                        }""")
                        visited.append(active)
                        if active["reached"]:
                            break
                focused = target.evaluate(probe)
                return dict(idle=idle, hover=over, focused=focused, tabPath=visited,
                            fixed=idle["size"] == over["size"] == focused["size"],
                            usable=over["hover"] and focused["focus"] and focused["hit"])

            for world in args.worlds or worlds:
                for theme in ("light", "dark"):
                    name = f"{scene}-{world}-{theme}"
                    page.set_viewport_size(dict(width=1440, height=900))
                    page.evaluate("""([world,theme])=>{ localStorage.setItem('chatcoder.world',world);
                                  localStorage.setItem('chatcoder.theme',theme); }""", [world, theme])
                    page.reload(timeout=90000)
                    loc(f"html[data-world='{world}'][data-theme='{theme}']").wait_for()
                    loc(".wb-shell").wait_for()
                    if scene == "chat":
                        page.wait_for_timeout(400)
                        if not loc(".chat-panel .message-flow").count():
                            if not loc(".sb-session-title").count():
                                loc(".sb-project-name").first.click()
                            loc(".sb-session-title").first.click()
                        loc(".chat-panel .message-flow").get_by_text("已整理成三项", exact=False).first.wait_for()
                    else:
                        loc(".co-queue-peek").first.wait_for()
                    page.wait_for_timeout(210)
                    entry = report[name] = {}
                    entry["side"] = states(loc(selector[scene]))
                    page.screenshot(path=str(out / f"{name}-wide.png"))
                    if scene == "room":
                        entry["capsule"] = loc(".tcard-capsule").first.get_attribute("aria-label")
                        if args.strict and entry["capsule"] != "展开会话工具，最新轮：实现 · 回复中，已完成 1 项，共 3 项":
                            issues.append((name, "capsule", "wrong accessible name"))
                        entry["step"] = states(loc(".co-queue-peek"))
                    editor = loc(".composer-input").first
                    editor.fill("再核对一次跨设备恢复。")
                    page.wait_for_timeout(140)
                    entry["editor"] = states(editor)
                    action = loc(".composer-main .cc-send").first
                    enabled = action.is_enabled()
                    entry["send"] = states(action, editor) if enabled else {"disabled": True, "idle": action.evaluate(probe)}
                    if args.proof:
                        page.screenshot(path=str(out / f"{name}-send.png"))
                    page.set_viewport_size(dict(width=640, height=660))
                    page.wait_for_timeout(300)
                    if scene == "room":
                        preview = loc(".co-queue-peek").first
                        preview.click()
                        text = loc(".co-queue-reading")
                        text.wait_for()
                        page.keyboard.press("Tab")
                        assert text.text_content() == long_text
                        text.press("End")
                        page.wait_for_timeout(240)
                        entry["body"] = text.evaluate(probe)
                        entry["body"]["end"] = text.evaluate("e=>e.scrollHeight-e.scrollTop-e.clientHeight<=2")
                        page.screenshot(path=str(out / f"{name}-reading.png"))
                        text.press("Escape")
                        assert preview.evaluate("e=>e===document.activeElement")
                    entry["compact"] = states(editor)
                    entry["draft"] = editor.evaluate("e=>e.value||e.textContent")
                    entry["overflow"] = page.evaluate("document.documentElement.scrollWidth-innerWidth")
                    page.screenshot(path=str(out / f"{name}-compact.png"))
                    for label in ("side", "step", "editor", "send", "compact"):
                        check = entry.get(label)
                        if check and not check.get("disabled") and not (check["fixed"] and check["usable"]):
                            issues.append((name,label,check["fixed"],check["usable"]))
                    if args.strict:
                        for label in ("side", "step", "send"):
                            check = entry.get(label)
                            if not check:
                                continue
                            if check.get("disabled"):
                                issues.append((name, label, "unexpected disabled"))
                                continue
                            focus = check["focused"]
                            if not focus["outline"] and focus["shadow"] == "none":
                                issues.append((name, label, "absent focus ring"))
                            for state in ("idle", "hover", "focused"):
                                if check[state]["contrast"] < (3 if label == "send" else 4.5):
                                    issues.append((name, label, state, "low contrast"))
                        path = entry["send"].get("tabPath", [])
                        if not path or not path[-1]["reached"] or not all(h["hit"] for h in path):
                            issues.append((name, "send", "Tab traversal"))
                        for focus_id in ("editor", "compact"):
                            state = entry[focus_id]
                            if state["idle"]["hostRing"] == state["focused"]["hostRing"]:
                                issues.append((name, focus_id, "unchanged composer ring"))
                        if "body" in entry:
                            body = entry["body"]
                            if not (body["hit"] and body["focus"] and body["contrast"] >= 4.5):
                                issues.append((name, "body", "reading"))
                    if entry["overflow"] > 0 or "再核对一次" not in entry["draft"]:
                        issues.append((name,"compact"))
                    if "body" in entry and (not entry["body"]["end"] or entry["body"]["overflow"] > 1):
                        issues.append((name,"body"))
                    print(name, "side", entry["side"]["focused"]["outline"], "send", enabled,
                          entry["send"]["idle"]["bg"], entry["send"]["idle"]["contrast"], "issues", len(issues), flush=True)
                    (out / "worlds.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
            assert not errors and not any(c["method"] != "GET" for c in calls), errors[:3]
            page.close()
        browser.close()
    assert not issues, issues


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--recent", action="store_true")
    parser.add_argument("--proof", action="store_true")
    parser.add_argument("--strict", action="store_true")
    parser.add_argument("--worlds", choices=worlds, nargs="+")
    parser.add_argument("--scenes", choices=["room", "chat"], nargs="+")
    run(parser.parse_args())
