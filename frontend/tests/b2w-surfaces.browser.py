"""同图真实 Vue 入口，全部 IPC/HTTP/WS 留在隔离页。不打开目录、终端、外站或真实账号。"""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,re,runpy,traceback
from playwright.sync_api import sync_playwright,expect
HERE=Path(__file__).resolve().parent
FIX=runpy.run_path(str(HERE/'kernel-workbench.browser.py'))
ABOUT=runpy.run_path(str(HERE/'about.browser.py'))
INIT=r"""(mode)=>{
 const api=window.chatcoderAPI, calls=window.probe=[];
 api.consumeWhatsNew=async()=>{calls.push('consume');return {show:mode.startsWith('upgrade'),from:'1.0.0',version:'1.3.0'}};
 api.getWhatsNew=async args=>{
   calls.push(['notes',args]);
   if(mode==='upgrade-offline')return {ok:false};
   return {ok:true,releases:[
     {version:'1.3.0',date:'2026-10-01',notes:'### 新增\n- 这是一条更新 **说明** [离线样例](https://example.invalid/a)'},
     {version:'1.2.0',date:'2026-09-01',notes:'### 修复\n- 修正测试问题'},
   ]};
 };
 if(mode==='upgrade-offline')api.getUpdateState=async()=>({state:'downloaded',version:'1.3.0',notes:'<p>离线更新说明</p>'});
 api.openExternal=async href=>{calls.push(['open',href]);throw new Error("模拟无法启动")};
 api.selectDirectory=()=>new Promise(ok=>{calls.push('pick');window.finishPick=ok});
 api.onPetFocusSession=fn=>{window.focusRecord=fn;return ()=>delete window.focusRecord};
 let terminal=0;
 api.ptySpawn=async({cwd})=>{calls.push(['terminal',cwd]);return {id:++terminal}};
 api.ptyKill=id=>calls.push(['kill',id]);
 api.ptyResize=()=>{};
}"""

def check(browser,dist,out,mode,row):
    page=browser.new_page(viewport=dict(width=1360,height=760),service_workers='block')
    page.set_default_timeout(4300)
    page.on('pageerror',lambda e:row['errors'].append(str(e)[:160]))
    page.route_web_socket(re.compile(r'^wss?://'),lambda _:None)
    projects=[dict(id=1,name='主项目',path='D:/synthetic/main',archived=False)]
    rooms=[dict(id=i,title='讨论 '+str(i),project=1,members=[dict(agent='chatcoder',name='本机',model='1',effort='normal')],
                updated=100-i,running=False,waiting=False,archived=False,pinned=False) for i in (61,62)]
    held=[]
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        local=u.netloc=='local.ui'
        api=u.netloc=='127.0.0.1:19991' or local
        head={'access-control-allow-origin':'http://local.ui','access-control-allow-headers':'*','access-control-allow-methods':'GET,POST,OPTIONS'}
        if api and u.path.startswith('/api/'):
            if req.method=='OPTIONS':return r.fulfill(status=204,headers=head)
            if req.method=='GET':
                if u.path=='/api/models':row['models']+=1
                if mode=='pet-focus' and u.path=='/api/sessions':
                    if row.get('held'):
                        held.append((r,head));return
                    return r.fulfill(json=FIX['base']['sessions'][:-1],headers=head)
                if mode=='room':
                    if u.path=='/api/collaboration/rooms':return r.fulfill(json=rooms,headers=head)
                    if u.path in ('/api/collaboration/rooms/61','/api/collaboration/rooms/62'):
                        return r.fulfill(json=dict(more=False,rounds=[],queue=[]),headers=head)
                if 'search' in u.path:row['queries'].append(u.path)
                data=projects if u.path=='/api/projects' else FIX['models'] if u.path=='/api/models' else FIX['base']['fixture'](u.path)
                return r.fulfill(json=data,headers=head)
            if mode=='keys' and req.method=='POST' and u.path=='/api/projects' and req.post_data_json=={'path':'D:/synthetic/new'}:
                row['creates']+=1
                projects.append(dict(id=2,name='新项目',path='D:/synthetic/new',archived=False))
                return r.fulfill(json=projects[-1],headers=head)
        if local and req.method=='GET':
            file=(dist/unquote(u.path.lstrip('/'))).resolve()
            if mode.startswith('fail-') and not row['fault'] and re.fullmatch(re.escape(mode[5:])+r'-[a-zA-Z0-9_-]+\.js',file.name):
                row['fault'].append(file.name)
                return r.abort()
            if file.is_file() and file.is_relative_to(dist):return r.fulfill(path=file)
        row['blocked'].append((req.method,u.path));return r.abort()
    page.route(re.compile('^https?://'),route)
    if mode!='web':
        page.add_init_script('('+ABOUT['MOCK']+')();('+INIT+')('+json.dumps(mode)+')')
    def go(name):
        expect(page.locator('.wb-shell')).to_have_attribute('data-route',name)
    def task():
        page.locator('.desk-task .desk-open').filter(has_text='工作记录 30').click()
        go('chat')
        field=page.locator('.chat-panel textarea.composer-input')
        field.fill('原有草稿')
        return field
    def settings():
        page.locator('.sb-user-settings').first.click()
        go('settings')
        page.locator('.wb-settings [data-page=appearance]').click()
        page.locator('[data-active-setting=appearance]').wait_for()
    def command(name):
        page.keyboard.press('Control+k')
        page.locator('.cmd-center-item-label').get_by_text(name,exact=True).first.click()
        expect(page.locator('.desk-command')).to_have_count(0)
    def shot(suffix=''):
        page.screenshot(path=out/(mode+suffix+'.png'))
    try:
        page.goto('http://local.ui/index.html',timeout=45000)
        page.locator('.desk-folder').first.wait_for()
        go('home')
        if mode.startswith('upgrade'):
            dialog=page.locator('.whatsnew-dialog')
            expect(dialog).to_contain_text('已更新到 v1.3.0')
            if mode=='upgrade-offline':
                expect(dialog).to_contain_text('离线更新说明')
                expect(dialog.locator('.wn-rel')).to_have_count(1)
                page.keyboard.press('Escape')
            else:
                expect(dialog.locator('.wn-rel')).to_have_count(2)
                expect(dialog.locator('.wn-rel-head').first).to_contain_text('v1.3.0')
                page.set_viewport_size(dict(width=320,height=400))
                page.wait_for_timeout(280)
                assert dialog.evaluate('e=>e.scrollWidth<=e.clientWidth+1&&e.getBoundingClientRect().bottom<=innerHeight+1')
                dialog.get_by_role('link',name='离线样例').click()
                expect(dialog).to_contain_text('https://example.invalid/a')
                shot()
                dialog.get_by_role('button',name='开始使用').click()
            expect(dialog).to_have_count(0)
            page.set_viewport_size(dict(width=1360,height=760))
            settings()
            page.locator('.wb-settings [data-page=about]').click()
            page.locator('.wb-about').wait_for()
            expect(dialog).to_have_count(0)
            assert page.evaluate('probe.filter(x=>x==="consume").length')==1
            assert page.evaluate('probe[1]')==['notes',{'from':'1.0.0','to':'1.3.0'}]
            assert page.evaluate('probe.filter(x=>x[0]==="open").length')==(1 if mode=='upgrade' else 0)
        elif mode=='web':
            expect(page.locator('.whatsnew-dialog')).to_have_count(0)
            settings();page.keyboard.press('Escape');go('home')
        elif mode=='pet-focus':
            row['held']=True
            with page.expect_request(lambda r:urlsplit(r.url).path=='/api/sessions'):
                page.evaluate('focusRecord(30)')
            page.keyboard.press('Control+n')
            assert len(held)==1
            held[0][0].fulfill(json=FIX['base']['sessions'],headers=held[0][1])
            page.locator('.desk-task .desk-open').filter(has_text='工作记录 30').wait_for()
            go('home')
            page.evaluate('focusRecord(30)')
            go('chat')
            page.locator('.message-flow').get_by_text('摘要 30 轮次 50',exact=False).first.wait_for()
            shot()
        elif mode=='room':
            command('协作');go('collaboration')
            room=page.locator('[data-plugin=rooms]')
            field=room.locator('textarea[aria-label=协作任务]')
            def choose(n):
                room.locator('article').filter(has_text='讨论 '+str(n)).get_by_role('button',name='打开').click()
                expect(field).to_be_visible()
            def config():
                room.get_by_role('button',name='协作设置',exact=True).click()
                go('settings')
                page.locator('.wb-settings [data-page=appearance]').click()
            choose(61);field.fill('只给 61 的草稿')
            config();page.keyboard.press('Escape');go('collaboration')
            expect(field).to_have_value('只给 61 的草稿')
            shot('-retained')
            config();rooms[0]['archived']=True
            page.keyboard.press('Escape');go('collaboration')
            expect(field).to_have_count(0)
            choose(62);expect(field).to_have_value('')
            field.fill('只给 62 的草稿')
            config();rooms[1]['project']=2
            page.keyboard.press('Escape');go('collaboration')
            expect(field).to_have_count(0)
            choose(62);expect(field).to_have_value('')
            assert not page.evaluate("Object.values(localStorage).some(v=>v.includes('只给'))")
            shot('-changed')
        elif mode=='return':
            for source,name in [('market','拓展市场'),('scheduled','自动化'),('collaboration','协作')]:
                command(name);go(source)
                if source=='market':
                    page.locator('.desk-market').get_by_role('button',name=re.compile('已安装')).first.click()
                    go('settings')
                    page.locator('.wb-settings [data-page=appearance]').click()
                else:settings()
                if source=='market':page.locator('.wb-settings').get_by_role('button',name='返回工作台').first.click()
                elif source=='scheduled':page.get_by_role('button',name='退出设置',exact=True).first.click()
                else:page.keyboard.press('Escape')
                go(source)
                page.keyboard.press('Escape');go('home')
            field=task()
            page.keyboard.press('Control+j')
            page.locator('.right-panel [role=tab]').first.wait_for()
            page.locator('.wc-slot-fs button').first.click()
            expect(page.locator('.wb-shell')).to_have_class(re.compile('rp-full'))
            command('打开设置');go('settings')
            page.keyboard.press('Escape');go('chat')
            expect(page.locator('.wb-shell')).to_have_class(re.compile('rp-full'))
            page.keyboard.press('Escape')
            expect(field).to_have_value('原有草稿')
            settings();page.evaluate('focusRecord(29)');go('chat')
            expect(field).not_to_have_value('原有草稿')
            page.locator('.message-flow').get_by_text('摘要 29 轮次 50',exact=False).first.wait_for()
            settings();page.keyboard.press('Control+n');go('home')
            settings();page.keyboard.press('Escape');go('home')
            shot()
        elif mode=='keys':
            field=task()
            page.keyboard.press('Control+o')
            page.wait_for_function('()=>probe.includes("pick")')
            page.keyboard.press('Control+o')
            page.evaluate('finishPick(null)')
            assert page.evaluate('probe.filter(x=>x==="pick").length')==1
            expect(field).to_have_value('原有草稿')
            command('打开工作区')
            page.wait_for_function('()=>probe.filter(x=>x==="pick").length===2')
            page.evaluate('focusRecord(29);finishPick("D:/synthetic/old")')
            page.locator('.message-flow').get_by_text('摘要 29 轮次 50',exact=False).first.wait_for()
            page.keyboard.press('Control+o')
            page.wait_for_function('()=>probe.filter(x=>x==="pick").length===3')
            page.evaluate('finishPick("D:/synthetic/main")');go('home')
            assert row['creates']==0
            page.keyboard.press('Control+o')
            page.wait_for_function('()=>probe.filter(x=>x==="pick").length===4')
            page.evaluate('finishPick("D:/synthetic/new")')
            expect(page.locator('.wb-home .desk-project-picker')).to_contain_text('新项目')
            assert row['creates']==1
            shot()
        elif mode=='palette':
            field=task()
            command('切换侧边栏')
            expect(page.locator('.app-pane-left')).to_have_class(re.compile(r'\bcollapsed\b'))
            command('切换侧边栏')
            command('切换终端')
            page.wait_for_function('()=>probe.filter(x=>x[0]==="terminal").length===1')
            command('添加终端标签')
            page.wait_for_function('()=>probe.filter(x=>x[0]==="terminal").length===2')
            expect(page.locator('.right-panel [role=tab]')).to_have_count(2)
            page.keyboard.press('Control+k')
            query=page.locator('.cmd-center-input')
            query.fill('/')
            for cmd in ('plan','workflow','chat','clear','compact','init'):
                expect(page.locator('.cmd-center-item-label').filter(has_text='/'+cmd)).to_have_count(1)
            query.fill('/p');page.wait_for_timeout(300)
            query.press('Enter')
            expect(field).to_have_value('原有草稿\n/plan ')
            assert not row['queries'],row['queries']
            shot()
        else:
            field=task()
            if mode=='fail-market':command('拓展市场')
            elif mode=='fail-settings':page.locator('.sb-user-settings').first.click()
            else:
                command('工具')
                page.locator('.rp-launch').get_by_text('文件',exact=True).first.click()
            expect(page.locator('[data-surface-failure]').first).to_be_visible()
            assert len(row['fault'])==1,row
            expect(page.get_by_text('工作台启动失败')).to_have_count(0)
            shot()
            if mode!='fail-files':page.keyboard.press('Escape')
            go('chat')
            expect(field).to_have_value('原有草稿')
            page.keyboard.press('Control+n');go('home')
        assert not row['errors'] and not row['blocked'],row
        if mode not in ('web','upgrade','upgrade-offline'):
            assert page.evaluate('probe.filter(x=>x==="consume").length')==1
            assert not page.evaluate('probe.some(x=>x[0]==="notes")')
        row['passed']=True
    except Exception as exc:
        row['error']=str(exc)[:490]
        row['line']=traceback.extract_tb(exc.__traceback__)[-1].lineno
        shot('-error')
    finally:
        page.close()

def main():
    parser=ArgumentParser()
    parser.add_argument('dist',type=Path)
    parser.add_argument('out',type=Path)
    parser.add_argument('--modes',nargs='+',default=['return','room','pet-focus','keys','palette','upgrade','upgrade-offline','web','fail-market','fail-files','fail-settings'])
    a=parser.parse_args()
    dist=a.dist.resolve(strict=True)
    out=a.out.resolve()
    out.mkdir(parents=True,exist_ok=False)
    report=dict(build=sha256((dist.parent/'native-graph.json').read_bytes()).hexdigest(),script=sha256(Path(__file__).read_bytes()).hexdigest(),checks={})
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        for mode in a.modes:
            row=dict(errors=[],blocked=[],fault=[],queries=[],models=0,creates=0,passed=False)
            report['checks'][mode]=row
            check(browser,dist,out,mode,row)
            print(mode,row['passed'],row.get('error','')[:210],flush=True)
            (out/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8')
        browser.close()
    assert all(r['passed'] for r in report['checks'].values())

if __name__=='__main__':main()
