"""Windows：隐藏 Electron + 真实 pet.html/预载/取消桥 + Rust 临时库。只用本轮新建目录、合成模型。"""
import subprocess
from urllib.parse import urlsplit
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from pathlib import Path
import hashlib,httpx,json,os,runpy,shutil,sqlite3,sys,threading,time
from contextlib import closing

repo=Path(__file__).resolve().parents[2]
dist,exe,dest=map(lambda x:Path(x).resolve(),sys.argv[1:4])
digest=sys.argv[4]
assert __debug__ and os.name=='nt' and len(digest)==64
temp=(repo/'tmp_kernel_1217').resolve()
assert dist.is_relative_to(temp) and exe.is_relative_to(temp) and dest.is_relative_to(temp)
assert not dest.is_relative_to(dist) and not dest.exists()
assert (dist/'pet.html').is_file() and not (dist/'performance.html').exists()
assert hashlib.sha256(exe.read_bytes()).hexdigest()==digest
graph=dist.parent/'native-graph.json'
meta=json.loads(graph.read_text(encoding='utf-8-sig'))
assert not meta['react'] and any(x[0].endswith('/PetWindow.vue') for x in meta['files'])
(dest/'release').mkdir(parents=True,exist_ok=False)
root=dest/'fixture';root.mkdir()
shutil.copyfile(exe,dest/'release/chatcoder-server-rs.exe')
os.environ['CARGO_TARGET_DIR']=str(dest)
os.environ.pop('CHATCODER_QA_PROOF',None)
service=runpy.run_path(str(repo/'tools/bench-rust-generation.py'))['service']

result=dict(binary=digest,source=meta['sourceSha256'],graph=hashlib.sha256(graph.read_bytes()).hexdigest(),passed=False)
for file in (Path(__file__),Path(__file__).with_suffix('.cjs'),repo/'electron/pet-preload.cjs',repo/'electron/pet-cancel.cjs',repo/'electron/pet.cjs'):
    result[file.name]=hashlib.sha256(file.read_bytes()).hexdigest()
incoming={k:threading.Event() for k in ('A','B','C')}
release=threading.Event()
class Stub(BaseHTTPRequestHandler):
    def log_message(self,*a):pass
    def do_POST(self):
        assert self.path=='/v1/chat/completions' and not self.headers.get('Authorization')
        payload=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        message=payload['messages'][-1]['content']
        incoming[message].set()
        assert release.wait(46)
        try:
            self.send_response(200);self.send_header('Content-Type','application/json');self.end_headers()
            self.wfile.write(json.dumps({'choices':[{'message':{'content':'回执-'+message},'finish_reason':'stop'}]}).encode('utf8'))
        except OSError:pass
def check(client,db,origin):
    def req(method,path,body=None,status=200):
        response=client.request(method,path,json=body)
        assert response.status_code==status,(path,response.status_code,response.text[:220])
        return response.json()
    model=req('POST','models',dict(name='offline-mock',base_url=origin,context_window=16000))
    pid=req('POST','projects',dict(name='本地合成',path=str(root)))['id']
    a,b,d=[req('POST','sessions',dict(project_id=pid,title=label,model_id=model['id']))['id'] for label in ('A','B','空卡')]
    def launch(sid,message):
        t=req('POST','turns',dict(content=message,session_id=sid))
        assert t['status']=='running' and incoming[message].wait(5)
        return t['id']
    def card(sid):return next(s for s in req('GET','sessions') if s['id']==sid)
    def status(sid,tid):return next(turn['status'] for turn in req('GET',f'turns/sessions/{sid}') if turn['id']==tid)
    def final(sid,tid,expected):
        end=time.monotonic()+5
        while status(sid,tid)=='running' and time.monotonic()<end:time.sleep(.01)
        assert status(sid,tid)==expected,(sid,tid,status(sid,tid),expected)
    def cancel(sid,tid,expected=200):
        param='' if sid is None else '&session_id='+str(sid)
        return req('POST',f'turns/{tid}/cancel?source=pet'+param,status=expected)
    def audit():
        with closing(sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)) as c:
            return c.execute("SELECT session_id,turn_id,json_extract(detail,'$.source') FROM audit_logs WHERE action='turn.cancel' ORDER BY id").fetchall()
    aid=launch(a,'A');bid=launch(b,'B')
    result.update(a=a,b=b,aid=aid,bid=bid,hasId='running_turn_id' in card(a))

    assert result['hasId'] and card(a)['running_turn_id']==aid and card(b)['running_turn_id']==bid
    profile=dest/'profile';profile.mkdir()
    env={k:v for k,v in os.environ.items() if k.upper() in {'PATH','SYSTEMROOT','WINDIR','PATHEXT','SYSTEMDRIVE'}}
    for name in ('TEMP','TMP','USERPROFILE','HOME','APPDATA','LOCALAPPDATA','QA_PROFILE'):
        env[name]=str(profile)
    addr=urlsplit(str(client.base_url))
    assert addr.hostname=='127.0.0.1' and addr.scheme=='http' and addr.port
    env.update(QA_PORT=str(addr.port),QA_DIST=str(dist),QA_A=str(a),QA_B=str(b),QA_TURN=str(aid),QA_LIVE=str(bid))
    app=repo/'node_modules/electron/dist/electron.exe'
    assert app.is_file()
    result['electronExe']=hashlib.sha256(app.read_bytes()).hexdigest()
    result['before']=[status(a,aid),status(b,bid)]
    proc=subprocess.run([app,'--user-data-dir='+str(profile),'--no-first-run','--disable-background-networking',
        '--disable-component-update','--disable-sync','--disable-extensions',Path(__file__).with_suffix('.cjs')],
        env=env,cwd=dest,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
        timeout=34,creationflags=subprocess.CREATE_NO_WINDOW)
    assert proc.returncode==0, (proc.returncode,proc.stderr.decode('utf8','replace')[-700:])
    ui=json.loads((profile/'ui.json').read_text(encoding='utf8'))
    assert ui['passed'] and not ui['blocked'] and ui['accepted']=={'ok':True,'turnId':aid,'sessionId':a},ui
    result['electron']=ui
    final(a,aid,'cancelled')
    assert status(b,bid)=='running'
    assert audit()==[(a,aid,'pet')]
    cid=launch(a,'C')
    assert 'error' in cancel(a,aid,409)
    assert status(a,cid)==status(b,bid)=='running'
    assert audit()==[(a,aid,'pet')]
    release.set();final(b,bid,'completed');final(a,cid,'completed')
    result.update(passed=True,stale=409,audit=audit(),final=[status(a,aid),status(b,bid),status(a,cid)])
    with closing(sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)) as c:
        assert c.execute('pragma quick_check').fetchone()==('ok',) and not c.execute('pragma foreign_key_check').fetchall()
with ThreadingHTTPServer(('127.0.0.1',0),Stub) as mock:
    threading.Thread(target=mock.serve_forever,daemon=True).start()
    base='http://127.0.0.1:'+str(mock.server_port)+'/v1'
    try:
        with service(root,base) as (url,db),httpx.Client(base_url=url+'/api/',timeout=6,trust_env=False) as client:
            check(client,db,base)
    finally:
        release.set()
        mock.shutdown()
(dest/'report.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf8')
print(result)
