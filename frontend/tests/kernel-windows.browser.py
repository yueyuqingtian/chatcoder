"""plan-20261217-kernel。仅本次构建静态资产，三个入口使用隔离合成数据，禁止外发。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json
import re
import runpy
from playwright.sync_api import sync_playwright,expect

base=runpy.run_path(str(Path(__file__).with_name('workbench.browser.py')))
bind=runpy.run_path(str(Path(__file__).parent/'design/native-pages.browser.py'))['bind']
pet="""(()=>{
const off=()=>()=>{};
window.testPet={opened:[],stopped:[]};window.testTurn=101;window.onPetResume=()=>{};
window.petAPI={
 getBoot:async()=>({pref:{showCapsule:true,scale:1,showBadge:true,blockTheme:"light"},backendPort:0,pet:null,titles:{}}),
 onPrefChanged:off,onAssets:off,onMainFocus:off,onDragStarted:off,onDragDir:off,onInteractionEnded:off,onSystemResume:fn=>{window.onPetResume=fn;return ()=>{}},
 snapshot:async()=>[{id:7,title:"桌面校对",has_running:true,running_turn_id:window.testTurn},{id:9,title:"其它任务",has_running:!!window.two,running_turn_id:201}],
 tasks:async()=>[],cursorClient:async()=>null,setInteractive:async()=>true,
 focusSession:async id=>testPet.opened.push(id),cancelTurn:async(tid,id)=>{
   testPet.stopped.push([tid,id]);
   if(tid===101){window.testTurn=102;return {ok:false,error:"expired"}}
   return {ok:true,sessionId:id,turnId:tid===103?104:tid}
 },
 openSettings:async()=>{},setPref:async()=>true
};
})()"""


def run(page,a,report):
    def route(r):
        u=urlsplit(r.request.url)
        if u.netloc=='workbench.test' and r.request.method=='GET':
            if u.path.startswith('/api/'):
                return r.fulfill(json=base['api'](u.path,True))
            asset=(a.dist/unquote(u.path[1:])).resolve()
            if asset.is_relative_to(a.dist) and asset.is_file():return r.fulfill(path=asset)
        report['blocked'].append(u.path)
        r.abort()
    page.route(re.compile('^https?://'),route)
    page.route_web_socket(re.compile('^wss?://'),lambda _:None)
    page.on('pageerror',lambda err:report['errors'].append(str(err)[:160]))
    page.set_default_timeout(9000)
    origin='https://workbench.test/'
    page.goto(origin+'index.html')
    page.locator('.sb-user-settings').click()
    page.locator('[data-page=extensions]').click()
    page.get_by_role('button',name='检查 Harness 清单').click()
    modal=page.locator('.inspection')
    upload=modal.locator('input[type=file]')
    manifest=dict(name='example',dsh={'bundle':{'patch':['./base.yml','./local.yml']}},engines={'dsh':'>=0.3.0-rc.3'})
    upload.set_input_files(dict(name='package.json',mimeType='application/json',buffer=json.dumps(manifest).encode()))
    expect(modal).to_contain_text('未满足')
    expect(modal).to_contain_text('版本声明相容')
    expect(modal).to_contain_text('./local.yml')
    page.screenshot(path=a.out/'harness.png')
    toggle=modal.get_by_role('switch')
    toggle.click()
    expect(upload).to_have_count(0)
    toggle.click()
    expect(upload).to_have_count(1)
    expect(modal).not_to_contain_text('./local.yml')
    page.keyboard.press('Escape')
    expect(modal).not_to_be_visible()
    expect(page.locator('.wb-settings button[data-page]')).to_have_count(21)
    page.locator('[data-page=general]').click()
    expect(page.locator('[data-active-setting=general]')).to_be_visible()
    report['harness']=True
    page.goto(origin+'microapp.html?appId=demo&version=1.2.3&uid=sample%231')
    expect(page.locator('webview')).to_have_attribute('src','app://microapp/demo/1.2.3/app/index.html?uid=sample%231')
    expect(page.locator('webview')).to_have_attribute('partition','persist:microapp')
    page.goto(origin+'microapp.html?appId=demo&version=1&entry=../outside')
    expect(page.locator('webview')).to_have_count(0)
    expect(page.locator('.maw-empty-title')).to_have_text('没有绑定微应用')
    report['microapp']=True
    page.add_init_script(pet)
    page.goto(origin+'pet.html')
    expect(page.locator('.pet-block-title')).to_have_text('桌面校对')
    stop=page.get_by_role('button',name='停止任务',exact=True)
    await_calls=[ [101,7] ]
    stop.click()
    # 101 在提交时已过期，即使回读后出现 102，也不可自动停止。缺失和无效编号不能触发查“最新”。
    assert page.evaluate('testPet.stopped')==await_calls
    expect(stop).to_have_attribute('data-pet-turn','102')
    page.evaluate('()=>{testTurn=null;onPetResume()}')
    expect(stop).to_be_disabled()
    page.evaluate('()=>{testTurn=103;onPetResume()}')
    expect(stop).to_be_enabled()
    stop.click()
    expect(page.locator('.pet-block-act')).to_contain_text('请核对')
    page.evaluate('()=>{testTurn=104;onPetResume()}')
    expect(stop).to_have_attribute('data-pet-turn','104')
    stop.click()
    expect(page.locator('.pet-block-act')).to_contain_text('等待停止')
    page.evaluate('()=>{two=true;onPetResume()}')
    page.locator('.pet-block-title').filter(has_text='桌面校对').first.click()
    panel=page.locator('.pet-panel')
    first=panel.locator('.pet-card').filter(has_text='桌面校对')
    second=panel.locator('.pet-card').filter(has_text='其它任务')
    second.locator('.pet-card-head').click()
    second.get_by_role('button',name='停止任务',exact=True).click()
    expect(second.locator('.pet-card-badge')).to_contain_text('等待停止')
    first.locator('.pet-card-head').click()
    expect(first.get_by_role('button',name='停止任务',exact=True)).to_be_disabled()
    expect(first.locator('.pet-card-badge')).to_contain_text('等待停止')
    first.get_by_role('button',name='回到会话',exact=True).click()
    assert page.evaluate('testPet')=={'opened':[7],'stopped':[[101,7],[103,7],[104,7],[201,9]]}
    report['petTargets']=page.evaluate('testPet.stopped')
    report['pet']=True
    assert not report['errors'] and not report['blocked'],report


if __name__=='__main__':
    cli=ArgumentParser()
    cli.add_argument('dist',type=Path)
    cli.add_argument('out',type=Path)
    args=cli.parse_args()
    args.dist=args.dist.resolve(strict=True)
    args.out.mkdir(parents=True,exist_ok=False)
    report=dict(errors=[],blocked=[],build=bind(args.dist),passed=False)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport=dict(width=1400,height=860),service_workers='block')
        try:
            run(page,args,report)
            report['passed']=True
        except Exception:
            page.screenshot(path=args.out/'failure.png')
            raise
        finally:
            browser.close()
            (args.out/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8')
