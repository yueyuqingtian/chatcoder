"""plan-20261217-kernel。同源加载隔离静态产物，HTTP/WS、分页、会话修改与回读均经过本轮 Rust。"""
from argparse import ArgumentParser
from contextlib import closing
import json
from pathlib import Path
import re
import runpy
import sqlite3
from urllib.parse import urlsplit, unquote
from playwright.sync_api import sync_playwright, expect

ROOT=Path(__file__).resolve().parents[2]
fixture=runpy.run_path(str(ROOT/'tools/bench-kernel.py'))


def exercise(page, port, dist, out, report, db):
    host=f'127.0.0.1:{port}'
    def route(r):
        u=urlsplit(r.request.url)
        if u.netloc==host and not u.path.startswith('/api/') and r.request.method=='GET':
            file=(dist/unquote(u.path[1:])).resolve()
            if file.is_relative_to(dist) and file.is_file():
                return r.fulfill(path=file)
        if u.netloc==host and u.path.startswith('/api/'):
            if r.request.method in ('GET','OPTIONS'):
                return r.continue_()
            if r.request.method=='PATCH' and u.path=='/api/sessions/1' and r.request.post_data_json=={'permission_mode':'readonly'}:
                report['writes']+=1
                return r.continue_()
        report['blocked'].append([r.request.method,u.path])
        r.abort()
    def response(res):
        u=urlsplit(res.url)
        if u.netloc==host and u.path.startswith('/api/') and res.request.method!='OPTIONS':
            report['calls'].append([res.request.method,u.path,res.status,res.headers.get('x-chatcoder-request-id')])
    page.route(re.compile('^https?://'),route)
    page.on('response',response)
    page.on('pageerror',lambda e:report['errors'].append(str(e)[:160]))
    page.on('websocket',lambda s:report['sockets'].append(urlsplit(s.url).path))
    page.on('requestfailed',lambda r:report['errors'].append([urlsplit(r.url).path,r.failure]))
    page.set_default_timeout(12000)
    page.goto(f'http://{host}/index.html')
    def session(i):
        page.locator(f'.desk-task[data-session-id="{i}"] .desk-open').click()
        expect(page.locator('.message-flow')).to_contain_text(f'record-{i:02}-2000')
    session(1)
    field=page.locator('.chat-panel textarea.composer-input')
    field.fill('第一份草稿')
    page.screenshot(path=out/'before.png')
    page.locator('.cc-mode-chip').click()
    page.locator('[data-turn-menu=mode]').get_by_text('只读',exact=True).click()
    expect(page.locator('.cc-mode-chip')).to_contain_text('只读')
    session(2)
    expect(field).to_have_value('')
    expect(page.locator('.message-flow')).not_to_contain_text('record-01-')
    field.fill('第二份草稿')
    page.screenshot(path=out/'second.png')
    session(1)
    expect(field).to_have_value('第一份草稿')
    expect(page.locator('.cc-mode-chip')).to_contain_text('只读')
    page.screenshot(path=out/'after.png')
    with closing(sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)) as con:
        report['modes']=con.execute('select permission_mode from sessions where id in (1,2) order by id').fetchall()
        assert report['modes']==[('readonly',),('agent',)]
    assert not report['errors'] and not report['blocked'] and report['writes']==1
    assert '/ws/sessions/1' in report['sockets'] and '/ws/sessions/2' in report['sockets']
    ids=[r[3] for r in report['calls']]
    assert all(ids) and len(set(ids))==len(ids)
    assert all(200<=r[2]<300 for r in report['calls']),report['calls']


if __name__=='__main__':
    cli=ArgumentParser()
    cli.add_argument('dist',type=Path)
    cli.add_argument('exe',type=Path)
    cli.add_argument('out',type=Path)
    args=cli.parse_args()
    dist=args.dist.resolve(strict=True)
    exe=args.exe.resolve(strict=True)
    out=args.out.resolve()
    out.mkdir(exist_ok=False,parents=True)
    db=fixture['seed'](out)
    # 活动时间取最后一条消息或会话创建时间，不能靠 updated_at 假设 1、2 排在首页。
    with closing(sqlite3.connect(db)) as con,con:
        con.execute("UPDATE sessions SET created_at='2026-11-01 12:00:00',updated_at='2026-11-01 12:00:00'")
        con.execute("UPDATE messages SET created_at=printf('2026-12-%02d 12:00:00',17-session_id)")
    report=dict(exe=fixture['digest'](exe),graph=fixture['digest'](dist.parent/'native-graph.json'),
                calls=[],writes=0,sockets=[],errors=[],blocked=[],passed=False)
    with fixture['service'](exe,out,db) as port,sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport=dict(width=1360,height=800),service_workers='block')
        try:
            exercise(page,port,dist,out,report,db)
            report['passed']=True
            print('已核对独立会话、草稿与持久化',len(report['calls']))
        except Exception:
            page.screenshot(path=out/'failure.png')
            raise
        finally:
            browser.close()
            (out/'result.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8')
