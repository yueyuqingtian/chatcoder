"""plan-20261217-kernel。通过正式入口拖动两边的分隔条，检查草稿、滚动和偏好落盘时点。"""
from pathlib import Path
import json
import runpy
from argparse import ArgumentParser
from playwright.sync_api import sync_playwright, expect

fixture=runpy.run_path(str(Path(__file__).parent/'design/native-tools.browser.py'))


def run(page,args,r):
    fixture['install'](page,args,r)
    page.set_default_timeout(8000)
    page.goto('http://local.ui/index.html')
    page.locator('.desk-task[data-session-id="1"] .desk-open').click()
    field=page.locator('.native-composer textarea')
    field.fill('保持草稿')
    page.locator('.wc-slot-panel button').click()
    page.locator('.rp-launch').wait_for()
    def width(side):
        return int(page.locator(f'.resize-handle-{side}').get_attribute('aria-valuenow'))
    def drag(side,distance,commit):
        grip=page.locator(f'.resize-handle-{side}')
        key='chatcoder.native.'+side
        initial=width(side)
        stored=page.evaluate('key=>localStorage.getItem(key)',key)
        bounds=grip.bounding_box()
        x,y=bounds['x']+bounds['width']/2,bounds['y']+bounds['height']/2
        page.mouse.move(x,y)
        page.mouse.down()
        page.mouse.move(x+distance,y,steps=10)
        page.wait_for_function("()=>document.body.classList.contains('panel-dragging')")
        assert page.evaluate('key=>localStorage.getItem(key)',key)==stored
        if not commit:
            page.keyboard.press('Escape')
        page.mouse.up()
        page.wait_for_function("()=>!document.body.classList.contains('panel-dragging')")
        expected=initial+(distance if side=='left' else -distance) if commit else initial
        expect(grip).to_have_attribute('aria-valuenow',str(expected))
        assert page.evaluate('key=>localStorage.getItem(key)',key)==(str(expected) if commit else stored)
        expect(field).to_have_value('保持草稿')
        return [initial,expected]
    r['drags']=[drag(side,delta,commit) for side,delta in [('left',30),('right',-38)] for commit in (False,True)]
    page.screenshot(path=args.out/'docked.png')
    for width_px in (963,964,965,976,723,724,725,736,640,390,320):
        page.set_viewport_size(dict(width=width_px,height=490))
        page.evaluate('()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok()))))')
        state=page.evaluate("""()=>({
          left:document.querySelector('[data-region=left]').inert,
          right:document.querySelector('[data-region=right]').classList.contains('wb-inspector-drawer'),
          scroll:document.documentElement.scrollWidth-innerWidth
        })""")
        r['sizes'][width_px]=state
        assert state['scroll']<=1,state
    assert all(r['sizes'][v]['left'] for v in (963,964,965))
    assert not r['sizes'][976]['left']
    assert all(r['sizes'][v]['right'] for v in (723,724,725))
    assert not r['sizes'][736]['right']
    page.keyboard.press('Escape')
    expect(page.locator('.app-center')).not_to_have_attribute('inert','')
    expect(field).to_have_value('保持草稿')
    page.screenshot(path=args.out/'narrow.png')
    assert not r['errors'] and not r['blocked'],r


if __name__=='__main__':
    cli=ArgumentParser()
    cli.add_argument('dist',type=Path)
    cli.add_argument('out',type=Path)
    args=cli.parse_args()
    args.dist=args.dist.resolve(strict=True)
    args.out.mkdir(parents=True,exist_ok=False)
    result=dict(errors=[],blocked=[],reads=[],sizes={},passed=False,build=fixture['bind'](args.dist))
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport=dict(width=1480,height=840),service_workers='block',reduced_motion='reduce')
        try:
            run(page,args,result)
            result['passed']=True
        except Exception:
            page.screenshot(path=args.out/'failure.png')
            raise
        finally:
            browser.close()
            (args.out/'result.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf8')
