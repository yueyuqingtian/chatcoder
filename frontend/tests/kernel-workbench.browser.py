"""plan-20261217-kernel。固定同一项目、会话、模型和窗口，冻结整窗与操作结果。"""
from argparse import ArgumentParser
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
from urllib.parse import unquote, urlsplit
from playwright.sync_api import sync_playwright, expect

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
models = [dict(id=i, name="本机模型 " + str(i), is_active=True, provider_active=True,
               reasoning_efforts=["low", "high"], provider="local", context_window=8192) for i in (1, 2)]
for session in base['sessions']:
    session.update(model_id=1)


def exercise(page, dist, out, old, result):
    def route(r):
        u = urlsplit(r.request.url)
        if u.netloc == 'local.ui' and r.request.method == 'GET':
            if u.path.startswith('/api/'):
                return r.fulfill(json=models if u.path == '/api/models' else base['fixture'](u.path))
            asset = (dist / unquote(u.path[1:])).resolve()
            if asset.is_relative_to(dist) and asset.is_file():
                return r.fulfill(path=asset)
        result['blocked'].append([r.request.method, u.path])
        r.abort()

    def frame(name):
        page.evaluate('()=>document.fonts.ready.then(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok()))))')
        page.screenshot(path=out / (name + '.png'))
        result['frames'][name] = page.evaluate("""()=>({
            focus:document.activeElement.getAttribute('aria-label')||document.activeElement.className,
            boxes:Object.fromEntries(['.app-pane-left','.message-flow','.composer-main','.native-composer',
            '.cc-mode-chip','.cc-approval-chip','.cc-model-chip','.composer-input','.composer-send'].map(q=>{
               const el=document.querySelector(q);if(!el)return [q,null];
               const {x,y,width,height}=el.getBoundingClientRect();return [q,[x,y,width,height]]
            }))})""")

    page.route(re.compile('^https?://'), route)
    page.route_web_socket(re.compile('^wss?://'), lambda _: None)
    page.on('pageerror', lambda e: result['errors'].append(str(e)[:200]))
    page.set_default_timeout(6000)
    page.goto('https://local.ui/index.html')
    page.locator('.sb-project-name' if old else '.desk-folder').first.wait_for()
    frame('home')
    if old:
        project = page.locator('.sb-project-name').first
        if project.get_attribute('aria-expanded') == 'false':
            project.click()
    title = page.locator('.sb-session-title' if old else '.desk-task .desk-open').filter(has_text='工作记录 30')
    title.click()
    field = page.locator('.chat-panel textarea.composer-input')
    expect(field).to_be_visible()
    page.locator('.chat-panel .message-flow').get_by_text('摘要 30 轮次 50', exact=False).first.wait_for()
    field.fill('检查输入与滚动')
    frame('conversation')
    for name in ('mode','approval','model'):
        trigger = page.locator('.chat-panel .cc-' + name + '-chip')
        trigger.click()
        popup = page.locator(('.cc-plus-pop' if name == 'mode' else '.cc-' + name + '-pop') if old
                             else '[data-turn-menu="' + name + '"]')
        expect(popup).to_be_visible()
        frame(name)
        page.keyboard.press('Escape')
        expect(popup).not_to_be_visible()
        if not old:
            expect(trigger).to_be_focused()
        expect(field).to_have_value('检查输入与滚动')
        frame(name + '-closed')
    assert not result['errors'], result['errors']


if __name__ == '__main__':
    parser = ArgumentParser()
    parser.add_argument('dist', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--old', action='store_true')
    args = parser.parse_args()
    dist = args.dist.resolve(strict=True)
    out = args.out.resolve()
    out.mkdir(exist_ok=False, parents=True)
    assets = {p.relative_to(dist).as_posix():sha256(p.read_bytes()).hexdigest() for p in sorted(dist.rglob('*')) if p.is_file()}
    result = dict(assets=sha256(json.dumps(assets,sort_keys=True).encode()).hexdigest(), frames={}, errors=[], blocked=[])
    (out/'assets.json').write_text(json.dumps(assets,indent=2), encoding='utf8')
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport=dict(width=1360,height=700),color_scheme='light',service_workers='block')
        result['chromium'] = browser.version
        try:
            exercise(page, dist, out, args.old, result)
            print('整窗回归完成',result['assets'])
        except Exception:
            page.screenshot(path=out/'failure.png')
            raise
        finally:
            (out/'run.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf8')
            browser.close()
