"""Offline queue edits, ordering, focus and reduced-motion transition behavior."""
from argparse import ArgumentParser
import json
from pathlib import Path
import runpy

from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("kernel-stream-queue.browser.py")))["BASE"]


def exercise(page, args, result, motion):
    base["install"](page, args, result)
    page.add_init_script("""window.queueMotion = [];
    addEventListener('transitionrun', e => {
      if (e.target.classList.contains('nq-item') && e.propertyName === 'opacity')
        queueMotion.push(e.target.classList.contains('nq-motion-leave-active') ? 'leave' : 'enter');
    }, true);""")
    page.goto("http://local.ui/index.html")
    page.locator('.desk-row[data-session-id="1"] .desk-open').first.click()
    editor = page.locator(".native-composer textarea").first
    expect(page.locator(".native-composer .composer-stop")).to_be_enabled()
    for message in ("Alpha queued", "Beta queued", "Gamma queued"):
        editor.fill(message)
        editor.press("Enter")
        expect(editor).to_have_value("")
    tray = page.locator(".nq")
    rows = tray.get_by_role("listitem")
    labels = rows.locator(".nq-label")
    expect(labels).to_have_text(["Alpha queued", "Beta queued", "Gamma queued"])
    expect(rows.locator(".nq-index")).to_have_text(["1", "2", "3"])

    beta = rows.filter(has_text="Beta queued")
    beta.locator(".nq-preview").click()
    beta.get_by_role("button", name="上移", exact=True).click()
    expect(labels).to_have_text(["Beta queued", "Alpha queued", "Gamma queued"])
    expect(beta.locator(".nq-preview")).to_have_attribute("aria-expanded", "true")
    expect(beta.get_by_role("button", name="上移", exact=True)).to_be_disabled()
    beta.get_by_role("button", name="下移", exact=True).click()
    expect(labels).to_have_text(["Alpha queued", "Beta queued", "Gamma queued"])
    beta.get_by_role("button", name="移除", exact=True).click()
    expect(labels).to_have_text(["Alpha queued", "Gamma queued"])
    expect(rows.locator(".nq-index")).to_have_text(["1", "2"])

    first = rows.filter(has_text="Alpha queued")
    first.locator(".nq-preview").click()
    first.get_by_role("button", name="移回输入框", exact=True).click()
    expect(editor).to_have_value("Alpha queued")
    expect(editor).to_be_focused()
    expect(labels).to_have_text(["Gamma queued"])
    if motion == "no-preference":
        page.wait_for_function("queueMotion.includes('enter') && queueMotion.includes('leave')")
    else:
        assert page.evaluate("queueMotion.length") == 0

    page.set_viewport_size({"width":640,"height":625})
    expect(labels).to_have_text(["Gamma queued"])
    assert not result["errors"] and not result["blocked"], result
    result["animations"] = page.evaluate("queueMotion")
    result["remaining"] = labels.all_text_contents()
    page.screenshot(path=args.out / f"queue-{motion}.png")


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("dist", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    args.dist = args.dist.resolve(strict=True)
    args.out.mkdir(parents=True, exist_ok=False)
    report = dict(build=base["bind"](args.dist), cases=[])
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            for motion in ("no-preference", "reduce"):
                case = dict(motion=motion, errors=[], blocked=[], reads=[], passed=False)
                report["cases"].append(case)
                page = browser.new_page(viewport={"width":1360,"height":820}, locale="zh-CN",
                                        reduced_motion=motion, service_workers="block")
                page.set_default_timeout(8000)
                exercise(page, args, case, motion)
                case["passed"] = True
                page.close()
    finally:
        (args.out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")

