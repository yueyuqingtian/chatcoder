"""协作待发消息 · 离线切换压力检查；仅切换预览，不提交操作。"""
from argparse import ArgumentParser
from pathlib import Path
import runpy

from playwright.sync_api import sync_playwright

states = runpy.run_path(str(Path(__file__).resolve().parent / "room-progress.browser.py"))
MEASURE = """e=>{
 const tray=e.closest('.co-queue'), trg=tray.querySelector('.co-queue-peek[aria-expanded=true]');
 const top=tray.querySelector('.co-queue-caption').getBoundingClientRect().bottom;
 const bottom=tray.getBoundingClientRect().bottom;
 const hit=(el)=>{const r=el.getBoundingClientRect();
 return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
 return {trigger:hit(trg), reading:hit(e), above:Math.round(trg.getBoundingClientRect().top-top),
         below:Math.round(bottom-e.getBoundingClientRect().bottom), scroll:tray.scrollTop}
}"""


def run(args):
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    room = states['record']("queue")
    for i, item in enumerate(room["queue"]):
        item["prompt"] = f"第 {i+1} 段 · " + "沿着松树往前走。" * 140
    issues = {}
    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True)
        page, errors, calls = states["fixture"]["open_room"](b, args.dist.resolve(), [room], args.dark, 640, 660)
        buttons = page.locator(".co-queue-peek")
        buttons.last.wait_for()
        page.wait_for_timeout(465)
        detail = page.locator(".co-queue-reading")
        for i, n in enumerate([8, 7, 6, 5, 6, 7, 8, 1, 3, 2, 1, 8]):
            item = buttons.nth(n-1)
            item.focus()
            item.press("Enter")
            detail.wait_for()
            page.wait_for_timeout(230)
            assert detail.text_content() == room["queue"][n-1]["prompt"]
            check = detail.evaluate(MEASURE)
            print(n, check)
            assert item.evaluate("e=>e===document.activeElement")
            if not check["trigger"] or not check["reading"] or min(check["above"], check["below"]) < -2:
                issues[i] = check
                page.screenshot(path=str(out / f"switch-{i}-{n}.png"))
        page.keyboard.press("Escape")
        detail.wait_for(state="hidden")
        assert not errors and not any(c["method"] != "GET" for c in calls)
        page.close()
        b.close()
    assert not issues, issues


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--dark", action="store_true")
    run(parser.parse_args())
