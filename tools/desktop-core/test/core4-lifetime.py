"""plan-core4-1228 测试后端消失、等待断开与回收。正式内核只发 ping 或 shutdown，批量操作只进入内存替身。"""
from contextlib import contextmanager
from pathlib import Path
import argparse
import io
import json
import os
import runpy
import subprocess
import sys
import threading
import time
import uuid

LAB=runpy.run_path(str(Path(__file__).with_name('core4-lab.py')))
PIPE=LAB["PIPE"]
OUT=LAB["OUT"]
HIDDEN=subprocess.CREATE_NO_WINDOW


@contextmanager
def owner():
    p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(50)'],cwd=OUT,creationflags=HIDDEN)
    try:
        yield p
    finally:
        if p.poll() is None:
            p.terminate()
        p.wait(timeout=4)


def start(binary, pid=None):
    env=dict(os.environ)
    env.pop('CHATCODER_SERVER_PID',None)
    if pid is not None:
        env['CHATCODER_SERVER_PID']=str(pid)
    name='cc_core4_lifetime_'+uuid.uuid4().hex
    p=subprocess.Popen([str(binary.resolve(strict=True)),'serve',name],creationflags=HIDDEN,cwd=OUT,env=env,
                       stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    return p,name


class Probe(PIPE['Core']):
    def connect(self):
        path='\\\\.\\pipe\\'+self.pipe
        end=time.monotonic()+4
        while time.monotonic()<end:
            if PIPE['K'].WaitNamedPipeW(path,250):
                try:
                    self.io=open(path,'r+b',buffering=0)
                    self.reader=io.BufferedReader(self.io)
                    return
                except OSError:
                    pass
            time.sleep(.035)
        raise TimeoutError('未能连接受控测试管道')

    def disconnect(self):
        if self.reader:
            self.reader.close()
            self.reader=None

    def __init__(self,binary,pid=None):
        self.proc,self.pipe=start(binary,pid)
        self.reader=None
        self.seq=0


@contextmanager
def core(binary,pid=None):
    c=Probe(binary,pid)
    timer=threading.Timer(24,c.proc.kill)
    timer.daemon=True
    timer.start()
    try:
        line=c.proc.stdout.readline()
        assert line and json.loads(line)['ready'],line[:120]
        yield c
    finally:
        timer.cancel()
        c.disconnect()
        if c.proc.poll() is None:
            c.proc.kill()
        c.proc.wait(timeout=3)
        c.proc.stdout.close()


def run(binary):
    report={}
    for phase in ['waiting','connected','disconnected']:
        with owner() as server,core(binary,server.pid) as c:
            if phase!='waiting':
                c.connect()
                assert c.call('ping')[0]['pong']
                if phase=='disconnected':
                    c.disconnect()
            start_at=time.monotonic()
            server.kill()
            server.wait(timeout=3)
            assert c.proc.wait(timeout=4)==0
            report[phase]=round((time.monotonic()-start_at)*1000)
            print(phase,report[phase],'毫秒',flush=True)

    with owner() as dead:
        dead.kill()
        dead.wait(timeout=3)
        p,_=start(binary,dead.pid)
        try:
            body=p.communicate(timeout=5)[0]
            assert p.returncode==4 and b'"ready":true' not in body
        finally:
            if p.poll() is None:
                p.kill()
                p.wait(timeout=3)
    report['staleRefused']=True

    with core(binary) as c:
        c.connect()
        assert c.call('shutdown')[0]['stopping']
        c.disconnect()
        assert c.proc.wait(timeout=3)==0
    report['shutdown']=True

    # 仅隔离测试编译会采用 2 秒时限。服务实现、断开和重连路径沿用正式源码。
    fixture=LAB['build'](idle_fixture=True)
    with core(fixture) as c:
        assert c.proc.wait(timeout=5)==0
    report['neverConnectedExit']=True
    with core(fixture) as c:
        c.connect()
        time.sleep(2.55)
        assert c.call('ping')[0]['pong']
        c.disconnect()
        time.sleep(.38)
        c.connect()
        assert c.call('ping')[0]['pong']
        c.disconnect()
        t=time.monotonic()
        assert c.proc.wait(timeout=5)==0
        duration=time.monotonic()-t
        assert 1.8<=duration<5
        report['reconnectIdleMs']=round(duration*1000)

    with owner() as host,core(fixture,host.pid) as c:
        c.connect()
        c.call('lab',mode='normal')
        c.call('stream_clear_override')
        c.call('stream_start',ttlMs=10000)
        time.sleep(.35)
        # 让宿主在等待步骤里消失。第二步不得下发输入。
        timer=threading.Timer(.18,host.kill)
        timer.start()
        try:
            result,elapsed=c.call('batch',actionId='owner-lost',thenObserve=False,
                steps=[dict(op='wait',ms=3100),dict(op='click',x=156,y=240,expectName='下一页')])
        finally:
            timer.cancel()
        assert result['aborted'] and result['cancelled'] and result['completed_steps']==0,result
        assert elapsed<1500 and c.proc.wait(timeout=3)==0
        report['interruptedMs']=elapsed
    print(json.dumps(report,ensure_ascii=False),flush=True)
    (OUT/'lifetime-result.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf8')


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('binary',type=Path)
    run(parser.parse_args().binary)
