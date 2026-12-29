"""plan-20261217-kernel。桌面鉴权、独立资料库、随机合成值、重启和撤销。不点击本机明文确认。"""
import argparse
from contextlib import closing,contextmanager
from hashlib import sha256
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess


@contextmanager
def service(root,exe,first,*,checks,secrets_to_check,extra_env=None,endpoint=None):
    token=secrets.token_hex(32)
    env={k:v for k,v in os.environ.items() if k.upper() in {'PATH','SYSTEMROOT','WINDIR','PATHEXT','SYSTEMDRIVE'}}
    env.update(CHATCODER_SQLITE=str(root/'chatcoder.sqlite3'),CHATCODER_DESKTOP_PROFILE=str(root),
               CHATCODER_DESKTOP_TOKEN=token,CHATCODER_DESKTOP_ORIGIN='chatcoder-ui://workspace',
               CHATCODER_USER_CONFIG=str(root/'settings.json'),SERVER_PORT='0',HOME=str(root),
               TEMP=str(root.parent),TMP=str(root.parent),USERPROFILE=str(root))
    env.update(extra_env or {})
    with (root.parent/'service.log').open('ab') as log:
        proc=subprocess.Popen([exe,'--init-empty' if first else '--writable'],cwd=root.parent,env=env,
            stdout=subprocess.PIPE,stderr=log,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        try:
            ready=json.loads(proc.stdout.readline())
            assert ready['pid']==proc.pid and ready['writable']
            if endpoint is not None:
                endpoint.update(port=ready['port'],token=token)
            def request(method,path,data=None,expected=200,identity=token):
                with closing(HTTPConnection('127.0.0.1',ready['port'],timeout=6)) as conn:
                    headers={'Content-Type':'application/json','Origin':'chatcoder-ui://workspace','x-chatcoder-desktop':identity}
                    conn.request(method,'/api/'+path,None if data is None else json.dumps(data),headers)
                    res=conn.getresponse()
                    raw=res.read()
                    assert res.status==expected,(path,res.status)
                    assert all(s.encode() not in raw for s in secrets_to_check) and b'ccdp1:' not in raw
                    if expected==200 and 'credentials' in path:
                        assert res.getheader('Cache-Control')=='no-store'
                    checks.append([method,path,res.status])
                    return json.loads(raw)
            yield request
        finally:
            if endpoint is not None:
                endpoint.clear()
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=8)


if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('exe',type=Path)
    cli.add_argument('out',type=Path)
    args=cli.parse_args()
    if not __debug__ or os.name!='nt':
        cli.error('请在 Windows 启用断言')
    out=args.out.resolve()
    out.mkdir(exist_ok=False,parents=True)
    exe=args.exe.resolve(strict=True)
    root=out/'profile'
    root.mkdir()
    value='qa-'+secrets.token_hex(28)
    replacement='qa-'+secrets.token_hex(28)
    checks=[]
    with service(root,exe,True,checks=checks,secrets_to_check=(value,replacement)) as req:
        assert req('GET','health')['desktop_capabilities']['key_storage']
        p=req('POST','providers',{'name':'离线示例','api_format':'openai','base_url':'https://example.invalid/v1'})
        provider=f'providers/{p["id"]}/credentials'
        assert req('GET',provider)==[]
        req('POST',provider,{'api_key':value},403,identity='0'*64)
        req('POST',provider,{'api_key':value,'token_ref':'not-a-grant'},422)
        c=req('POST',provider,{'label':'测试一','api_key':value,'priority':2})
        assert c['preferred'] and c['has_api_key']
        path=f'credentials/{c["id"]}'
        req('GET',path+'/reveal',expected=403,identity='0'*64)
        d=req('POST',provider,{'label':'测试二','api_key':replacement,'priority':1})
        assert req('GET',provider)[0]['id']==d['id']
        pid=p['id']
        model=req('POST','models',{'provider_id':pid,'api_format':'openai','name':'only-test','is_active':True})
        def projection():
            return next(m for m in req('GET','models?desktop=1') if m['id']==model['id'])
        grant=dict(allow_send_to=p['base_url'],allow_format='openai',key_revision=c['key_revision'])
        assert not projection()['provider_authorized']
        req('PATCH',path,dict(grant,allow_send_to='https://other.invalid/v1',label='wrong'),409)
        req('PATCH',path,dict(grant,allow_format='anthropic'),409)
        req('PATCH',path,dict(grant,allow_send_to='http://127.0.0.1'),422)
        assert not projection()['desktop_compatible']
        assert req('PATCH',path,grant)['label']=='测试一'
        before=projection()
        assert before['provider_authorized'] and before['desktop_compatible'] and len(before['provider_revision'])==64
        assert req('PATCH',path,{'allow_send_to':None})['extra'] is None
        assert not projection()['provider_authorized']
        req('PATCH',path,grant)
        assert before['provider_revision']!=projection()['provider_revision']
        assert not req('PATCH',path,{'is_active':False})['is_active']
        assert req('POST',path+'/reset',{})['is_active']
        assert not projection()['provider_authorized']
        req('PATCH',path,grant)
        changed=req('PATCH',path,{'label':'已编辑','api_key':replacement,'priority':0})
        assert changed['preferred'] and changed['extra'] is None
        req('PATCH',path,grant,409)
        assert not projection()['provider_authorized']
        grant['key_revision']=changed['key_revision']
        req('PATCH',path,grant)
    db=root/'chatcoder.sqlite3'
    with closing(sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)) as conn:
        encrypted=conn.execute('select api_key from provider_credentials where id=?',[c['id']]).fetchone()[0]
        assert encrypted.startswith('ccdp1:') and replacement not in encrypted
    with service(root,exe,False,checks=checks,secrets_to_check=(value,replacement)) as req:
        rows=req('GET',provider)
        assert rows[0]['id']==c['id'] and rows[0]['label']=='已编辑'
        assert projection()['provider_authorized']
        req('PATCH',f'providers/{pid}',{'base_url':'https://other.invalid/v1'})
        assert not projection()['provider_authorized']
        req('PATCH',f'providers/{pid}',{'base_url':p['base_url']})
        assert not projection()['provider_authorized']
        req('PATCH',path,grant)
        assert req('DELETE',path)['ok']
        assert not projection()['provider_authorized']
        req('DELETE',path,expected=404)
        assert len(req('GET',provider))==1
        assert req('DELETE',f'providers/{pid}')['ok']
        req('GET',provider,expected=404)
        assert not req('GET','models?desktop=1')
    for file in [*root.glob('chatcoder.sqlite3*'),out/'service.log']:
        data=file.read_bytes()
        assert value.encode() not in data and replacement.encode() not in data
    (out/'report.json').write_text(json.dumps(dict(binary=sha256(exe.read_bytes()).hexdigest(),checks=checks,
        restart=True,no_plaintext=True,interactive_reveal='未确认'),ensure_ascii=False,indent=2),encoding='utf8')
    print('本机凭据合成回归通过',len(checks))
