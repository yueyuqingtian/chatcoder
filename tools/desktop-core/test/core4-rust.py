"""plan-core4-1228：真实 Rust 轮次与管道，内存表单、回环模型和独立测试库。不访问用户登录态。"""
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import os
import runpy
import shutil
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import httpx

LAB=runpy.run_path(str(Path(__file__).with_name("core4-lab.py")))
OUT=LAB["OUT"]
FIRST=[dict(op='click',x=120,y=153,coord_space="physical",expect="内容"),
       dict(op="type",text="联合验收"),dict(op="keys",keys="TAB"),
       dict(op="click",x=156,y=240,coord_space="physical",expect="下一页"),
       dict(op="wait_click",text="下一页",timeout_ms=800)]
CASES={
    'form':[('desktop_observe',{}),('desktop_batch',dict(steps=FIRST)),
            ('desktop_watch_click',dict(mode='control',x=156,y=240,coord_space='physical',expect='下一页',max_clicks=2))],
    'fail':[('desktop_observe',{}),('desktop_batch',dict(steps=[FIRST[0],dict(FIRST[3],expect='错误目标'),FIRST[1]]))],
    'interrupt':[('desktop_observe',{}),('desktop_batch',dict(steps=[dict(op="wait",ms=4200),FIRST[3]]))],
    'pictures':[('desktop_observe',{})]*8,
}

class Model(BaseHTTPRequestHandler):
    def log_message(self,*_):pass
    def do_POST(self):
        assert self.path=="/v1/chat/completions" and not self.headers.get("Authorization")
        payload=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages=payload['messages']
        tools=[t['function']['name'] for t in payload.get('tools',[])]
        photos=sum(1 for m in messages if isinstance(m['content'],list) for p in m['content'] if p.get("type") in ("image_url","input_image"))
        results=[m["content"] for m in messages if m["role"]=="tool"]
        step=len(self.server.history)
        case=self.server.case
        receipt=(' '.join(results[-2:]) if case=='fail' and step==2 else results[-1]) if results else ''
        self.server.history.append(dict(tools=tools,images=photos,result=receipt[:230],effort=payload.get('reasoning_effort'),
            user_input=any('请立即停下' in str(m.get('content')) for m in messages if m['role']=='user')))
        print(case,step,'工具',len(tools),'图片',photos,'回执',receipt[:70],flush=True)
        ans=dict(role='assistant',content='已核实本轮回执')
        if step<len(CASES[case]):
            name,args=CASES[case][step]
            if name in tools:
                ans['content']=''
                ans['tool_calls']=[dict(id=f'c{case}{step}',type='function',function=dict(name=name,arguments=json.dumps(args,ensure_ascii=False)))]
            else:print("缺失",name,tools,flush=True)
        if case=="fail" and step==1:
            ans['tool_calls'].append(dict(id="after-error",type="function",function=dict(
                name="desktop_click",arguments=json.dumps(FIRST[3]))))
        body=json.dumps(dict(choices=[dict(message=ans,finish_reason="tool_calls" if "tool_calls" in ans else "stop")],
            usage=dict(prompt_tokens=4500+step*700,completion_tokens=30))).encode()
        self.send_response(200);self.send_header("Content-Type","application/json");self.end_headers()
        self.wfile.write(body)

def run(exe):
    assert os.name=='nt' and __debug__
    LAB["build"]()
    binary=LAB["BIN"]
    assert binary.name=='fixture.exe' and b'Fixture' in binary.read_bytes()
    folder=Path(tempfile.mkdtemp(prefix='rust-pipe-',dir=OUT))
    print('测试根',folder,flush=True)
    project=folder/'demo'
    project.mkdir()
    fixture=folder/'desktop-core.exe'
    shutil.copyfile(binary,fixture)
    trace=folder/'lab-trace.txt'
    trace.touch()
    root=folder/'profile'
    root.mkdir()
    token=secrets.token_hex(32)
    db=root/'chatcoder.sqlite3'
    reports={}
    def read(query,*params):
        with closing(sqlite3.connect(db)) as c:return c.execute(query,params).fetchall()
    with ThreadingHTTPServer(('127.0.0.1',0),Model) as model, (folder/'server.log').open('wb') as log:
        model.case='form';model.history=[]
        threading.Thread(target=model.serve_forever,daemon=True).start()
        base=f"http://127.0.0.1:{model.server_port}/v1"
        env={k:v for k,v in os.environ.items() if k.upper() in {'PATH','SYSTEMROOT','WINDIR','PATHEXT','SYSTEMDRIVE'}}
        for k in ['HOME','USERPROFILE','TEMP','TMP','LOCALAPPDATA','APPDATA']:env[k]=str(folder)
        env.update(CHATCODER_SQLITE=str(db),CHATCODER_LOCAL_CHAT_URL=base+'/chat/completions',SERVER_PORT='0',
            CHATCODER_LOCAL_WORKFLOWS='1',CHATCODER_AGENT_TOOLS='1',CHATCODER_DESKTOP_INTERACTIVE='1',
            CHATCODER_DESKTOP_CORE_EXE=str(fixture),CHATCODER_USER_CONFIG=str(root/'settings.json'),
            CHATCODER_DESKTOP_PROFILE=str(root),CHATCODER_DESKTOP_TOKEN=token,CHATCODER_DESKTOP_ORIGIN='chatcoder-ui://workspace')
        with subprocess.Popen([exe,'--init-empty'],cwd=folder,env=env,creationflags=subprocess.CREATE_NO_WINDOW,
            stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=log) as proc:
            guard=threading.Timer(115,proc.kill);guard.daemon=True;guard.start()
            try:
                ready=json.loads(proc.stdout.readline())
                assert ready['pid']==proc.pid and ready['engine']=='rust'
                if '--warm' in sys.argv:time.sleep(.9)
                with httpx.Client(base_url=f"http://127.0.0.1:{ready['port']}/api/",trust_env=False,timeout=12,headers={"x-chatcoder-desktop":token,"Origin":"chatcoder-ui://workspace"}) as client:
                    def post(path,/,**payload):
                        r=client.post(path,json=payload)
                        assert r.status_code==200,(path,r.status_code,r.text[:320])
                        return r.json()
                    mid=post('models',name='offline-mock',base_url=base,context_window=128000)['id']
                    pid=post('projects',name='隔离回归',path=str(project))['id']
                    for case,steps in CASES.items():
                        model.case=case;model.history=[]
                        sid=post('sessions',project_id=pid,model_id=mid,permission_mode='agent')['id']
                        with closing(sqlite3.connect(db)) as c,c:
                            c.execute("UPDATE sessions SET approval_mode='full' WHERE id=?",(sid,))
                            c.execute("UPDATE models SET reasoning_efforts=? WHERE id=?",(json.dumps(['low','high']),mid))
                        prev=len(trace.read_text().splitlines())
                        tid=post('turns',session_id=sid,mode='agent',content='操作桌面，观察并填写隔离表单 '+case)['id']
                        began=time.monotonic()
                        interrupted=0
                        while time.monotonic()-began<23:
                            [(status,)]=read("SELECT status FROM turns WHERE id=?",tid)
                            if status in ['completed','failed','stopped','cancelled']:break
                            if case=='interrupt' and not interrupted and 'batch' in trace.read_text().splitlines()[prev:]:
                                time.sleep(.14)
                                interrupted=time.monotonic()
                                assert post(f'turns/{tid}/inputs',content='请立即停下',request_id='c4cx-stop')['queued']
                            time.sleep(.025)
                        hops=trace.read_text().splitlines()[prev:]
                        print('轮次',status,'管道请求',hops,flush=True)
                        assert status=='completed',(read("SELECT status,summary FROM turns WHERE id=?",tid),hops)
                        entries=model.history
                        reports[case]=dict(hops=hops,requests=entries)
                        # 快速通道返回结束信号后，主模型会按原始工具表再核对一次，不应重放动作。
                        extra=int(case in ('form','pictures'))
                        assert len(entries)==len(steps)+1+extra and len(entries[0]['tools'])==10,(len(entries),len(entries[0]['tools']))
                        assert len(entries[-1]['tools'])>10
                        assert entries[0]['tools']==entries[1]['tools']
                        assert entries[1]['images']>=1
                        if case=='form':
                            assert hops.count('batch')==1 and hops.count('watch_click')==1 and 'act' not in hops
                            assert '5/5' in entries[2]['result'] and '2/2' in entries[3]['result']
                        if case=='fail':
                            assert hops.count('batch')==1 and '1/3' in entries[2]['result']
                            assert len(entries[2]['tools'])>10 and "act" not in hops
                        if case=='interrupt':
                            assert interrupted
                            delay=round(1000*(time.monotonic()-interrupted))
                            reports[case]['stop_to_done_ms']=delay
                            assert delay<2800 and entries[-1]['user_input'] and '0/2' in entries[-1]['result'],(delay,entries[-1])
                        if case=='pictures':
                            assert [x['images'] for x in entries]==[0,1,2,3,4,5,6,7,2,2]
                        assert not read("SELECT id FROM messages WHERE turn_id=? AND (content LIKE '%data:image/%' OR content LIKE '%_base64%')",tid)
            finally:
                guard.cancel()
                if proc.poll() is None:proc.terminate()
                proc.wait(timeout=7)
                model.shutdown()
                (OUT/'pipe-rust-result.json').write_text(json.dumps(reports,ensure_ascii=False,indent=2),encoding='utf8')

if __name__=='__main__':run(str(Path(sys.argv[1]).resolve(strict=True)))
