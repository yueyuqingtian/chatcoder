"""plan-core4-1228。测试专用构建仅替换系统输入输出边界，实际运行正式管道、动作、护栏、采帧与回执代码。"""
import argparse
import base64
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import threading
import time

TEST = Path(__file__).parent
PIPE = runpy.run_path(str(TEST/'core4-pipe.py'))
OUT = PIPE['OUT']
BIN = OUT/'lab'/'fixture.exe'
SRC = TEST.parent/'src'
FW = Path(os.environ['WINDIR'])/'Microsoft.NET/Framework64/v4.0.30319'


def build(*, idle_fixture=False):
    # plan-core4-1228：缩短空闲测试的时限时单独编译，避免覆盖其他管道和动作测试的内核。
    binary = OUT/'lifetime-lab'/'fixture.exe' if idle_fixture else BIN
    dest = binary.parent
    dest.mkdir(exist_ok=True, parents=True)
    sources = re.findall(r"'([\w]+\.cs)'", (TEST.parent/'build.ps1').read_text(encoding='utf-8-sig'))
    args = [str(FW/'csc.exe'), '/nologo', '/utf8output', '/target:exe', '/codepage:65001', '/optimize+', '/out:'+str(binary),
            '/reference:System.Drawing.dll', '/reference:System.Management.dll', '/reference:System.Web.Extensions.dll']
    for name in ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase', 'System.Speech']:
        args.append('/reference:'+str(FW/'WPF'/(name+'.dll')))
    native = ('GetDC ReleaseDC GetSystemMetrics GetCursorPos SetCursorPos IsWindowVisible IsIconic IsCloaked '
              'IsWindowEnabled GetWindowThreadProcessId ProcessStartTicks GetForegroundWindow IsOwnedPopupOrMenu '
              'GetAncestor WindowFromPoint GetWindowTextW').split()
    sensing = 'VisibleFrame Resolve Focus WarmAsync ProcName ListWindows Snapshot HitBrief FindPopupMatch'.split()
    for name in sources:
        s = (SRC/name).read_text(encoding='utf-8-sig')
        for prefix, names in [('Native',native), ('Sensing',sensing), ('Input',['IsOwnChatCoderWindow'])]:
            for f in names:
                s = s.replace(prefix+'.'+f+'(', 'Fixture.'+f+'(')
        if name == 'Interop.cs':
            s = s.replace('uint sent = SendInput(', 'uint sent = Fixture.SendInput(')
            s = s.replace('= GetSystemMetrics(', '= Fixture.GetSystemMetrics(')
            assert 'uint sent = Fixture.SendInput(' in s
            s = re.sub(r'\[DllImport\("user32.dll"\)\] public static extern (uint SendInput|bool SetCursorPos)\(.*?;', '', s)
            assert 'extern uint SendInput' not in s and 'extern bool SetCursorPos' not in s
        if name == 'Input.cs':
            s = s.replace('= ReadFocusedInfo();','= Fixture.ReadFocusedInfo();')
            s = s.replace('= IsOwnChatCoderWindow(', '= Fixture.IsOwnChatCoderWindow(')
            s = s.replace('&& !IsOwnChatCoderWindow(', '&& !Fixture.IsOwnChatCoderWindow(')
            s = s.replace('Native.OpenClipboard(IntPtr.Zero)', 'Fixture.OpenClipboard(IntPtr.Zero)')
        if name == 'Apps.cs':
            s = s.replace('System.Diagnostics.Process.Start(psi)', 'null')
        if name in ('Batch.cs','WatchClick.cs'):
            s = s.replace('ex.GetType().Name','ex.ToString()')
        if name == 'StreamSamples.cs':
            s = s.replace('if (!StretchBlt(dc,', 'lock(Fixture.sync) if (!StretchBlt(dc,')
        if name == 'SensingCapture.cs':
            s = s.replace('if (!Native.StretchBlt(dest,','lock(Fixture.sync) if (!Native.StretchBlt(dest,')
        if name == 'StreamBuffer.cs':
            s = s.replace('new Thread(HookLoop)', 'new Thread(FakeHook)')
            s = re.sub(r'return CallNextHookEx\(.*?;', 'return IntPtr.Zero;',s)
        if name == 'StreamBufferCapture.cs':
            s = s.replace('dx = DxgiCapture.Open(out fallback);', 'dx = null; fallback="隔离内存画布";')
        if name == 'Program.cs':
            if idle_fixture:
                assert 'const int IdleExitSeconds = 600;' in s
                s = s.replace('const int IdleExitSeconds = 600;', 'const int IdleExitSeconds = 2;')
            s = s.replace('switch (op)\n', 'if (File.Exists("lab-trace.txt")) File.AppendAllText("lab-trace.txt",op+Environment.NewLine);\n                switch (op)\n',1)
            s = s.replace('case "ping":','case "lab": case "measure": case "ocr_test": case "sample_test": return Fixture.Control(line);\n                    case "ping":')
        tmp = dest/name
        tmp.write_text(s,encoding='utf8')
        args.append(str(tmp))
    args.append(str(TEST/'core4-screen.cs'))
    subprocess.run(args,check=True,timeout=45)
    return binary


def save(image, filename):
    raw=base64.b64decode(image)
    assert raw[:2]==b'\xff\xd8'
    (OUT/(filename+'.jpg')).write_bytes(raw)


def run():
    start=time.perf_counter()
    server = PIPE['Core'](BIN)
    def call(op, **kw):
        data, elapsed = server.call(op,**kw)
        assert not data.get('error'), data.get('error')
        return data
    def scenario(name='normal', **kw):
        call('stream_clear_override')
        call('lab',mode=name,**kw)
        time.sleep(.13)
    def check(report, done, ok, clicks=None):
        stats=call('measure')
        print(report.get('actionId'),report.get('completed_steps'),report.get('stopped_reason'),stats,flush=True)
        assert report['aborted']!=ok and report['completed_steps']==done
        assert stats['up']==stats['down']
        if clicks is not None: assert stats['down']==clicks
        return stats
    def batch(label, steps, observe=False):
        return server.call('batch',actionId=label,steps=steps,thenObserve=observe)
    try:
        scenario()
        caps=call('caps')
        assert 'batch' in caps['ops']
        call('stream_start',ttlMs=60000)
        time.sleep(.36)
        shot,obs_ms=server.call('observe',idBase=51)
        assert shot['frameSeq'] and shot['frameTsMs']>0 and shot['targetRect']==[40,30,720,435]
        assert shot['snap']['items'][0]['i']==51
        save(shot['base64'],'lab-observe')
        print('首次观察',obs_ms,call('stream_status'),flush=True)
        sample=call('sample_test')
        assert sample==dict(changed=36,dirty=[319,430,6,6],noise=[False,False,True,True,False]),sample
        ocr=call('ocr_test')
        print('系统 OCR',str(ocr)[:900],flush=True)
        assert not ocr.get('mismatch')
        button=dict(op='click',x=156,y=240,expectName='下一页')
        field=dict(op='click',x=120,y=153,expectName='内容')
        text=dict(op='type',text='联合验收')
        key=dict(op='keys',keys='TAB')
        item=dict(op='wait_click',text='下一页',timeoutMs=450)
        form=[field,text,key,button,item]
        scenario()
        times=[]
        for step in form:
            args=dict(step);kind=args.pop('op')
            reply,elapsed=server.call('act',kind=kind,settle=False,thenObserve=False,**args)
            assert reply['actionState']=='dispatched_ok',str(reply)[:350]
            times.append(elapsed)
        before=call('measure')
        scenario()
        after,elapsed=batch('five',form)
        stats=check(after,5,True,3)
        assert before==stats and stats['typed']=='联合验收' and stats['keys']==5
        print('同场景独立动作与本地批量',sum(times),elapsed,flush=True)
        scenario('tiny')
        changed,_=batch('tiny',[dict(button,waitChange=True,changeTimeoutMs=1300)],True)
        check(changed,1,True,1)
        save(changed['observe']['base64'],'lab-click')
        assert 'roiBase64' in changed['observe'], list(changed['observe'])
        save(changed['observe']['roiBase64'],'lab-roi')
        for mode,steps,count,n in [
            ('immobile',[button,text],0,0),('drift',[dict(button,count=2),text],0,1),
            ('unknown',[dict(text,clearFirst=True),button],0,0),
            ('swapped',[dict(text,clearFirst=True),button],0,0),
            ('mismatch',[button,text],0,0),('changed',[button,button,text],1,1),
            ('disabled',[button,key],0,0),('overlay',[button,text],0,0),
            ('static',[dict(button,waitChange=True,changeTimeoutMs=290),text],0,1),
            ('missing',[dict(button,waitText='下一页',waitTimeoutMs=350),text],0,1),
            ('ambiguous',[item,text],0,0),('normal',[key,dict(op='noSuchAction')],0,0),
            ('lost',[button,text],0,1),('cancel',[button,text],0,1),
            ('esc',[button,text],0,1),('mouse',[button,text],0,1),
            ('stop_key',[dict(op='keys',keys='ctrl+a'),button],0,0)]:
            scenario(mode)
            r,_=batch(mode,steps)
            stats=check(r,count,False,n)
            assert not stats['typed']
            if mode in ['esc','mouse']: assert r['userTookOver']
            if mode=='unknown': assert stats['keys']==0 and not r['dispatched']
            if mode=='swapped': assert stats['keys']==2
            if mode=='stop_key': assert stats['keys']==stats['releases']==1
        scenario('prefix')
        stats=check(batch('prefix',[dict(text,clearFirst=True,keys='ENTER'),button])[0],0,False,0)
        assert stats['typed']=='联合验收'
        scenario('empty')
        stats=check(batch('empty',[dict(text,clearFirst=True,keys='ENTER'),button])[0],0,False,0)
        assert stats['typed']=='联合验收'
        scenario('injected')
        check(batch('injected',[button,key])[0],2,True,1)
        scenario()
        timer=threading.Timer(.13,server.cancel)
        timer.start()
        stopped,cancel_ms=batch('signal',[dict(op='wait',ms=2100),button])
        timer.join()
        assert cancel_ms<650 and stopped['cancelled']
        check(stopped,0,False,0)
        pin=dict(handle=171,expectedPid=11,expectedStartTicks=638201203040506070,targetRect=[40,30,720,435],
            frameTsMs=int(time.time()*1000))
        scenario(dx=22,dy=10)
        moved=check(batch('moved',[dict(button,**pin)])[0],1,True,1)
        assert (moved['x'],moved['y'])==(178,250)
        scenario(w=728)
        check(batch('resized',[dict(button,**pin)])[0],0,False,0)
        scenario()
        check(batch('reused',[dict(button,**pin)|{'expectedPid':72}])[0],0,False,0)
        check(batch('expired',[dict(button,**pin)|{'frameTsMs':1,'expectName':''}])[0],0,False,0)
        scenario('anonymous')
        preview=batch('preview',[dict(button,expectName='找不到的名称')])[0]
        check(preview,0,False,0)
        save(preview['pointPreview'],'lab-preview')
        def watch(mode='control',count=4):
            return call('watch_click',actionId='watch-'+mode,mode=mode,maxClicks=count,
                intervalMs=250,timeoutMs=3500,thenObserve=False,**(pin|{'frameTsMs':int(time.time()*1000)}),
                **(dict(x=156,y=240,expectName='下一页') if mode=='control' else dict(region=[70,350,280,430])))
        for mode,n,done,ok in [('normal',4,4,True),('static',3,3,False),('changed',1,1,False),
                                ('esc',1,0,False),('mouse',1,0,False)]:
            scenario(mode)
            check(watch(),done,ok,n)
        scenario('region')
        check(watch('region',1),1,True,1)
        scenario('disappear')
        check(watch('region',1),0,False,0)
        scenario('outside')
        check(watch('region',1),0,False,0)
        for i in range(3):
            call('stream_stop')
            scenario('static')
            r,_=batch('cold-static',[dict(button,waitChange=True,changeTimeoutMs=285),text])
            check(r,0,False,1)
            assert '超时' in r['stopped_reason']
        report=dict(steps=5,individual_ms=times,batch_ms=elapsed,observe_ms=obs_ms,
            signal_total_ms=cancel_ms,ocr=ocr.get('hit',False),fixture=True,
            seconds=round(time.perf_counter()-start,2))
        (OUT/'lab-result.json').write_text(json.dumps(report,indent=2),encoding='utf8')
        print(report)
    finally:server.close()


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--skip-build',action='store_true')
    if not parser.parse_args().skip_build:build()
    run()
